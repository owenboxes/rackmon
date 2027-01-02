// The "/" commands of the app (docs/specs/commands.md): one list, and what a text box holds. No screen code here.
// App commands are never sent to an AI; CLI-only commands (group 'cli') belong to the picked agent's CLI.
import type {CliCommandInfo} from '../../shared/app-api.js';
import type {Lang} from '../i18n/dict.js';

export type Place = 'chat' | 'work';
export type CommandId = 'usage' | 'models' | 'settings' | 'help' | 'new' | 'model' | 'stop' | 'work' | 'team';
export type CommandGroup = 'common' | 'screen' | 'cli';
export type Command = {
  id: CommandId | `cli:${string}`;
  group: CommandGroup;
  name: Record<Lang, string>;
  about: Record<Lang, string>;
  /** Absent: on every screen. */
  place?: Place;
  /** Takes what is written after it. */
  takesText?: true;
  /** Exact name reported by the CLI (group 'cli' only). */
  cliName?: string;
  /** Argument hint reported by the CLI, trimmed; absent when empty. */
  hint?: string;
  kind?: 'builtin' | 'custom';
};

export const COMMANDS: readonly (Command & {id: CommandId})[] = [
  {id: 'usage', group: 'common', name: {ko: '사용량', en: 'usage'}, about: {ko: '남은 한도 보기', en: 'See the usage left'}},
  {id: 'models', group: 'common', name: {ko: '모델받기', en: 'models'}, about: {ko: '오픈 모델 화면 열기', en: 'Open the open models screen'}},
  {id: 'settings', group: 'common', name: {ko: '설정', en: 'settings'}, about: {ko: '설정 열기', en: 'Open settings'}},
  {id: 'help', group: 'common', name: {ko: '도움말', en: 'help'}, about: {ko: '모든 명령어 보기', en: 'See every command'}},
  {id: 'new', group: 'screen', place: 'chat', name: {ko: '새대화', en: 'new'}, about: {ko: '새 대화 시작', en: 'Start a new chat'}},
  {id: 'model', group: 'screen', place: 'chat', name: {ko: '모델', en: 'model'}, about: {ko: 'AI, 모델, 추론 수준 고르기', en: 'Choose AI, model and reasoning'}},
  {id: 'stop', group: 'screen', place: 'chat', name: {ko: '멈춤', en: 'stop'}, about: {ko: '답변 멈추기', en: 'Stop the answer'}},
  {id: 'work', group: 'screen', place: 'chat', takesText: true, name: {ko: '작업', en: 'work'},
    about: {ko: '적은 내용을 Work 목표 칸으로', en: 'Move your text to Work'}},
  {id: 'team', group: 'screen', place: 'work', name: {ko: '팀', en: 'team'}, about: {ko: '팀 구성', en: 'Set up the team'}},
  {id: 'stop', group: 'screen', place: 'work', name: {ko: '멈춤', en: 'stop'}, about: {ko: '작업 멈추기', en: 'Stop this work'}},
];

const RESERVED_NAMES = new Set(COMMANDS.flatMap(command => [command.name.ko.toLowerCase(), command.name.en.toLowerCase()]));
const BUILTIN_CLI_ABOUT: Record<string, Record<Lang, string>> = {
  context: {ko: 'AI가 지금 기억하는 양 보기', en: 'See how much the AI remembers now'},
  compact: {ko: '대화를 요약해 기억 공간 늘리기', en: 'Summarize the conversation to free up memory'},
  'code-review': {ko: '바뀐 코드 검토하기. 사용량이 큽니다', en: 'Review changed code. High usage'},
};

/** Turns the CLI's reported command list into Command items. RackMon command names always win. */
export function cliCommandsToList(raw: readonly CliCommandInfo[]): Command[] {
  const seen = new Set<string>(), out: Command[] = [];
  for (const info of raw) {
    const name = info.name.trim();
    if (!name || /[\s/]/.test(name)) continue;
    const key = name.toLowerCase();
    if (RESERVED_NAMES.has(key) || seen.has(key)) continue;
    seen.add(key);
    const plain = info.about.trim();
    const about = info.kind === 'builtin' && BUILTIN_CLI_ABOUT[key] ? BUILTIN_CLI_ABOUT[key]! : {ko: plain, en: plain};
    const hint = info.hint.trim();
    out.push({id: `cli:${name}`, group: 'cli', name: {ko: name, en: name}, about, takesText: true, cliName: name,
      ...(hint ? {hint} : {}), kind: info.kind});
  }
  return out;
}

/** The common commands, and of this place those the screen can run now. */
export const commandsFor = (place: Place, can: readonly CommandId[]) =>
  COMMANDS.filter(command => !command.place || command.place === place && can.includes(command.id));

const names = (command: Command) => [command.name.ko.toLowerCase(), command.name.en.toLowerCase()];
/** "/name" and what follows it. A slash inside the name makes it a path, not a command. */
export function commandParts(draft: string) {
  const match = /^\/([^\s/]*)(\s[\s\S]*)?$/.exec(draft);
  if (!match) return null;
  const rawRest = match[2] ?? '';
  return {
    name: match[1]!.toLowerCase(),
    spaced: match[2] !== undefined,
    rest: rawRest.trim(),
    multiline: /[\r\n]/.test(draft.trim()),
  };
}
/** What follows the name, for the command that takes text. */
export const restOf = (draft: string) => commandParts(draft)?.rest ?? '';
/** True when the draft starts with "/name" with no "/" inside the name (even with trailing text). Paths like "/home/user" return false. */
export function hasSlashCommandName(draft: string): boolean {
  const typed = commandParts(draft);
  return !!typed && typed.name.length > 0;
}

// Hangul initial consonants (초성) and final consonants (종성) for B-087 IME matching.
const CHOSUNG = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
const JONGSEONG = ['', 'ㄱ', 'ㄲ', 'ㄳ', 'ㄴ', 'ㄵ', 'ㄶ', 'ㄷ', 'ㄹ', 'ㄺ', 'ㄻ', 'ㄼ', 'ㄽ', 'ㄾ', 'ㄿ', 'ㅀ', 'ㅁ', 'ㅂ', 'ㅄ', 'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'];
const isChosung = (ch: string) => ch.length === 1 && CHOSUNG.includes(ch);
function chosungOf(ch: string): string {
  const code = ch.charCodeAt(0);
  return code >= 0xAC00 && code <= 0xD7A3 ? CHOSUNG[Math.floor((code - 0xAC00) / 588)]! : '';
}
const charFits = (target: string, query: string) => target === query || (isChosung(query) && chosungOf(target) === query);
function fitsAt(target: string, query: string, offset: number): boolean {
  if (offset + query.length > target.length) return false;
  for (let i = 0; i < query.length; i++) if (!charFits(target[offset + i]!, query[i]!)) return false;
  return true;
}
/** Splits a trailing Hangul syllable's single jongseong into base + chosung (e.g. "상" -> "사ㅇ" while typing "사용량"). */
function splitTrailingJong(query: string): string | null {
  if (!query) return null;
  const last = query.charCodeAt(query.length - 1);
  if (last < 0xAC00 || last > 0xD7A3) return null;
  const jongIdx = (last - 0xAC00) % 28;
  if (!jongIdx) return null;
  const consonant = JONGSEONG[jongIdx]!;
  if (!isChosung(consonant)) return null;
  return query.slice(0, -1) + String.fromCharCode(last - jongIdx) + consonant;
}
function chosungStartsWith(target: string, query: string): boolean {
  if (fitsAt(target, query, 0)) return true;
  const split = splitTrailingJong(query);
  return split !== null && fitsAt(target, split, 0);
}
function chosungIncludes(target: string, query: string): boolean {
  for (let i = 0; i <= target.length - query.length; i++) if (fitsAt(target, query, i)) return true;
  return false;
}

/** 0: exact name. 1: starts with. 2: chosung starts with. 3: inside name. 4: chosung inside name. 5: description. */
function rank(command: Command, query: string, lang: Lang): [number, number] | undefined {
  const all = names(command);
  const checks: ((name: string) => boolean)[] = [
    name => name === query,
    name => name.startsWith(query),
    name => chosungStartsWith(name, query),
    name => name.includes(query),
    ...(query.length > 1 ? [(name: string) => chosungIncludes(name, query)] : []),
  ];
  for (const [level, fits] of checks.entries()) {
    const hit = all.filter(fits);
    if (hit.length) return [level, Math.min(...hit.map(name => name.length))];
  }
  // One letter is in too many descriptions to narrow anything.
  return query.length > 1 && command.about[lang].toLowerCase().includes(query) ? [5, 0] : undefined;
}

/** The commands the menu offers for this draft; empty: no menu. */
export function matchCommands(draft: string, list: readonly Command[], lang: Lang): Command[] {
  const typed = commandParts(draft);
  if (!typed) return [];
  // After a space the name is done: only that command stays, and only if it may be followed by this.
  if (typed.spaced) return list.filter(command => names(command).includes(typed.name) && (!typed.rest || command.takesText));
  if (!typed.name) return [...list];
  return list.flatMap((command, order) => {
    const at = rank(command, typed.name, lang);
    return at ? [{command, at, order}] : [];
  }).sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1] || a.order - b.order).map(hit => hit.command);
}

/** A whole command: what to run. 'unavailable': a command of the app that cannot run here now. null: ordinary text. */
export function commandIn(draft: string, list: readonly Command[]): {command: Command; rest: string} | 'unavailable' | null {
  const typed = commandParts(draft);
  if (!typed?.name) return null;
  const named = (among: readonly Command[]) => among.find(command => names(command).includes(typed.name) && (!typed.rest || command.takesText));
  const here = named(list);
  if (here) return {command: here, rest: typed.rest};
  return named(COMMANDS) ? 'unavailable' : null;
}

/** The draft is a command being typed, not something the user wants kept. */
export const isEntry = (draft: string, list: readonly Command[], lang: Lang) =>
  commandIn(draft, list) !== null || matchCommands(draft, list, lang).length > 0;
