// Small local SVG logos, filled from fixed official sources in the background when missing.
import {lstat, readFile, writeFile, mkdir} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import type {ProviderId} from '../shared/workplace.js';

/** light and dark are data: addresses; without a dark file both are the same. */
export type Logos = Partial<Record<ProviderId, {light: string; dark: string}>>;
const NAMES: [ProviderId, string][] = [['claude-code', 'claude'], ['codex', 'codex'], ['antigravity', 'antigravity']];
const MOST = 64 * 1024;
const SOURCES: Record<string, string> = {claude: 'https://claude.ai/favicon.svg', codex: 'https://openai.com/favicon.svg', antigravity: 'https://antigravity.google/favicon.svg'};
const attempts = new Map<string, {pending: boolean; retry: number}>();
function safe(bytes: Buffer): boolean {
  const text = bytes.toString('utf8');
  return bytes.length <= MOST && svgRoot(text) &&
    !/<(?:script|foreignObject|image|use|style|animate|set)\b|\bon\w+\s*=|(?:href|src)\s*=|url\s*\(|<!ENTITY/i.test(text);
}
async function download(file: string, name: string): Promise<void> {
  const state = {pending: true, retry: Infinity};
  attempts.set(file, state);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    let url = new URL(SOURCES[name]!);
    const host = url.hostname;
    for (let hops = 0; hops <= 3; hops++) {
      if (url.protocol !== 'https:' || url.username || url.password || url.port ||
          !(url.hostname === host || url.hostname.endsWith('.' + host))) return;
      const response = await fetch(url.href, {signal: controller.signal, redirect: 'manual', credentials: 'omit',
        referrerPolicy: 'no-referrer', headers: {Accept: 'image/svg+xml'}});
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location) return;
        url = new URL(location, url); continue;
      }
      if (!response.ok || Number(response.headers.get('content-length')) > MOST) {await response.body?.cancel(); return;}
      const reader = response.body?.getReader();
      if (!reader) return;
      const chunks: Buffer[] = []; let size = 0;
      try {
        for (;;) {
          const {done, value} = await reader.read();
          if (done) break;
          size += value.length;
          if (size > MOST) {await reader.cancel(); return;}
          chunks.push(Buffer.from(value));
        }
      } finally {reader.releaseLock();}
      const bytes = Buffer.concat(chunks);
      if (safe(bytes) && !controller.signal.aborted) {
        await mkdir(dirname(file), {recursive: true});
        await writeFile(file, bytes, {flag: 'wx'});
      }
      return;
    }
  } catch { /* Keep the letter, including when another writer made the file. */ }
  finally {clearTimeout(timer); state.pending = false; state.retry = Date.now() + 86400000;}
}
function darkCodex(light: string): string {
  const text = Buffer.from(light.split(',')[1]!, 'base64').toString('utf8');
  const white = text.replace(/(<svg\b[^>]*>)([\s\S]*)(<\/svg\s*>)/, '$1<defs><filter id="aw-white" color-interpolation-filters="sRGB"><feColorMatrix type="matrix" values="0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 1 0"/></filter></defs><g filter="url(#aw-white)">$2</g>$3');
  return 'data:image/svg+xml;base64,' + Buffer.from(white).toString('base64');
}

// The first element has to be <svg. The XML line, comments and a doctype may stand before it. Walked, not matched
// by one pattern, which could take very long on a made-up file.
function svgRoot(text: string): boolean {
  let rest = text.trimStart();
  for (;;) {
    const end = rest.startsWith('<?') ? '?>' : rest.startsWith('<!--') ? '-->' : rest.startsWith('<!') ? '>' : '';
    if (!end) return /^<svg[\s/>]/.test(rest);
    const at = rest.indexOf(end, 2);
    if (at < 0) return false;
    rest = rest.slice(at + end.length).trimStart();
  }
}

async function picture(file: string): Promise<string | undefined> {
  try {
    // lstat, so that a link is not a file here.
    const found = await lstat(file);
    if (!found.isFile() || found.size > MOST) return;
    const bytes = await readFile(file);
    if (!safe(bytes)) return;
    return 'data:image/svg+xml;base64,' + bytes.toString('base64');
  } catch {return;}
}

/** Missing logos download in the background; the current request keeps its letters. */
export async function readLogos(folder: string): Promise<Logos> {
  const logos: Logos = {};
  await Promise.all(NAMES.map(async ([id, name]) => {
    const file = join(folder, name + '.svg');
    const light = await picture(file);
    if (light) logos[id] = {light, dark: await picture(join(folder, name + '-dark.svg')) ?? (id === 'codex' ? darkCodex(light) : light)};
    else {
      try {await lstat(file);}
      catch (error) {
        const state = attempts.get(file);
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !state?.pending && (!state || Date.now() >= state.retry))
          void download(file, name);
      }
    }
  }));
  return logos;
}
