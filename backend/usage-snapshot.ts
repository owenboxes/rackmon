import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UsageSourceSnapshot } from './usage-limits.js';

function collectFivehour(snapshot: Record<string, UsageSourceSnapshot>) {
  const bySource: Record<string, { usedPercent: number; readAt: string }> = {};
  for (const source of ['codex', 'agy-gemini', 'agy-3p', 'claude']) {
    const window = snapshot[source]?.fivehour;
    if (!window || !('usedPercent' in window)) continue;
    bySource[source] = { usedPercent: window.usedPercent, readAt: window.readAt };
  }
  const readings = Object.values(bySource);
  if (!readings.length) return null;
  return {
    fivehour: {
      usedPercent: Math.max(...readings.map(r => r.usedPercent)),
      readAt: readings.reduce((a, b) => Date.parse(a.readAt) <= Date.parse(b.readAt) ? a : b).readAt,
    },
    sources: Object.keys(bySource),
    bySource,
  };
}

export function pickFivehour(snapshot: Record<string, UsageSourceSnapshot>) {
  const picked = collectFivehour(snapshot);
  return picked && { ...picked.fivehour, sources: picked.sources };
}

export async function writeUsageSnapshot(
  supervisorDir: string,
  snapshot: Record<string, UsageSourceSnapshot>,
  now: number,
): Promise<boolean> {
  const picked = collectFivehour(snapshot);
  if (!picked) return false;

  const file = join(supervisorDir, 'usage-snapshot.json');
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify({
      ...picked, writtenAt: new Date(now).toISOString(),
    }), { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, file);
    return true;
  } catch {
    await rm(temporary, { force: true }).catch(() => {});
    return false;
  }
}
