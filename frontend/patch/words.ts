import type {Cable, PatchIssue} from '../../shared/patch.mjs';
import {dict, type Lang} from '../i18n/dict.js';
import type {Wiring} from './logic.js';

export const words = dict({
  flip: '뒤집기', back: '배선', presets: '배선 프리셋', plain: '기본', plainText: '케이블 없음. 지금의 계층 구조',
  easy: '쉬운 일은 바로', easyText: '쉬운 일은 고른 팀이, 나머지는 코디네이터가',
  goal: '목표', coordinator: '코디네이터', merge: '합치기', classify: '분류', review: '검토', team: '이름 없는 팀', missing: '없는 모듈',
  owns: (folders: string) => `담당: ${folders}`, goalText: '사용자가 적은 일', coordinatorText: '일을 팀에 나눔', mergeText: '검사를 통과한 결과만 넣음',
  plugged: '케이블을 꽂은 팀에만 일을 나눕니다.', noWork: '일이 오지 않습니다.',
  workIn: '일 입력', workOut: '일 출력', resultIn: '결과 입력', resultOut: '결과 출력', unknown: '모르겠음',
  work: '일', result: '결과', cableKind: '꽂은 케이블', normalKind: '기본 연결', legend: '범례', cables: '케이블',
  settings: '설정', settingsOf: (name: string) => `${name} 설정`, addModule: '+ 분류 모듈',
  name: '이름', branches: '갈래', branchName: (n: number) => `갈래 ${n} 이름`, branchHint: (n: number) => `갈래 ${n} 힌트`, hint: '힌트',
  addBranch: '+ 갈래', newBranch: '새 갈래', removeBranch: (name: string) => `${name} 갈래 빼기`,
  method: '고르는 방법', byModel: '모델', byRule: '정해진 단어',
  wordsOf: (name: string) => `${name} 단어`, wordsHint: '쉼표로 나눕니다. 맞는 갈래가 없으면 "모르겠음"으로 갑니다.',
  modelHint: '모델은 갈래 이름과 힌트를 보고 고릅니다. 고르지 못하면 "모르겠음"으로 갑니다.', classifyAi: '분류 AI',
  localModel: '로컬 모델', noLocalModel: '설치된 로컬 모델이 없습니다.', removeModule: '이 모듈 빼기', done: '닫기',
  removeCable: '빼기', cable: (name: string) => `케이블 ${name}`, normalCable: (name: string) => `기본 연결 ${name}`,
  normalNote: '기본 연결은 뺄 수 없습니다. 다른 곳에 꽂으면 바뀝니다.',
  connected: '연결됨', connectTo: '이을 곳', noTargets: '이을 수 있는 잭이 없습니다.', empty: '비어 있음',
  issues: '저장하려면 고쳐 주세요', onBack: '배선에 고칠 곳이 있습니다.', openBack: '뒤집어서 고치기', onFront: '팀 구성에 고칠 곳이 있습니다.', openFront: '앞면에서 고치기',
  nextWork: '바꾼 배선은 다음 작업부터 씁니다.',
  plainTitle: '기본 배선으로 바꿀까요?', easyTitle: '쉬운 일은 바로', replaceBody: '지금의 분류 모듈과 케이블을 모두 바꿉니다.',
  easyTeam: '쉬운 일을 할 팀', easyNeedsFolder: '담당 폴더가 있는 팀이 필요합니다.', apply: '바꾸기',
  loseTitle: '케이블이 꽂힌 팀을 삭제할까요?', loseBody: '다음 케이블도 함께 빠집니다.', loseBranch: '비게 된 갈래는 다시 이어야 저장할 수 있습니다.',
}, {
  flip: 'Flip', back: 'Wiring', presets: 'Wiring presets', plain: 'Default', plainText: 'No cables: the hierarchy as it is',
  easy: 'Easy work goes direct', easyText: 'One team takes easy work, the coordinator the rest',
  goal: 'Goal', coordinator: 'Coordinator', merge: 'Merge', classify: 'Sort', review: 'Review', team: 'Unnamed team', missing: 'missing module',
  owns: folders => `Owns: ${folders}`, goalText: 'What you ask for', coordinatorText: 'Splits the work between teams', mergeText: 'Only checked results go in',
  plugged: 'Work goes only to the teams with a cable.', noWork: 'No work reaches this team.',
  workIn: 'work in', workOut: 'work out', resultIn: 'result in', resultOut: 'result out', unknown: 'Not sure',
  work: 'Work', result: 'Result', cableKind: 'Your cable', normalKind: 'Default link', legend: 'Legend', cables: 'Cables',
  settings: 'Settings', settingsOf: name => `${name} settings`, addModule: '+ Sorting module',
  name: 'Name', branches: 'Branches', branchName: n => `Branch ${n} name`, branchHint: n => `Branch ${n} hint`, hint: 'Hint',
  addBranch: '+ Branch', newBranch: 'New branch', removeBranch: name => `Remove branch ${name}`,
  method: 'How it chooses', byModel: 'A model', byRule: 'Fixed words',
  wordsOf: name => `${name} words`, wordsHint: 'Separate with commas. Work that matches no branch goes to "Not sure".',
  modelHint: 'The model reads the branch names and hints. If it cannot choose, work goes to "Not sure".', classifyAi: 'Sorting AI',
  localModel: 'Local model', noLocalModel: 'No installed local models.', removeModule: 'Remove this module', done: 'Close',
  removeCable: 'Unplug', cable: name => `Cable ${name}`, normalCable: name => `Default link ${name}`,
  normalNote: 'A default link cannot be removed. Plug the jack elsewhere to change it.',
  connected: 'Connected', connectTo: 'Connect to', noTargets: 'No jack can take this.', empty: 'empty',
  issues: 'Fix these before saving', onBack: 'The wiring has something to fix.', openBack: 'Flip to fix it', onFront: 'The team setup has something to fix.', openFront: 'Fix it on the front',
  nextWork: 'Changed wiring is used from the next work.',
  plainTitle: 'Go back to the default wiring?', easyTitle: 'Easy work goes direct', replaceBody: 'All sorting modules and cables are replaced.',
  easyTeam: 'Team for easy work', easyNeedsFolder: 'A team with an owned folder is needed.', apply: 'Replace',
  loseTitle: 'Delete a team with cables?', loseBody: 'These cables are removed with it.', loseBranch: 'Plug an emptied branch again before saving.',
});

/** The name of a module or team; teams come from the draft, by key. */
export type TeamName = (id: string) => string | undefined;
export function nodeName(wiring: Wiring, id: string, lang: Lang, team: TeamName): string {
  const t = words[lang];
  if (id === 'goal' || id === 'coordinator' || id === 'merge') return t[id];
  const module = wiring.modules.find(m => m.id === id);
  if (module) return module.name.trim() || t[module.kind];
  const found = team(id);
  return found === undefined ? t.missing : found.trim() || t.team;
}
export function outName(wiring: Wiring, node: string, out: string | undefined, lang: Lang, team: TeamName): string {
  const name = nodeName(wiring, node, lang, team), module = wiring.modules.find(m => m.id === node);
  if (!out) return name;
  const branch = module?.kind === 'classify' ? module.branches.find(b => b.id === out) : undefined;
  return `${name} · ${out === 'unknown' ? words[lang].unknown : branch?.name.trim() || out}`;
}
export const cableName = (wiring: Wiring, cable: Cable, lang: Lang, team: TeamName) =>
  `${outName(wiring, cable.from, cable.out, lang, team)} → ${nodeName(wiring, cable.to, lang, team)}`;

// shared/patch.mjs answers in Korean. Each sentence the screen can cause has its English here.
const ENGLISH: [RegExp, (...found: string[]) => string][] = [
  [/^(\d+)개 이상 (\d+)개 이하/, (min, max) => `Enter from ${min} to ${max}.`],
  [/^제어 문자 없이 (\d+)자 이내의/, max => `Enter text of at most ${max} characters, without control characters.`],
  [/^분류 AI는/, () => 'Sort with claude, antigravity or opencode.'],
  [/^등록된 AI/, () => 'Choose a known AI.'],
  [/^쓸 수 있는 모델/, () => 'Enter a usable model name, or leave it empty.'],
  [/effort/, () => 'Choose an effort this AI takes, or leave it empty.'],
  [/^검토 모듈은/, () => 'Review modules cannot be used yet. Remove the module and its cables.'],
  [/^있는 모듈이나 팀/, () => 'This cable ends at something that no longer exists. Unplug it.'],
  [/^이 모듈에 있는 출력/, () => 'This output jack does not exist. Unplug the cable.'],
  [/^한 출력 잭/, () => 'One output takes one cable.'],
  [/^같은 팀으로/, () => 'Keep one cable to the same team.'],
  [/^돌려보낼 횟수|^횟수 한도/, () => 'Only a send-back cable takes a limit, from 1 to 5.'],
  [/^일 잭은/, () => 'Work goes to a work input; a result goes to review or merge.'],
  [/^합치기에는/, () => 'Merge has no output.'],
  [/^코디네이터의 출력/, () => 'The coordinator connects to teams.'],
  [/^바로 일을 받는 팀/, () => 'A team that takes work directly needs an owned folder.'],
  [/^이 갈래에는/, () => 'This branch goes nowhere. Plug a cable in.'],
  [/^돌려보냄 잭/, () => 'The send-back jack needs a cable.'],
  [/^일의 길이/, () => 'Work goes round in a circle. Unplug one of the cables.'],
  [/아무것도 오지 않습니다/, () => 'Nothing reaches this module. Connect it or remove it.'],
  [/합치기에 닿을 수 없습니다/, () => 'Work here cannot reach merge.'],
  [/^결과를 만든 팀/, () => 'Choose a reviewer with another AI or model than the team.'],
];

/** One rule broken, said with names: where it is, then what to do. */
export function explain(issue: PatchIssue, wiring: Wiring, lang: Lang, team: TeamName): string {
  const [area, n, part, b] = issue.path.split('.');
  let where = '', message = issue.message;
  if (area === 'modules' && n !== undefined) {
    const module = wiring.modules[Number(n)];
    if (module) where = outName(wiring, module.id, part === 'branches' && module.kind === 'classify' ? module.branches[Number(b)]?.id : undefined, lang, team);
  } else if (area === 'cables' && n !== undefined) {
    const cable = wiring.cables[Number(n)];
    if (cable) where = cableName(wiring, cable, lang, team);
  }
  const named = /^(.+?)(에서 합치기에|에 아무것도)/.exec(message);
  if (named) {
    where = nodeName(wiring, named[1]!, lang, team);
    message = message.slice(named[1]!.length).replace(/^에서 /, '').replace(/^에 /, '');
  }
  if (lang === 'en') {
    const found = ENGLISH.find(([pattern]) => pattern.test(issue.message)), match = found?.[0].exec(issue.message);
    message = found ? found[1](...match!.slice(1)) : `This wiring breaks a rule (${issue.path}).`;
  }
  return where ? `${where}: ${message}` : message;
}
