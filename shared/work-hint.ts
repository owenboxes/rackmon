// Parses the trailing Work-handoff marker appended by Chat AIs (D-080).
// Browser-safe: pure text logic, zero Node imports.

export const WORK_HINT_PREFIX = '[[WORK_HINT:';
export const WORK_HINT_SUFFIX = ']]';
export const MAX_REASON_LENGTH = 160;
export const MAX_GOAL_LENGTH = 500;
const MAX_MARKER_LINE_LENGTH = 1200;

export type WorkHint = { reason: string; goal: string };
export type ParsedWorkHint = { text: string; hint: WorkHint | null };

function cleanField(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > max) return null;
  return cleaned;
}

function stripTrailingMarker(lines: readonly string[], markerIndex: number): string {
  let end = markerIndex;
  while (end > 0 && !lines[end - 1]!.trim()) end--;
  return lines.slice(0, end).join('\n');
}

function parsePayload(trimmedLine: string): WorkHint | null {
  if (trimmedLine.length > MAX_MARKER_LINE_LENGTH) return null;
  if (!trimmedLine.startsWith(WORK_HINT_PREFIX) || !trimmedLine.endsWith(WORK_HINT_SUFFIX)) return null;
  const inner = trimmedLine.slice(WORK_HINT_PREFIX.length, -WORK_HINT_SUFFIX.length).trim();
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
  return { reason, goal };
}

/**
 * Extracts a trailing Work hint from an assistant reply.
 * - Only accepts a marker on the final non-empty line outside fenced code blocks.
 * - Marker-like text inside code blocks or in the middle of the reply is left untouched.
 * - While streaming, hides both complete and half-arrived marker prefixes and returns hint: null.
 * - Broken or over-length markers at the end are stripped from displayed text and return hint: null.
 */
export function parseWorkHint(raw: string, { streaming = false }: { streaming?: boolean } = {}): ParsedWorkHint {
  if (!raw) return { text: raw, hint: null };
  const lines = raw.split('\n');

  // Track fenced code blocks the same way frontend/chat/logic.ts splitBlocks does.
  let inCode = false;
  let lastNonEmpty = -1;
  let lastNonEmptyInCode = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      inCode = !inCode;
      lastNonEmpty = i;
      lastNonEmptyInCode = true;
      continue;
    }
    if (line.trim()) {
      lastNonEmpty = i;
      lastNonEmptyInCode = inCode;
    }
  }

  if (lastNonEmpty < 0 || lastNonEmptyInCode) return { text: raw, hint: null };

  const lastLine = lines[lastNonEmpty]!;
  const trimmed = lastLine.trim();

  if (streaming) {
    // Full prefix anywhere on the last non-empty line, or a partial prefix on the very last (still-typing) line.
    if (trimmed.startsWith(WORK_HINT_PREFIX)) {
      return { text: stripTrailingMarker(lines, lastNonEmpty), hint: null };
    }
    if (lastNonEmpty === lines.length - 1 && WORK_HINT_PREFIX.startsWith(trimmed)) {
      return { text: stripTrailingMarker(lines, lastNonEmpty), hint: null };
    }
    return { text: raw, hint: null };
  }

  if (!trimmed.startsWith(WORK_HINT_PREFIX)) {
    return { text: raw, hint: null };
  }

  const stripped = stripTrailingMarker(lines, lastNonEmpty);
  const hint = parsePayload(trimmed);
  return { text: stripped, hint };
}
