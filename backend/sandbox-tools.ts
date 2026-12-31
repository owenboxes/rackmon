import {createHash} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import {mkdir, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pipeline} from 'node:stream/promises';
import type {Sandbox, Launch} from './sandbox.js';

const node = '22.16.0';
// https://nodejs.org/dist/v22.16.0/SHASUMS256.txt (linux-x64.tar.gz)
const checksum = 'fb870226119d47378fa9c92c4535389c72dae14fcc7b47e6fdcc82c43de5a547';
export const codexHelpers = ['codex-exec-server', 'codex-code-mode-host'] as const;
export const cliFiles = ['claude', 'codex', ...codexHelpers] as const;
const archive = 'tools.tar.gz';
const files = [archive, ...cliFiles] as const;
type File = typeof files[number];
type Box = Pick<Sandbox, 'prepare' | 'exec' | 'execRoot'>;

const build = `set -eu
umask 022
mkdir /tmp/build
cd /tmp/build
python3 -I -c 'import json,sys
for file, body in zip(["package.json","package-lock.json"], json.load(sys.stdin)):
    open(file,"w").write(body)'
curl --fail --silent --max-time 180 https://nodejs.org/dist/v${node}/node-v${node}-linux-x64.tar.gz -o node.tgz
echo "${checksum}  node.tgz" | sha256sum -c - >/dev/null
tar xzf node.tgz --strip-components=1
export PATH="$PWD/bin:/usr/bin:/bin"
npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org >/dev/null
mv lib/node_modules/npm bin/npm-dist
ln -sf npm-dist/bin/npm-cli.js bin/npm
rm bin/npx bin/corepack
tar czf /tmp/tools.tar.gz bin node_modules
sha256sum /tmp/tools.tar.gz
npm --version`;

const install = `set -eu
PATH=/usr/bin:/bin
cd /opt
test ! -L /opt
test "$(stat -c %u /opt)" = 0
test -z "$(find /opt -maxdepth 0 -perm /022)"
if ! test -e aw-cli; then mkdir -m 755 aw-cli; fi
test ! -L aw-cli
test "$(stat -c %u aw-cli)" = 0
test -z "$(find aw-cli -maxdepth 0 -perm /022)"
cd aw-cli
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
echo "$2  $tmp" | sha256sum -c - >/dev/null
chmod 755 "$tmp"
mv -Tf "$tmp" "$1"`;

// Agents run the checks their brief asks for with the same node and packages as the final check. Root owns every
// byte and every link; /usr/local is not used because it belongs to the agent user. /tmp/aw must not exist yet,
// so the packages are linked one folder above the work folders.
const nodeInstall = `set -eu
PATH=/usr/bin:/bin
umask 022
test ! -L /opt
test "$(stat -c %u /opt)" = 0
test -z "$(find /opt -maxdepth 0 -perm /022)"
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
echo "$1  $tmp" | sha256sum -c - >/dev/null
rm -rf /opt/aw-node
mkdir -m 755 /opt/aw-node
tar -xzf "$tmp" -C /opt/aw-node --no-same-owner
chmod -R u=rwX,go=rX /opt/aw-node
ln -sfnT /opt/aw-node/node_modules /tmp/node_modules
ln -sfnT /opt/aw-node/bin/node /usr/bin/node
ln -sfnT /opt/aw-node/bin/npm /usr/bin/npm
for file in /opt/aw-node/node_modules/.bin/*; do
  test -e "$file" || continue
  target=/usr/bin/\${file##*/}
  if test -e "$target" || test -L "$target"; then
    case $(readlink "$target") in /opt/aw-node/*) ;; *) continue;; esac
  fi
  ln -sfnT "$file" "$target"
done`;

async function run(child: ReturnType<Launch>, input: string | ReturnType<typeof createReadStream>, output?: string) {
  const done = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject());
  });
  child.stderr.resume();
  let result = '';
  const timer = setTimeout(() => child.kill('SIGKILL'), 600000);
  try {
    await Promise.all([done, pipeline(typeof input === 'string' ? [input] : input, child.stdin),
      output ? pipeline(child.stdout, createWriteStream(output, {flags: 'wx'})) :
        pipeline(child.stdout, async source => {
          for await (const chunk of source) {
            result += chunk;
            if (result.length > 1024) throw new Error();
          }
        })]);
    return result.trim();
  } catch {
    child.kill('SIGKILL');
    throw new Error('Linux 도구를 준비하거나 전송하지 못했습니다.');
  } finally {
    clearTimeout(timer);
  }
}

function verify(actual: string, expected: string) {
  if (actual !== expected) throw new Error('Linux 도구의 해시가 기록과 다릅니다.');
}

async function digest(path: string) {
  const hash = createHash('sha256');
  try {
    for await (const chunk of createReadStream(path)) hash.update(chunk);
  } catch {
    throw new Error('Linux 도구 파일을 읽지 못했습니다.');
  }
  return hash.digest('hex');
}

export class SandboxTools {
  private current?: {dir: string; hashes: Record<File, string>};

  constructor(private readonly cache: string, private readonly box: Box) {}

  async prepare(repo: string) {
    this.current = undefined;
    try {
      return await this.load(repo);
    } catch (error) {
      if (error instanceof Error && /^(Linux 도구|샌드박스|네트워크)/.test(error.message)) throw error;
      throw new Error('Linux 도구 폴더와 기록을 확인하세요.');
    }
  }

  private async load(repo: string) {
    const lock = await readFile(join(repo, 'package-lock.json'), 'utf8');
    const pkg = await readFile(join(repo, 'package.json'), 'utf8');
    const lockHash = createHash('sha256').update(lock).digest('hex');
    const inventory = createHash('sha256').update(JSON.stringify(cliFiles)).digest('hex').slice(0, 16);
    const dir = join(this.cache, node + '-' + lockHash + '-' + inventory);
    const manifest = join(dir, 'manifest.json');
    await mkdir(this.cache, {recursive: true});
    try {
      await readFile(manifest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const temp = await mkdtemp(join(this.cache, '.building-'));
      try {
        const hashes = {} as Record<File, string>;
        const versions: Record<string, string> = {node};
        for (const image of ['shell', 'claude', 'codex'] as const) {
          await this.box.prepare(image, async name => {
            const outputs: readonly File[] = image === 'shell' ? [archive] : image === 'claude' ? [image] : cliFiles.slice(1);
            for (const file of outputs) {
              const isNode = file === archive;
              const path = isNode ? '/tmp/tools.tar.gz' : '/tmp/' + file;
              const script = isNode ? build : `set -eu
binary=$(readlink -f "$(command -v ${image})")
source="${file === image ? '$binary' : '$(dirname "$binary")/' + file}"
test -f "$source" && test -x "$source" || exit 1
ln -s "$source" ${path}
sha256sum ${path}
echo "$binary" | grep -oE '[0-9]+[.][0-9]+[.][0-9]+' | tail -1`;
              const info = await run(this.box.exec(name, ['sh', '-c', script]), isNode ? JSON.stringify([pkg, lock]) : '');
              const [line, version] = info.split(/\r?\n/);
              if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Linux 도구 버전을 확인하지 못했습니다.');
              versions[isNode ? 'npm' : file] = version;
              hashes[file] = line.split(' ')[0];
              const target = join(temp, file);
              await run(this.box.exec(name, ['cat', path]), '', target);
              verify(await digest(target), hashes[file]);
            }
          });
        }
        await writeFile(join(temp, 'manifest.json'), JSON.stringify({lockHash, versions, hashes}), {flush: true});
        try {
          await rename(temp, dir);
        } catch (error) {
          if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes((error as NodeJS.ErrnoException).code!)) throw error;
        }
      } finally {
        await rm(temp, {recursive: true, force: true});
      }
    }
    const record = JSON.parse(await readFile(manifest, 'utf8'));
    verify(record.lockHash, lockHash);
    verify(record.versions.node, node);
    for (const file of files) verify(await digest(join(dir, file)), record.hashes[file]);
    this.current = {dir, hashes: record.hashes};
    return dir;
  }

  private ready() {
    if (!this.current) throw new Error('Linux 도구를 먼저 준비하세요.');
    return this.current;
  }

  async check() {
    const {dir, hashes} = this.ready();
    const bytes = await readFile(join(dir, archive)).catch(() => {
      throw new Error('Linux 도구 묶음을 읽지 못했습니다.');
    });
    verify(createHash('sha256').update(bytes).digest('hex'), hashes[archive]);
    return bytes;
  }

  async install(name: string) {
    const {dir, hashes} = this.ready();
    for (const file of files) verify(await digest(join(dir, file)), hashes[file]);
    for (const file of cliFiles) {
      await run(this.box.execRoot(name, ['/bin/sh', '-c', install, 'install', file, hashes[file]]),
        createReadStream(join(dir, file)));
    }
    await run(this.box.execRoot(name, ['/bin/sh', '-c', nodeInstall, 'install', hashes[archive]]),
      createReadStream(join(dir, archive)));
    return Object.fromEntries(cliFiles.map(file => [file, hashes[file]])) as Record<typeof cliFiles[number], string>;
  }
}
