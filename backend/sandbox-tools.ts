import {createHash} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import {mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pipeline} from 'node:stream/promises';
import type {Admission} from './admission.js';
import type {Sandbox, Launch} from './sandbox.js';
import type {TaskView} from '../shared/app-api.js';

const node = '22.16.0';
// https://nodejs.org/dist/v22.16.0/SHASUMS256.txt (linux-x64.tar.gz)
const checksum = 'fb870226119d47378fa9c92c4535389c72dae14fcc7b47e6fdcc82c43de5a547';
export const codexHelpers = ['codex-exec-server', 'codex-code-mode-host'] as const;
export const cliFiles = ['claude', 'codex', ...codexHelpers] as const;
const archive = 'tools.tar.gz';
const files = [archive, ...cliFiles] as const;
type File = typeof files[number];
type Box = Pick<Sandbox, 'prepare' | 'exec' | 'execRoot'> & Partial<Pick<Sandbox, 'list'>>;
export type CliVersions = {claude: string; codex: string};
export type ToolsPreparationStep=NonNullable<TaskView['preparing']>;
export type ToolsPreparationProgress=(step:ToolsPreparationStep|null)=>void;
export const toolsPreparationReason=(step:ToolsPreparationStep)=>`컨테이너에 넣을 프로그램을 받는 중입니다. 처음 한 번만 하며, 인터넷 속도에 따라 10분 넘게 걸릴 수 있습니다. (${step}/3)`;
type Hashes = Record<typeof cliFiles[number], string>;
type Manifest = {versions: Record<string, string>; hashes: Record<File, string>};

// Refreshed CLIs are sets of their own beside the bundles, "cli-<id>/", named by their content. One pointer,
// cli.json, says which set new teams get. pins/<sandbox> keeps what a team was given. "bundle" is the set that
// came with the bundle of the project's lock file, which is what every team got before there were refreshed sets.
const pointerFile = 'cli.json';
const setName = /^cli-[a-f0-9]{16}$/;
const bundleName = /^\d+\.\d+\.\d+-[a-f0-9]{64}-[a-f0-9]{16}$/;
type Pointer = {current: string; previous: string};
const below = (left: string, right: string) => {
  const a = left.split('.').map(Number), b = right.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
};

/** The binary of an image under a fixed path, with its hash and the version in its own folder names. */
const extract = (image: 'claude' | 'codex', file: string) => `set -eu
binary=$(readlink -f "$(command -v ${image})")
source="${file === image ? '$binary' : '$(dirname "$binary")/' + file}"
test -f "$source" && test -x "$source" || exit 1
ln -s "$source" /tmp/${file}
sha256sum /tmp/${file}
echo "$binary" | grep -oE '[0-9]+[.][0-9]+[.][0-9]+' | tail -1`;

async function replace(path: string, text: string) {
  await writeFile(path + '.tmp', text, {flush: true});
  await rename(path + '.tmp', path);
}
async function optional(path: string) {
  try {return await readFile(path, 'utf8');}
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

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
  private preparing:ToolsPreparationStep|null=null;
  private preparationListeners=new Set<ToolsPreparationProgress>();

  constructor(private readonly cache: string, private readonly box: Box) {}
  /** A task joining an existing preparation sees the current stage immediately. */
  onPrepare(listener:ToolsPreparationProgress){this.preparationListeners.add(listener);if(this.preparing!==null)try{listener(this.preparing);}catch{/* Advisory only. */}return ()=>{this.preparationListeners.delete(listener);};}
  private progress(step:ToolsPreparationStep|null){this.preparing=step;for(const listener of this.preparationListeners)try{listener(step);}catch{/* An advisory must not change preparation or other listeners. */}}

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
          this.progress(image==='shell'?1:image==='claude'?2:3);
          await this.box.prepare(image, async name => {
            const outputs: readonly File[] = image === 'shell' ? [archive] : image === 'claude' ? [image] : cliFiles.slice(1);
            for (const file of outputs) {
              const isNode = file === archive;
              const taken = isNode ? await this.take(name, file, build, JSON.stringify([pkg, lock]), temp)
                : await this.take(name, file, extract(image as 'claude' | 'codex', file), '', temp);
              versions[isNode ? 'npm' : file] = taken.version;
              hashes[file] = taken.hash;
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
        try{await rm(temp, {recursive: true, force: true});}finally{this.progress(null);}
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

  /** resumed: the sandbox ran agents before, so it gets the CLIs it had. */
  async install(name: string, resumed = false) {
    const bundle = this.ready();
    // The pointer is read here, not at prepare: a team runner prepares once and then lives for hours.
    const set = await this.setFor(name, resumed, bundle);
    verify(await digest(join(bundle.dir, archive)), bundle.hashes[archive]);
    for (const file of cliFiles) verify(await digest(join(set.dir, file)), set.hashes[file]);
    await this.copy(name, set);
    await run(this.box.execRoot(name, ['/bin/sh', '-c', nodeInstall, 'install', bundle.hashes[archive]]),
      createReadStream(join(bundle.dir, archive)));
    return Object.fromEntries(cliFiles.map(file => [file, set.hashes[file]])) as Hashes;
  }

  /** The CLI versions a new team gets. null: no bundle was ever built, so there is nothing to keep current. */
  async versions(): Promise<CliVersions | null> {
    const current = (await this.pointer())?.current;
    let manifest: Manifest | undefined;
    if (current) manifest = await this.manifest(current);
    else {
      let newest = 0;
      for (const entry of await readdir(this.cache).catch(() => [])) {
        const time = bundleName.test(entry) ? await stat(join(this.cache, entry, 'manifest.json')).then(value => value.mtimeMs, () => 0) : 0;
        if (time > newest) {newest = time; manifest = await this.manifest(entry);}
      }
    }
    return manifest ? {claude: manifest.versions.claude!, codex: manifest.versions.codex!} : null;
  }

  /**
   * Takes the CLIs out of the newest official images into a set beside the current one, checks it in a container and
   * only then points new teams at it. Any failure leaves the pointer as it was. 'same': nothing newer came.
   */
  async refresh(admission?: Admission): Promise<'none' | 'same' | 'switched'> {
    const before = await this.versions();
    if (!before) return 'none';
    // Left by a run that was cut off.
    for (const entry of await readdir(this.cache)) {
      if (entry.startsWith('.building-cli-')) await rm(join(this.cache, entry), {recursive: true, force: true});
    }
    const temp = await mkdtemp(join(this.cache, '.building-cli-'));
    try {
      const hashes = {} as Hashes, versions: Record<string, string> = {};
      for (const image of ['claude', 'codex'] as const) {
        await this.box.prepare(image, async name => {
          for (const file of image === 'claude' ? [image] : cliFiles.slice(1)) {
            const taken = await this.take(name, file, extract(image, file), '', temp);
            hashes[file as keyof Hashes] = taken.hash;
            versions[file] = taken.version;
          }
        }, admission, true);
      }
      const clis = ['claude', 'codex'] as const;
      if (clis.some(cli => below(versions[cli]!, before[cli])) || clis.every(cli => versions[cli] === before[cli])) return 'same';
      // Where teams run: installed as for a team, then asked for the version only. Nothing signs in.
      await this.box.prepare('shell', async name => {
        await this.copy(name, {dir: temp, hashes});
        for (const cli of clis) {
          const told = await run(this.box.exec(name, ['/opt/aw-cli/' + cli, '--version']), '');
          if (/\d+\.\d+\.\d+/.exec(told)?.[0] !== versions[cli]) throw new Error('Linux 도구가 컨테이너에서 실행되지 않습니다.');
        }
      }, admission);
      const id = 'cli-' + createHash('sha256').update(JSON.stringify(cliFiles.map(file => hashes[file]))).digest('hex').slice(0, 16);
      await writeFile(join(temp, 'manifest.json'), JSON.stringify({versions, hashes}), {flush: true});
      const dir = join(this.cache, id);
      await rm(dir, {recursive: true, force: true});
      await rename(temp, dir);
      const pointer = {current: id, previous: (await this.pointer())?.current ?? 'bundle'};
      await replace(join(this.cache, pointerFile), JSON.stringify(pointer));
      await this.prune(pointer).catch(() => {});
      return 'switched';
    } finally {
      await rm(temp, {recursive: true, force: true});
    }
  }

  private async take(name: string, file: string, script: string, input: string, temp: string) {
    const info = await run(this.box.exec(name, ['sh', '-c', script]), input);
    const [line, version] = info.split(/\r?\n/);
    if (!/^\d+\.\d+\.\d+$/.test(version!)) throw new Error('Linux 도구 버전을 확인하지 못했습니다.');
    const hash = line!.split(' ')[0]!;
    const target = join(temp, file);
    await run(this.box.exec(name, ['cat', '/tmp/' + file]), '', target);
    verify(await digest(target), hash);
    return {hash, version: version!};
  }

  private async copy(name: string, set: {dir: string; hashes: Record<string, string>}) {
    for (const file of cliFiles) {
      await run(this.box.execRoot(name, ['/bin/sh', '-c', install, 'install', file, set.hashes[file]!]),
        createReadStream(join(set.dir, file)));
    }
  }

  private async pointer(): Promise<Pointer | null> {
    const text = await optional(join(this.cache, pointerFile));
    if (text === null) return null;
    const value = JSON.parse(text) as Pointer;
    if (!setName.test(value.current) || !(setName.test(value.previous) || value.previous === 'bundle')) {
      throw new Error('Linux 도구 폴더와 기록을 확인하세요.');
    }
    return value;
  }

  private async manifest(entry: string) {
    return JSON.parse(await readFile(join(this.cache, entry, 'manifest.json'), 'utf8')) as Manifest;
  }

  /** The set written down for this sandbox, or the one it gets now and is written down before it is copied. */
  private async setFor(name: string, resumed: boolean, bundle: {dir: string; hashes: Record<File, string>}) {
    const pin = /^aw-[a-f0-9]{32}$/.test(name) ? join(this.cache, 'pins', name) : null;
    let id = pin ? await optional(pin) : null;
    if (!id) {
      id = resumed ? 'bundle' : (await this.pointer())?.current ?? 'bundle';
      if (pin) {
        await mkdir(join(this.cache, 'pins'), {recursive: true});
        await replace(pin, id);
      }
    }
    if (id === 'bundle') return bundle;
    if (!setName.test(id)) throw new Error('Linux 도구 폴더와 기록을 확인하세요.');
    return {dir: join(this.cache, id), hashes: (await this.manifest(id)).hashes};
  }

  /** Keeps the current set, the one before, and every set of a sandbox that still exists. */
  private async prune({current, previous}: Pointer) {
    const pins = join(this.cache, 'pins');
    // Pins first: a team writes its pin after its sandbox exists, so the listing that follows has every one.
    const names = await readdir(pins).catch(() => [] as string[]);
    const sandboxes = await this.box.list?.();
    if (!sandboxes) return;
    const used = new Set([current, previous]);
    for (const name of names) {
      if (sandboxes.includes(name)) used.add((await readFile(join(pins, name), 'utf8')));
      else await rm(join(pins, name), {force: true});
    }
    for (const entry of await readdir(this.cache)) {
      if (setName.test(entry) && !used.has(entry)) await rm(join(this.cache, entry), {recursive: true, force: true});
    }
  }
}
