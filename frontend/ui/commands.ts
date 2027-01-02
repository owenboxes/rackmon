// The "/" commands of the app (docs/specs/commands.md): one list, and what a text box holds. No screen code here.
// None of them is sent to an AI. The features of one CLI will join later as group 'cli'.
import type {Lang} from '../i18n/dict.js';

export type Place = 'chat' | 'work';
export type CommandId = 'usage' | 'models' | 'settings' | 'help' | 'new' | 'model' | 'stop' | 'work' | 'team';
export type CommandGroup = 'common' | 'screen' | 'cli';
export type Command = {id: CommandId; group: CommandGroup; name: Record<Lang, string>; about: Record<Lang, string>;
  /** Absent: on every screen. */
  place?: Place;
  /** Takes what is written after it. */
  takesText?: true};

export const COMMANDS: readonly Command[] = [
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

/** The common commands, and of this place those the screen can run now. */
export const commandsFor = (place: Place, can: readonly CommandId[]) =>
  COMMANDS.filter(command => !command.place || command.place === place && can.includes(command.id));

const names = (command: Command) => [command.name.ko, command.name.en];
/** "/name" and what follows it. A slash inside the name makes it a path, not a command. */
const parts = (draft: string) => {
  const match = /^\/([^\s/]*)(\s[\s\S]*)?$/.exec(draft);
  return match && {name: match[1]!.toLowerCase(), spaced: match[2] !== undefined, rest: (match[2] ?? '').trim()};
};
/** What follows the name, for the command that takes text. */
export const restOf = (draft: string) => parts(draft)?.rest ?? '';

/** 0: the whole name. 1: its start. 2: inside it. 3: in what it does. undefined: not this one. */
function rank(command: Command, query: string, lang: Lang): [number, number] | undefined {
  const all = names(command);
  for (const [level, fits] of [(name: string) => name === query, (name: string) => name.startsWith(query), (name: string) => name.includes(query)].entries()) {
    const hit = all.filter(fits);
    if (hit.length) return [level, Math.min(...hit.map(name => name.length))];
  }
  // One letter is in too many descriptions to narrow anything.
  return query.length > 1 && command.about[lang].toLowerCase().includes(query) ? [3, 0] : undefined;
}

/** The commands the menu offers for this draft; empty: no menu. */
export function matchCommands(draft: string, list: readonly Command[], lang: Lang): Command[] {
  const typed = parts(draft);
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
  const typed = parts(draft);
  if (!typed?.name) return null;
  const named = (among: readonly Command[]) => among.find(command => names(command).includes(typed.name) && (!typed.rest || command.takesText));
  const here = named(list);
  if (here) return {command: here, rest: typed.rest};
  return named(COMMANDS) ? 'unavailable' : null;
}

/** The draft is a command being typed, not something the user wants kept. */
export const isEntry = (draft: string, list: readonly Command[], lang: Lang) =>
  commandIn(draft, list) !== null || matchCommands(draft, list, lang).length > 0;
