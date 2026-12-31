// The AI logos the user put on this PC, for the usage icons. A logo is its owner's trademark, so none ships with the
// app: only these fixed names are read from the folder, and whatever does not fit is skipped, so its letter stays.
import {lstat, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {ProviderId} from '../shared/workplace.js';

/** light and dark are data: addresses; without a dark file both are the same. */
export type Logos = Partial<Record<ProviderId, {light: string; dark: string}>>;
const NAMES: [ProviderId, string][] = [['claude-code', 'claude'], ['codex', 'codex'], ['antigravity', 'antigravity']];
const MOST = 64 * 1024;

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
    if (bytes.length > MOST || !svgRoot(bytes.toString('utf8'))) return;
    return 'data:image/svg+xml;base64,' + bytes.toString('base64');
  } catch {return;}
}

/** Reads only: a folder that is not there is an empty answer. */
export async function readLogos(folder: string): Promise<Logos> {
  const logos: Logos = {};
  await Promise.all(NAMES.map(async ([id, name]) => {
    const light = await picture(join(folder, name + '.svg'));
    if (light) logos[id] = {light, dark: await picture(join(folder, name + '-dark.svg')) ?? light};
  }));
  return logos;
}
