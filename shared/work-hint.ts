// Parses the Work-handoff marker appended by Chat AIs (D-080).
// Browser-safe: pure text logic, zero Node imports.

export const WORK_HINT_PREFIX = '[[WORK_HINT:';
export const WORK_HINT_SUFFIX = ']]';
export const MAX_REASON_LENGTH = 160;
export const MAX_GOAL_LENGTH = 500;
const MAX_MARKER_LINE_LENGTH = 1200;

export type WorkHint = { reason: string; goal: string };
export type ParsedWorkHint = { text: string; hint: WorkHint | null };

const DISCLAIMER_RE = /(붙이지|생략|포함하지|제외|사용하지|필요\s*없|안내\s*표시|표시(?:를|는|가)?\s*(?:안|미|없)|omit|not\s+(?:attach|include|add|emit|use)|no\s+work.?hint|skip(?:ped|ping)?)/i;
const SELF_NEGATING_HINT_RE = /(?:work|작업)\s*(?:이|가)?\s*(?:불필요|필요\s*없)|(?:표시|json|work.?hint).{0,16}(?:생략|붙이지|없음|미부착)|(?:no\s+work\s+needed|not\s+need(?:ed)?\s+for\s+work|omit\s+(?:marker|hint))/i;
const WRAP_CHAR = /[`*_]/;

function cleanField(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > max) return null;
  return cleaned;
}

/** Finds the end index (exclusive) of `[[WORK_HINT:...]]` starting at `start`, respecting JSON strings. */
function findMarkerEnd(line: string, start: number): number {
  let inString = false;
  let escape = false;
  for (let i = start + WORK_HINT_PREFIX.length; i < line.length; i++) {
    const ch = line[i]!;
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === ']' && line[i + 1] === ']') {
      return i + 2;
    }
  }
  return line.length;
}

function parsePayload(marker: string): WorkHint | null {
  if (marker.length > MAX_MARKER_LINE_LENGTH) return null;
  if (!marker.startsWith(WORK_HINT_PREFIX) || !marker.endsWith(WORK_HINT_SUFFIX)) return null;
  const inner = marker.slice(WORK_HINT_PREFIX.length, -WORK_HINT_SUFFIX.length).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(inner);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (!Object.keys(record).every(key => key === 'reason' || key === 'goal')) return null;
  const reason = cleanField(record.reason, MAX_REASON_LENGTH);
  const goal = cleanField(record.goal, MAX_GOAL_LENGTH);
  if (!reason || !goal) return null;
  if (SELF_NEGATING_HINT_RE.test(reason) || SELF_NEGATING_HINT_RE.test(goal)) return null;
  return { reason, goal };
}

/** Expands `[start, end)` to consume matching inline markdown wrappers (`**`, `` ` ``, `*`, `_`). */
function expandWrappers(line: string, start: number, end: number): [number, number] {
  let left = start;
  let right = end;
  while (left > 0 && right < line.length && WRAP_CHAR.test(line[left - 1]!) && line[left - 1] === line[right]) {
    left--;
    right++;
  }
  // If unclosed to end of line, also consume opening wrapper chars immediately before the marker.
  if (right === line.length) {
    while (left > 0 && WRAP_CHAR.test(line[left - 1]!)) left--;
  }
  return [left, right];
}

function hasSubstantiveText(value: string): boolean {
  const stripped = value
    .replace(/^\s*(?:[>*•-]+|\d+\.)\s*/g, '')
    .replace(/[`*_~()[\]]+/g, '')
    .trim();
  return stripped.length > 0;
}

function isPartialPrefix(fragment: string): boolean {
  return fragment.length > 0 && fragment.length < WORK_HINT_PREFIX.length && WORK_HINT_PREFIX.startsWith(fragment);
}

/** Strips a trailing partial prefix of `[[WORK_HINT:` on the last streaming line. */
function trimStreamingTail(line: string): { text: string; dropped: boolean; trimmed: boolean } {
  const maxCheck = Math.min(line.length, WORK_HINT_PREFIX.length - 1);
  for (let len = maxCheck; len >= 1; len--) {
    const tail = line.slice(line.length - len);
    if (!isPartialPrefix(tail)) continue;
    let cut = line.length - len;
    while (cut > 0 && WRAP_CHAR.test(line[cut - 1]!)) cut--;
    const before = line.slice(0, cut).trimEnd();
    if (!hasSubstantiveText(before)) return { text: '', dropped: true, trimmed: true };
    return { text: before, dropped: false, trimmed: true };
  }
  return { text: line, dropped: false, trimmed: false };
}

type Segment =
  | { kind: 'line'; text: string }
  | { kind: 'code'; lines: string[]; closed: boolean };

function segmentLines(lines: readonly string[]): Segment[] {
  const segments: Segment[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      const block = [line];
      i++;
      let closed = false;
      while (i < lines.length) {
        const inner = lines[i]!;
        block.push(inner);
        i++;
        if (/^\s*```/.test(inner)) {
          closed = true;
          break;
        }
      }
      segments.push({ kind: 'code', lines: block, closed });
    } else {
      segments.push({ kind: 'line', text: line });
      i++;
    }
  }
  return segments;
}

function extractLineMarkers(line: string): { hints: (WorkHint | null)[]; cleaned: string; dropped: boolean; touched: boolean } {
  if (!line.includes(WORK_HINT_PREFIX)) {
    if (line.includes('WORK_HINT') && DISCLAIMER_RE.test(line)) {
      return { hints: [], cleaned: '', dropped: true, touched: true };
    }
    return { hints: [], cleaned: line, dropped: false, touched: false };
  }

  const hints: (WorkHint | null)[] = [];
  const spans: [number, number][] = [];
  let pos = 0;
  while (pos < line.length) {
    const idx = line.indexOf(WORK_HINT_PREFIX, pos);
    if (idx === -1) break;
    const rawEnd = findMarkerEnd(line, idx);
    const marker = line.slice(idx, rawEnd);
    hints.push(parsePayload(marker));
    const [left, right] = expandWrappers(line, idx, rawEnd);
    spans.push([left, right]);
    pos = Math.max(right, idx + WORK_HINT_PREFIX.length);
  }

  let rebuilt = '';
  let cursor = 0;
  for (const [left, right] of spans) {
    if (left > cursor) rebuilt += line.slice(cursor, left);
    cursor = Math.max(cursor, right);
  }
  if (cursor < line.length) rebuilt += line.slice(cursor);

  const cleaned = rebuilt.replace(/\s{2,}/g, ' ').trimEnd();
  const hasValid = hints.some(h => h !== null);
  if (!hasSubstantiveText(cleaned) || (!hasValid && DISCLAIMER_RE.test(line))) {
    return { hints, cleaned: '', dropped: true, touched: true };
  }
  return { hints, cleaned, dropped: false, touched: true };
}

/**
 * Extracts a Work hint from an assistant reply and hides marker text from display.
 * - Accepts standalone, inline-at-end, markdown-wrapped (backticks, bold, bullet), and marker-only code block markers.
 * - Keeps code blocks that contain other content untouched.
 * - If a single valid marker is followed by closing remarks, hides only the marker and still returns the hint.
 * - Hides broken/duplicate/over-length `[[WORK_HINT:` fragments and omission disclaimers outside multi-line code blocks.
 * - While streaming, hides half-arrived prefixes at every character length and returns hint: null.
 */
export function parseWorkHint(raw: string, { streaming = false }: { streaming?: boolean } = {}): ParsedWorkHint {
  if (!raw) return { text: raw, hint: null };
  const segments = segmentLines(raw.split('\n'));
  const occurrences: (WorkHint | null)[] = [];
  const out: { text: string; removed?: boolean }[] = [];
  let modified = false;

  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s]!;
    if (seg.kind === 'code') {
      const inner = seg.closed ? seg.lines.slice(1, -1) : seg.lines.slice(1);
      const nonEmpty = inner.filter(l => l.trim());
      // While streaming, ignore a half-typed closing fence (` or ``) on the very last line.
      const effective = streaming && !seg.closed && s === segments.length - 1 && nonEmpty.length === 2 && /^\s*`{1,2}\s*$/.test(nonEmpty[1]!)
        ? [nonEmpty[0]!] : nonEmpty;
      if (effective.length === 1) {
        const only = effective[0]!;
        if (only.includes(WORK_HINT_PREFIX)) {
          const parsed = extractLineMarkers(only);
          if (parsed.dropped) {
            occurrences.push(...parsed.hints);
            out.push({ text: '', removed: true });
            modified = true;
            continue;
          }
        }
        if (streaming && !seg.closed && s === segments.length - 1) {
          const tail = trimStreamingTail(only);
          if (tail.dropped) {
            out.push({ text: '', removed: true });
            modified = true;
            continue;
          }
        }
      }
      for (const l of seg.lines) out.push({ text: l });
      continue;
    }

    const parsed = extractLineMarkers(seg.text);
    if (parsed.touched) {
      occurrences.push(...parsed.hints);
      modified = true;
      if (parsed.dropped) out.push({ text: '', removed: true });
      else out.push({ text: parsed.cleaned });
    } else {
      out.push({ text: seg.text });
    }
  }

  if (streaming) {
    // Check the very last line if it came from a normal (non-code) segment for partial prefix flash.
    const lastSeg = segments.at(-1);
    if (lastSeg?.kind === 'line') {
      const lastOut = out.at(-1);
      if (lastOut && !lastOut.removed) {
        const tail = trimStreamingTail(lastOut.text);
        if (tail.trimmed) {
          modified = true;
          if (tail.dropped) out[out.length - 1] = { text: '', removed: true };
          else out[out.length - 1] = { text: tail.text };
        }
      }
    }
  }

  if (!modified) return { text: raw, hint: null };

  // Reassemble lines cleanly: collapse blank-line gaps created by removed marker lines and trim trailing blank lines.
  const kept: string[] = [];
  let justRemoved = false;
  for (const item of out) {
    if (item.removed) {
      justRemoved = true;
      continue;
    }
    if (justRemoved && !item.text.trim() && (kept.length === 0 || !kept.at(-1)!.trim())) {
      continue;
    }
    justRemoved = false;
    kept.push(item.text);
  }
  while (kept.length > 0 && !kept.at(-1)!.trim()) kept.pop();

  const text = kept.join('\n');
  if (streaming) return { text, hint: null };

  const hint = occurrences.length === 1 && occurrences[0] !== null ? occurrences[0] : null;
  return { text, hint };
}
