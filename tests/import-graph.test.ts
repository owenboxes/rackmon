import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readImports, SHARED_MIN, specifiers} from '../backend/import-graph.js';

const graph = (files: Record<string, string>) => readImports(new Map(Object.entries(files)));
const edges = (files: Record<string, string>, from: string) => graph(files).imports.get(from) ?? [];

test('reads static, re-export, dynamic and require forms', () => {
  const source = [
    "import a from './a';",
    'import {b, c as d} from "./b";',
    "import './side';",
    "import type {T} from './types';",
    "export * from './star';",
    "export * as ns from './ns';",
    "export {e} from './e';",
    "const f = await import('./f');",
    "const g = require('./g');",
    "import h = require('./h');",
    'const i = await import(`./i`);',
    "const all = [...require('./j')];",
    "import data from './k.json' with {type: 'json'};",
    "type L = import('./l').L;",
  ].join('\n');
  assert.deepEqual(specifiers(source),
    ['./a', './b', './side', './types', './star', './ns', './e', './f', './g', './h', './i', './j', './k.json', './l']);
});

test('ignores comments, strings, computed paths and look-alikes', () => {
  const source = [
    "// import x from './line';",
    "/* import y from './block';\n require('./block2') */",
    'const s = "import z from \'./string\'";',
    "const t = `\n import w from './template';\n require('./template2')`;",
    'const re = /["\'`]/g; // require("./after-regex")',
    "const quoted = path.replace(/^[\"']|[\"']$/g, '');",
    "await import('./prefix/' + name);",
    'await import(`./${name}`);',
    'require(name);',
    "loader.require('./method');",
    "Array.from('./array');",
    "const o = {from: './key', import: './key2'};",
    "import real from './real';",
  ].join('\n');
  assert.deepEqual(specifiers(source), ['./real']);
});

test('keeps reading after regex literals, template expressions and JSX text', () => {
  assert.deepEqual(specifiers("const u = 'http://x'; const v = `a ${require('./inner')} b`; import('./after')"),
    ['./inner', './after']);
  assert.deepEqual(specifiers("const r = x.split(/\\/*/);\nimport a from './a'; /* c */"), ['./a']);
  assert.deepEqual(specifiers("const p = <p>Don't <b>stop</b> src/*</p>;\nconst q = require('./q');\n<br />"), ['./q']);
});

test('resolves extensions, index files, .js to .ts and ignores case', () => {
  const files = {
    'src/main.ts': [
      "import './util.js'; import './view.jsx'; import './m.mjs'; import './c.cjs';",
      "import './Lib'; import './pkg'; import '../root.cjs'; import './style.css?raw';",
      "import './missing'; import 'react'; import 'node:fs'; import '../../outside'; import './main';",
    ].join('\n'),
    'src/util.ts': '', 'src/view.tsx': '', 'src/m.mts': '', 'src/c.cts': '', 'src/lib.ts': '',
    'src/pkg/index.tsx': '', 'root.cjs': '', 'src/style.css': '',
  };
  assert.deepEqual(edges(files, 'src/main.ts').slice().sort(), [
    'root.cjs', 'src/c.cts', 'src/lib.ts', 'src/m.mts', 'src/pkg/index.tsx', 'src/style.css', 'src/util.ts', 'src/view.tsx',
  ]);
});

test('an existing .mjs wins and its declaration file counts too', () => {
  const files = {'a.ts': "import {x} from './org.mjs';", 'org.mjs': '', 'org.d.mts': '', 'org.mts': ''};
  assert.deepEqual(edges(files, 'a.ts').slice().sort(), ['org.d.mts', 'org.mjs']);
  assert.deepEqual(edges({'a.ts': "import '.'; import './d'", 'index.ts': '', 'd/index.js': ''}, 'a.ts').slice().sort(),
    ['d/index.js', 'index.ts']);
});

test('counts distinct importers and marks shared files at 20% with a minimum', () => {
  const files: Record<string, string> = {'core.ts': '', 'side.ts': '', 'data.json': '{}', 'README.md': "import './core'"};
  for (let i = 0; i < 18; i++) files[`f${i}.ts`] = i < 4 ? "import './core'; import './core.js';" : i < 7 ? "import './side'" : '';
  const g = graph(files);
  assert.equal(g.importers.get('core.ts'), 4);
  assert.equal(g.importers.get('side.ts'), 3);
  assert.equal(g.importers.get('f0.ts'), 0);
  // 4 of 20 code files is exactly 20%; 3 of 20 is below.
  assert.deepEqual(g.shared, ['core.ts']);
});

test('a tiny project does not mark every imported file', () => {
  const files: Record<string, string> = {'a.ts': "import './b'", 'b.ts': ''};
  assert.deepEqual(graph(files).shared, []);
  for (let i = 0; i < SHARED_MIN; i++) files[`u${i}.ts`] = "import './b'";
  assert.deepEqual(graph(files).shared, ['b.ts']);
});

test('only root package and lock files are shared; unknown languages have no edges', () => {
  const g = graph({
    'Package.json': '{}', 'go.sum': '', 'pnpm-lock.yaml': '', 'packages/x/package.json': '{}', 'x/Cargo.lock': '',
    'main.py': 'from . import x\nrequire("./x")', 'x.py': '', 'tsconfig.json': '{}',
  });
  assert.deepEqual(g.shared, ['Package.json', 'go.sum', 'pnpm-lock.yaml']);
  assert.equal(g.imports.size, 0);
});

test('a heavily imported source file is shared however deep it is', () => {
  const files: Record<string, string> = {'packages/x/src/core.ts': ''};
  for (let i = 0; i < SHARED_MIN; i++) files[`packages/x/src/u${i}.ts`] = "import './core'";
  assert.deepEqual(graph(files).shared, ['packages/x/src/core.ts']);
});

test('same files give the same graph in any order', () => {
  const files: [string, string][] = [['b.ts', "import './a'"], ['a.ts', ''], ['c.ts', "import './a'; import './b'"], ['package.json', '']];
  assert.deepEqual(readImports(new Map(files)), readImports(new Map(files.slice().reverse())));
});

test("reads this repository's own tree", t => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const listed = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {cwd: root, encoding: 'utf8'});
  const files = new Map<string, string>();
  for (const path of listed.split('\0')) {
    if (!path || !existsSync(join(root, path))) continue;
    files.set(path, /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path) ? readFileSync(join(root, path), 'utf8') : '');
  }
  const g = readImports(files);
  t.diagnostic('shared: ' + g.shared.join(', '));
  const top = [...g.importers].sort((a, b) => b[1] - a[1]).slice(0, 8);
  t.diagnostic('most imported: ' + top.map(([path, n]) => `${path}=${n}`).join(', '));
  assert.ok(g.shared.includes('package.json') && g.shared.includes('package-lock.json'));
  assert.ok(!g.shared.includes('tests/fixtures/mvp-project/package.json'));
  assert.ok(g.imports.get('backend/coordinator.ts')?.includes('backend/plan.ts'));
  assert.ok(g.imports.get('backend/coordinator.ts')?.includes('shared/org.mjs'));
});
