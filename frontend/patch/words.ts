import type {Cable, PatchIssue} from '../../shared/patch.mjs';
import {dict, type Lang} from '../i18n/dict.js';
import type {Wiring} from './logic.js';

export const words = dict({
  map: '일이 흐르는 길',
  goal: '목표', coordinator: '코디네이터', merge: '합치기', classify: '분류', review: '검토', team: '이름 없는 팀', missing: '없는 모듈',
  unknown: '모르겠음', splits: '나눠서 맡김', direct: '한 명이 바로', checked: '검사 통과만', choose: '보낼 곳 고르기', byWords: '정해진 단어',
  boxSettings: (name: string) => `${name} 설정`, waySettings: (name: string) => `${name} 갈래 설정`,
  directSettings: (way: string, name: string) => `${way}에서 ${name} 설정 (한 명이 바로)`,
  flow: '흐름', flowHint: '칸을 누르면 위에서 설정합니다', direction: '흐름 방향', across: '가로', down: '세로',
  plusAgent: '+ 에이전트', addAgentTo: (name: string) => `${name}에 에이전트 더하기`, moreAgents: (n: number) => `외 ${n}명`,
  add: '+ 추가', addTeam: '팀', addTeamText: '새 팀을 흐름에 더합니다', addAgentItem: '에이전트', addAgentText: (name: string) => `${name}에 더합니다`,
  addLead: '팀 코디네이터', addLeadText: (name: string) => `${name}의 일을 나누고 확인합니다.`,
  takesOver: (name: string) => `지금 코디네이터 ${name} 대신 새 사람이 이어받습니다.`,
  pickTeam: '어느 팀에 더할까요?', asksTeam: '어느 팀인지 먼저 고릅니다', needsTeam: '팀을 먼저 더하세요',
  split: '난이도로 나누기 (추천)', splitWhy: '쉬운 일은 한 명이 바로 해서 사용량을 아낍니다.', needsFolder: '담당 폴더가 있는 팀이 필요합니다.',
  alreadySplit: '이미 일을 나누어 보내고 있습니다.', modulesFull: '모듈을 더 둘 수 없습니다.',
  goalText: '사용자가 적은 일이 여기서 시작합니다.', destination: '보낼 곳', firstDestination: '바로 보낼 곳', coordinatorSettings: '코디네이터 설정',
  toCoordinator: '코디네이터가 나눠 맡김', toTeam: (name: string) => `${name} 팀이 바로`, noFolder: (name: string) => `${name} (담당 폴더 없음)`,
  toClassify: (name: string) => `${name}에서 다시 나눔`, pickFirst: '고르세요',
  unknownText: '분류가 고르지 못한 일이 갑니다.', splitTeams: '일을 나눌 팀', lastTeam: '한 팀은 남겨야 합니다.', ai: 'AI',
  mergeText: '검사를 통과해야 프로젝트에 들어갑니다. 뺄 수 없습니다.',
  unreached: '일이 오지 않는 팀', unused: '흐름에 없는 모듈',
  addBelow: '아래 팀', addBelowText: (name: string) => `${name}의 일을 나누어 받는 새 팀`, belowOf: (name: string) => `${name} 아래`,
  needsClaude: (name: string) => `${name}에 Claude 코디네이터가 있어야 합니다.`, tooDeep: '아래 팀은 한 단계까지만 둘 수 있습니다.',
  sharesBelow: '아래 팀과 나눔', sharedSettings: (way: string, name: string) => `${way}에서 ${name} 설정 (아래 팀과 나눔)`, sub: (from: string, to: string) => `${from} → ${to} (아래 팀)`,
  addReview: '검토', addReviewText: '만든 팀과 다른 AI나 다른 모델이 결과를 보고 통과시키거나 돌려보냅니다.', noReviewer: '만든 팀과 다른 AI나 다른 모델을 고를 수 없습니다.',
  sameAs: (who: string) => `같은 모델로 보는 에이전트: ${who}. 다른 AI나 다른 모델을 고르세요.`,
  maker: '만든 팀', pass: '통과', back: '돌려보냄', sentBack: (n: number) => `돌려보냄 ${n}회`, reviewAi: '검토 AI',
  rounds: '돌려보내는 횟수', reviewOf: '볼 팀 결과', removeReview: '검토 없애기', lastReviewed: '한 팀의 결과는 남겨야 합니다.',
  reviewOrder: '다른 검토와 순서가 엇갈려 고를 수 없습니다.', loseReviews: (names: string) => `함께 없어지는 검토: ${names}`,
  name: '이름', branchName: (n: number) => `갈래 ${n} 이름`, branchHint: (n: number) => `갈래 ${n} 설명`, hint: '설명',
  addBranch: '+ 갈래', newBranch: '새 갈래', dropBranch: '이 갈래 빼기',
  method: '고르는 방법', byModel: '모델', byRule: '정해진 단어',
  wordsOf: (name: string) => `${name} 단어`, wordsHint: '단어는 갈래마다 쉼표로 나누어 적습니다. 맞는 갈래가 없으면 "모르겠음"으로 갑니다.',
  modelHint: '모델은 갈래 이름과 설명을 보고 고릅니다. 고르지 못하면 "모르겠음"으로 갑니다.', classifyAi: '분류 AI',
  noLocalModel: '설치된 로컬 모델이 없습니다.', removeModule: '분류 없애기', removeExtra: (name: string) => `${name} 없애기`,
  issues: '저장하려면 고쳐 주세요',
  loseTitle: '흐름에서 쓰는 팀을 삭제할까요?', loseBody: '다음 연결도 함께 빠집니다.', loseBranch: '비게 된 갈래는 보낼 곳을 다시 골라야 저장할 수 있습니다.',
}, {
  map: 'How work flows',
  goal: 'Goal', coordinator: 'Coordinator', merge: 'Merge', classify: 'Sort', review: 'Review', team: 'Unnamed team', missing: 'missing module',
  unknown: 'Not sure', splits: 'splits the work', direct: 'one person, direct', checked: 'checked only', choose: 'Choose where', byWords: 'fixed words',
  boxSettings: name => `${name} settings`, waySettings: name => `Branch ${name} settings`,
  directSettings: (way, name) => `${name} settings (directly from ${way})`,
  flow: 'Flow', flowHint: 'Press a box to set it above', direction: 'Direction of the flow', across: 'Across', down: 'Down',
  plusAgent: '+ Agent', addAgentTo: name => `Add an agent to ${name}`, moreAgents: n => `${n} more`,
  add: '+ Add', addTeam: 'Team', addTeamText: 'A new team in the flow', addAgentItem: 'Agent', addAgentText: name => `Joins ${name}`,
  addLead: 'Team coordinator', addLeadText: name => `Splits and checks the work of ${name}.`,
  takesOver: name => `The new one takes over from ${name}.`,
  pickTeam: 'Which team?', asksTeam: 'You choose the team first', needsTeam: 'Add a team first',
  split: 'Split by difficulty (recommended)', splitWhy: 'One person does easy work directly, which saves usage.', needsFolder: 'A team with an owned folder is needed.',
  alreadySplit: 'The work is already sorted.', modulesFull: 'No more modules fit.',
  goalText: 'What you ask for starts here.', destination: 'Send to', firstDestination: 'Send first to', coordinatorSettings: 'Coordinator settings',
  toCoordinator: 'Coordinator splits it', toTeam: name => `${name} team, directly`, noFolder: name => `${name} (no owned folder)`,
  toClassify: name => `Sort again with ${name}`, pickFirst: 'Choose',
  unknownText: 'Work the sorting cannot decide goes here.', splitTeams: 'Teams it gives work to', lastTeam: 'One team has to stay.', ai: 'AI',
  mergeText: 'Only what passes the checks goes into the project. This cannot be removed.',
  unreached: 'Teams no work reaches', unused: 'Modules outside the flow',
  addBelow: 'Team below', addBelowText: name => `A new team that takes on part of ${name}'s work`, belowOf: name => `below ${name}`,
  needsClaude: name => `${name} needs a Claude coordinator.`, tooDeep: 'Teams below teams go one level deep only.',
  sharesBelow: 'shared below', sharedSettings: (way, name) => `${name} settings (shared below, from ${way})`, sub: (from, to) => `${from} → ${to} (team below)`,
  addReview: 'Review', addReviewText: 'Another AI or model than the team\'s reads the result, then passes it or sends it back.', noReviewer: 'No other AI or model than the teams use can be chosen.',
  sameAs: who => `Counted as the same model: ${who}. Choose another AI or model.`,
  maker: 'its team', pass: 'passed', back: 'sent back', sentBack: n => `Sent back ×${n}`, reviewAi: 'Reviewing AI',
  rounds: 'Times it may send back', reviewOf: 'Results it reads', removeReview: 'Remove review', lastReviewed: 'One team\'s results have to stay.',
  reviewOrder: 'Cannot be chosen: it would cross the order of another review.', loseReviews: names => `Reviews removed with them: ${names}`,
  name: 'Name', branchName: n => `Branch ${n} name`, branchHint: n => `Branch ${n} description`, hint: 'Description',
  addBranch: '+ Branch', newBranch: 'New branch', dropBranch: 'Remove this branch',
  method: 'How it chooses', byModel: 'A model', byRule: 'Fixed words',
  wordsOf: name => `${name} words`, wordsHint: 'Each branch has its words, separated with commas. Work that matches no branch goes to "Not sure".',
  modelHint: 'The model reads the branch names and descriptions. If it cannot choose, work goes to "Not sure".', classifyAi: 'Sorting AI',
  noLocalModel: 'No installed local models.', removeModule: 'Remove sorting', removeExtra: name => `Remove ${name}`,
  issues: 'Fix these before saving',
  loseTitle: 'Delete a team the flow uses?', loseBody: 'These links are removed with it.', loseBranch: 'Choose where an emptied branch goes before saving.',
});

/** The name of a module or team; teams come from the draft, by key. */
export type TeamName = (id: string) => string | undefined;
export function nodeName(wiring: Wiring, id: string, lang: Lang, team: TeamName): string {
  const t = words[lang];
  if (id === 'goal' || id === 'coordinator' || id === 'merge' || id === 'maker') return t[id];
  const module = wiring.modules.find(m => m.id === id);
  if (module) return module.name.trim() || t[module.kind];
  const found = team(id);
  return found === undefined ? t.missing : found.trim() || t.team;
}
export function outName(wiring: Wiring, node: string, out: string | undefined, lang: Lang, team: TeamName): string {
  const name = nodeName(wiring, node, lang, team), module = wiring.modules.find(m => m.id === node);
  if (!out || out === 'sub') return name;
  if (module?.kind === 'review') return `${name} · ${out === 'pass' ? words[lang].pass : out === 'back' ? words[lang].back : out}`;
  const branch = module?.kind === 'classify' ? module.branches.find(b => b.id === out) : undefined;
  return `${name} · ${out === 'unknown' ? words[lang].unknown : branch?.name.trim() || out}`;
}
export function cableName(wiring: Wiring, cable: Cable, lang: Lang, team: TeamName) {
  const from = outName(wiring, cable.from, cable.out, lang, team), to = nodeName(wiring, cable.to, lang, team);
  return cable.out === 'sub' ? words[lang].sub(from, to) : `${from} → ${to}`;
}

// shared/patch.mjs answers in Korean and speaks of cables and jacks, which the flow map does not show. Each sentence the
// screen can cause is said again here; a null Korean sentence is fine as it is.
const SENTENCES: [RegExp, string | null, (...found: string[]) => string][] = [
  [/^(\d+)개 이상 (\d+)개 이하/, null, (min, max) => `Enter from ${min} to ${max}.`],
  [/^제어 문자 없이 (\d+)자 이내의/, null, max => `Enter text of at most ${max} characters, without control characters.`],
  [/^분류 AI는/, null, () => 'Sort with claude, antigravity or opencode.'],
  [/^검토 AI는/, null, () => 'Review with claude, antigravity or opencode.'],
  [/^쓸 수 있는 모델/, null, () => 'Enter a usable model name, or leave it empty.'],
  [/effort/, null, () => 'Choose an effort this AI takes, or leave it empty.'],
  [/^있는 모듈이나 팀/, '없어진 곳으로 보내고 있습니다. 보낼 곳을 다시 고르세요.', () => 'Work goes to something that no longer exists. Choose where again.'],
  [/^이 모듈에 있는 출력/, '없는 갈래에서 나가는 연결이 있습니다.', () => 'A link starts at a branch that does not exist.'],
  [/^한 출력 잭/, '한 곳에서는 한 곳으로만 보낼 수 있습니다.', () => 'Only one destination is allowed here.'],
  [/^같은 팀으로/, '같은 팀이 두 번 골라져 있습니다.', () => 'The same team is chosen twice.'],
  [/^돌려보낼 횟수|^횟수 한도/, '돌려보내는 횟수를 확인하세요.', () => 'Check the limit on sending work back.'],
  [/^일 잭은/, '일은 분류·코디네이터·팀으로, 결과는 검토나 합치기로 보냅니다.', () => 'Work goes to sorting, the coordinator or a team; results go to a review or merge.'],
  [/^합치기에는/, '합치기 뒤로는 보낼 수 없습니다.', () => 'Nothing goes on after merge.'],
  [/^코디네이터의 출력/, '코디네이터는 팀에만 일을 보냅니다.', () => 'The coordinator gives work to teams only.'],
  [/^바로 일을 받는 팀/, null, () => 'A team that takes work directly needs an owned folder.'],
  [/^이 갈래에는/, '이 갈래의 보낼 곳을 고르세요.', () => 'Choose where this branch goes.'],
  [/^돌려보냄 잭에는/, '돌려보내는 횟수를 정해 주세요.', () => 'Set how many times work may be sent back.'],
  [/^돌려보냄 잭은/, '돌려보낸 일은 만든 팀으로만 갑니다. 이 검토를 없애고 다시 더하세요.', () => 'Work sent back only goes to the team that made it. Remove this review and add it again.'],
  [/^아래 팀 잭은/, '아래에는 팀만 둘 수 있습니다.', () => 'Only a team can be below a team.'],
  [/^팀은 자기 자신을/, null, () => 'A team cannot be below itself.'],
  [/^팀 아래의 팀은/, null, () => 'Teams below teams go one level deep only.'],
  [/^아래 팀은 위 팀을 하나만/, null, () => 'A team can be below one team only.'],
  [/^위 팀에는/, null, () => 'The upper team needs a coordinator that uses claude, antigravity or opencode.'],
  [/^아래 팀은 위 팀에서만/, '아래 팀은 위 팀에서만 일을 받습니다. 다른 곳에서 보내는 것을 빼세요.', () => 'A team below another gets work from that team only.'],
  [/^일의 길이/, '일이 한 바퀴 돌아옵니다. 분류끼리 서로 보내지 않게 하세요.', () => 'Work goes round in a circle. Change one of the destinations.'],
  [/아무것도 오지 않습니다/, '아무 일도 오지 않습니다. 일을 여기로 보내거나 없애세요.', () => 'No work reaches this. Send work here or remove it.'],
  [/합치기에 닿을 수 없습니다/, '일이 합치기까지 가지 못합니다.', () => 'Work here cannot reach merge.'],
  [/^결과를 만든 팀/, null, () => 'Choose a reviewer with another AI or model than the team.'],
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
  const found = SENTENCES.find(([pattern]) => pattern.test(issue.message));
  if (lang === 'ko') message = found?.[1] ?? message;
  else message = found ? found[2](...found[0].exec(issue.message)!.slice(1)) : `This flow breaks a rule (${issue.path}).`;
  return where ? `${where}: ${message}` : message;
}
