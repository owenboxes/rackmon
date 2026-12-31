// Bundles the screens with rolldown into dist/. Every .css under frontend/ goes into app.css, base.css first.
import {readdir, readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {rolldown, watch, type InputOptions, type OutputOptions, type Plugin} from 'rolldown';

const source = fileURLToPath(new URL('.', import.meta.url));
export const DIST = fileURLToPath(new URL('../dist', import.meta.url));

const assets: Plugin = {
  name: 'assets',
  async generateBundle() {
    const css = (await readdir(source, {recursive: true})).filter(file => file.endsWith('.css'))
      .sort((a, b) => Number(b === 'base.css') - Number(a === 'base.css') || a.localeCompare(b));
    const files = css.map(file => join(source, file)), page = join(source, 'index.html');
    for (const file of [...files, page]) this.addWatchFile(file);
    this.emitFile({type: 'asset', fileName: 'app.css', source: (await Promise.all(files.map(file => readFile(file, 'utf8')))).join('\n')});
    this.emitFile({type: 'asset', fileName: 'index.html', source: await readFile(page, 'utf8')});
  },
};
function options(outDir: string): InputOptions & {output: OutputOptions} {
  return {input: join(source, 'main.tsx'), platform: 'browser', plugins: [assets],
    resolve: {extensionAlias: {'.js': ['.ts', '.tsx', '.js']}},
    transform: {jsx: 'react-jsx', define: {'process.env.NODE_ENV': '"production"'}},
    output: {dir: outDir, entryFileNames: 'app.js', format: 'es', minify: true}};
}
export async function buildUi(outDir = DIST) {
  const {output, ...input} = options(outDir);
  const bundle = await rolldown(input);
  try {await bundle.write(output);} finally {await bundle.close();}
}
export function watchUi(outDir: string, built: (error?: Error) => void) {
  const watcher = watch(options(outDir));
  watcher.on('event', event => {
    if (event.code === 'ERROR') built(event.error);
    if (event.code === 'BUNDLE_END') {void event.result.close(); built();}
  });
  return watcher;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await buildUi();
