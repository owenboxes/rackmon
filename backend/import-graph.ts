// Which files import which, read from the text of js/ts files (spec 3.3 part 1).
// A small scanner, not a parser. It only follows relative paths: tsconfig aliases, workspace package names,
// computed paths and `new URL(...)` give no edge, and other languages have none. A regex right after `)`,
// `]` or `}` and punctuation in JSX text can be misread. That loses or adds edges, usually on one line, but a
// stray backtick can confuse the scanner for the rest of the file.
import {posix} from 'node:path';

export const SHARED_RATIO = 0.2;
export const SHARED_MIN = 3;

export type ImportGraph = {
  files: string[];                  // every given path, sorted
  imports: Map<string, string[]>;   // importer -> imported files
  importers: Map<string, number>;   // code or imported file -> number of files importing it
  shared: string[];                 // heavily imported files, and the root package.json and lock files
};

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const MANIFEST = /^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|deno\.lock|cargo\.lock|poetry\.lock|uv\.lock|pipfile\.lock|composer\.lock|gemfile\.lock|go\.sum|packages\.lock\.json|gradle\.lockfile|pubspec\.lock|mix\.lock|podfile\.lock|flake\.lock)$/i;
// Only at the project root: a nested one is an ordinary file, so the packages of a monorepo can run together.
export const isManifest = (path: string) => MANIFEST.test(path);

type Token = {text: string; literal?: boolean};
const WORD = /[\p{L}\p{N}_$]+/uy;
const BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'throw', 'delete', 'void', 'new', 'in', 'of', 'instanceof', 'yield', 'await', 'else', 'do']);

// The index of the closing quote on the same line, or -1.
function quoteEnd(source: string, from: number, quote: string): number {
  for (let i = from; i < source.length; i++) {
    if (source[i] === '\\') i++;
    else if (source[i] === quote) return i;
    else if (source[i] === '\n') return -1;
  }
  return -1;
}

// The index of the closing backtick or of the next `${`, or -1.
function templateEnd(source: string, from: number): number {
  for (let i = from; i < source.length; i++) {
    if (source[i] === '\\') i++;
    else if (source[i] === '`' || (source[i] === '$' && source[i + 1] === '{')) return i;
  }
  return -1;
}

function regexEnd(source: string, from: number): number {
  let inClass = false;
  for (let i = from; i < source.length && source[i] !== '\n'; i++) {
    if (source[i] === '\\') i++;
    else if (source[i] === '[') inClass = true;
    else if (source[i] === ']') inClass = false;
    else if (source[i] === '/' && !inClass) return i;
  }
  return -1;
}

function tokens(source: string): Token[] {
  const out: Token[] = [];
  const open: number[] = []; // brace depth inside each unfinished `${`
  const template = (from: number, plain: boolean): number => {
    const end = templateEnd(source, from);
    if (end < 0) return -1;
    if (source[end] === '`') {
      out.push({text: plain ? source.slice(from, end) : '', literal: plain});
      return end + 1;
    }
    out.push({text: '${'});
    open.push(0);
    return end + 2;
  };
  for (let i = 0; i < source.length;) {
    const c = source[i]!;
    if (/\s/.test(c)) {i++; continue;}
    if (c === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i);
      i = end < 0 ? source.length : end;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end >= 0) {i = end + 2; continue;}
    } else if (c === '/') {
      const last = out[out.length - 1];
      const allowed = !last || (!last.literal && (/^[\p{L}\p{N}_$]/u.test(last.text) ? BEFORE_REGEX.has(last.text) : !/^[)\]}<]$/.test(last.text)));
      const end = allowed ? regexEnd(source, i + 1) : -1;
      if (end >= 0) {out.push({text: '', literal: false}); i = end + 1; continue;}
    }
    if (c === "'" || c === '"') {
      const end = quoteEnd(source, i + 1, c);
      if (end >= 0) {out.push({text: source.slice(i + 1, end), literal: true}); i = end + 1; continue;}
    }
    if (c === '`') {
      const end = template(i + 1, true);
      if (end >= 0) {i = end; continue;}
    }
    if (open.length && c === '{') open[open.length - 1]!++;
    if (open.length && c === '}') {
      if (open[open.length - 1] === 0) {
        open.pop();
        const end = template(i + 1, false);
        i = end < 0 ? i + 1 : end;
        continue;
      }
      open[open.length - 1]!--;
    }
    WORD.lastIndex = i;
    const word = WORD.exec(source)?.[0];
    out.push({text: word ?? c});
    i += word?.length ?? 1;
  }
  return out;
}

// Every literal module name that the source imports, exports from or requires, in order.
export function specifiers(source: string): string[] {
  const list = tokens(source);
  const found: string[] = [];
  const is = (i: number, text: string) => !list[i]?.literal && list[i]?.text === text;
  const take = (i: number) => {if (list[i]?.literal) found.push(list[i]!.text);};
  for (let i = 0; i < list.length; i++) {
    // `a.require(x)` is a method; `...require(x)` is not.
    if (list[i]!.literal || (is(i - 1, '.') && !is(i - 2, '.'))) continue;
    if (is(i, 'from')) take(i + 1);
    else if (is(i, 'import')) {
      take(i + 1);
      if (is(i + 1, '(') && (is(i + 3, ')') || is(i + 3, ','))) take(i + 2);
    } else if (is(i, 'require') && is(i + 1, '(') && is(i + 3, ')')) take(i + 2);
  }
  return found;
}

// Lowercase lookup: an import may differ in letter case from the file on Windows.
function resolve(known: ReadonlyMap<string, string>, from: string, specifier: string): string[] {
  const name = specifier.replace(/[?#].*$/, '');
  if (!/^\.\.?(?:\/|$)/.test(name)) return [];
  const base = posix.join(posix.dirname(from), name).replace(/\/$/, '').toLowerCase();
  if (base === '..' || base.startsWith('../')) return [];
  const stem = base.replace(/\.(?:[cm]?js|jsx)$/, ''), ending = base.slice(stem.length);
  const sources = ({'.js': ['.ts', '.tsx', '.d.ts'], '.jsx': ['.tsx'], '.mjs': ['.mts', '.d.mts'], '.cjs': ['.cts', '.d.cts']})[ending] ?? [];
  const added = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.d.ts', '.json'];
  const index = base === '.' ? 'index' : `${base}/index`;
  for (const candidate of [base, ...sources.map(end => stem + end), ...added.map(end => base + end), ...added.map(end => index + end)]) {
    const hit = known.get(candidate);
    if (hit === undefined) continue;
    // A declaration next to real javascript describes it, so a change there reaches the importer too.
    const types = candidate === base && ending ? known.get(stem + ending.replace(/^\.([cm]?)jsx?$/, '.d.$1ts')) : undefined;
    return types === undefined ? [hit] : [hit, types];
  }
  return [];
}

// files: relative path with forward slashes -> text. The text of files that are not js/ts is not read.
export function readImports(files: ReadonlyMap<string, string>): ImportGraph {
  const paths = [...files.keys()].sort();
  const known = new Map(paths.map(path => [path.toLowerCase(), path]));
  const imports = new Map<string, string[]>();
  const importers = new Map<string, number>();
  const code = paths.filter(path => CODE.test(path));
  for (const path of code) importers.set(path, 0);
  for (const path of code) {
    const targets = new Set(specifiers(files.get(path)!).flatMap(name => resolve(known, path, name)));
    targets.delete(path);
    if (!targets.size) continue;
    imports.set(path, [...targets].sort());
    for (const target of targets) importers.set(target, (importers.get(target) ?? 0) + 1);
  }
  const shared = paths.filter(path => {
    const count = importers.get(path) ?? 0;
    return isManifest(path) || (count >= SHARED_MIN && count / code.length >= SHARED_RATIO);
  });
  return {files: paths, imports, importers, shared};
}
