// The team screen: above, the settings of the box chosen on the map; below, the map of where work goes (frontend/patch).
// Both edit one draft, saved together, and nothing is saved until the rules of both hold.
import {useEffect, useRef, useState, type ReactNode} from 'react';
import type {AgentInfo, AppOrg, OrgView} from '../../shared/app-api.js';
import type {Agent} from '../../shared/model-settings.mjs';
import type {PatchIssue} from '../../shared/patch.mjs';
import type {ProviderId} from '../../shared/workplace.js';
import {blockedBy, modelLabel} from '../chat/logic.js';
import {ApiFailure} from '../core/client.js';
import {useApp, useLoad, useResource, useWords} from '../core/context.js';
import type {Lang} from '../i18n/dict.js';
import {common} from '../i18n/common.js';
import {FlowCard, type AddMenu} from '../patch/flow-card.js';
import {layoutFlow, readWay, wayId, type FlowBox} from '../patch/flow-layout.js';
import {PHONE_MEDIA, useMedia} from '../patch/flow-map.js';
import {FlowPanel} from '../patch/flow-panel.js';
import {addReview, DIFFICULTY, lowerOf, removeModule, splitByDifficulty, teamCables, withoutTeams, type Wiring} from '../patch/logic.js';
import {cableName, explain, words as patchWords} from '../patch/words.js';
import {Button, Confirm, Failed} from '../ui/index.js';
import type {AgentEntry} from './ai-choice.js';
import {addMember, addTeam, addTeamBelow, addTeamCoordinator, AGENT_NAMES, applyDraft, canUseExtraAgent, check, defaultLocalModel, EXTRA_AGENTS, isAdvisor,
  isExtraAgent, memoryGB, parseFolders, patchIssues, pickableLocalModels, pickReviewer, presetDraft, PRESETS, readDraft, rebase, upperRefusal, type Draft, type DraftTeam, type Issue, type Member,
  type Preset} from './logic.js';
import {Menu, MenuItem} from './menu.js';
import {memberName, TeamPanel, TopPanel, type Ais} from './team-panel.js';
import {words} from './words.js';

/** touched: keep it when the user looks elsewhere. custom: edited by hand, so a preset asks first. */
type Editor = {org: AppOrg | null; revision: string | null; original: Draft; draft: Draft; preset: Preset | null;
  touched: boolean; custom: boolean};
const kept = new Map<string, Editor>();
const PROVIDERS: Partial<Record<Agent, ProviderId>> = {claude: 'claude-code', codex: 'codex', antigravity: 'antigravity'};
const AGENTS: readonly Agent[] = ['claude', 'codex', 'antigravity'];

function start(view: OrgView, lang: Lang): Editor {
  const original = readDraft(view.org), empty = !original.teams.length;
  return {org: view.org, revision: view.revision, original, preset: empty ? 'base' : null, touched: false, custom: false,
    draft: empty ? {...original, teams: presetDraft('base', lang)} : original};
}

/** The box a broken rule of the wiring is about. */
function issueNode(issue: PatchIssue, wiring: Wiring): string | undefined {
  const [area, n, part, b] = issue.path.split('.');
  if (area === 'modules') {
    const module = wiring.modules[Number(n)];
    const branch = part === 'branches' && module?.kind === 'classify' ? module.branches[Number(b)] : undefined;
    return branch ? wayId(module!.id, branch.id) : module?.id;
  }
  const cable = n === undefined ? undefined : wiring.cables[Number(n)];
  // A branch has a box of its own; the way down to a team below and a review's outputs are their team's and review's.
  if (cable) return cable.out && wiring.modules.some(m => m.id === cable.from && m.kind === 'classify') ? wayId(cable.from, cable.out) : cable.from;
  return wiring.modules.find(m => issue.message.startsWith(m.id))?.id;
}

type Head = (back: () => void, tools?: ReactNode) => ReactNode;

export function TeamPage({projectId}: {projectId: string}) {
  const {api, lang, navigate} = useApp(), t = useWords(words), shared = useWords(common);
  const view = useResource('org:' + projectId, () => api.call('GET /api/projects/:id/org', {params: {id: projectId}}),
    event => event.type === 'org' && event.project === projectId);
  const projects = useResource('projects', async () => (await api.call('GET /api/projects')).projects, event => event.type === 'project');
  const project = projects.data?.find(p => p.id === projectId);
  const [editor, setEditor] = useState<Editor | null>(() => kept.get(projectId) ?? null);
  useEffect(() => {
    const data = view.data;
    // A change made elsewhere never replaces what the user edited; saving handles that.
    if (data) setEditor(old => !old || !old.touched && old.revision !== data.revision ? start(data, lang) : old);
  }, [view.data]);
  useEffect(() => {if (editor?.touched) kept.set(projectId, editor); else kept.delete(projectId);}, [editor, projectId]);
  const leave = () => {kept.delete(projectId); setEditor(null); navigate({view: 'project', project: projectId});};
  const head: Head = (back, tools) => <div className="tb-head">
    <Button kind="sec" className="tb-back" aria-label={t.back} title={t.back} onClick={back}>‹</Button>
    <span className="tb-project mute" title={project?.name}>{project?.name ?? shared.projects}</span>
    <h1>{t.title}</h1>
    <span className="grow" />
    {tools}
  </div>;

  return <section data-screen="team" data-project={projectId}>
    {!editor && head(leave)}
    {view.error !== undefined && <Failed error={view.error} retry={() => void view.reload()} />}
    {editor ? <Builder key={projectId} head={head} limits={view.data?.limits} projectId={projectId} root={project?.rootCwd}
      editor={editor} setEditor={setEditor} leave={leave} />
      : view.loading && <div className="mute sm" role="status">{shared.loading}</div>}
  </section>;
}

/** first: the first field of the settings; heading: their title; the others: the name field of an agent just added. */
type Focus = 'first' | 'heading' | 'firstAgent' | 'lastAgent';

function Builder({projectId, root, editor, setEditor, leave, limits, head}: {projectId: string; root: string | undefined; editor: Editor;
  setEditor(next: Editor): void; leave(): void; limits: OrgView['limits'] | undefined; head: Head}) {
  const {api, lang, snapshot, auth, navigate} = useApp(), t = useWords(words), shared = useWords(common), p = useWords(patchWords);
  const phone = useMedia(PHONE_MEDIA);
  const {draft} = editor, wiring = draft.patch, issues = check(draft);
  // One rule broken for several teams reads the same each time, so it is said and counted once.
  const wiringIssues = patchIssues(draft).filter((x, i, all) => all.findIndex(y => y.path === x.path && y.message === x.message) === i);
  const toFix = issues.length + wiringIssues.length;
  const [asking, setAsking] = useState<{preset: Preset} | {off: string} | {remove: string} | {leave: true} | null>(null);
  const [saving, setSaving] = useState(false), [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<'saved' | 'conflict' | null>(null);
  // Teams whose difference was already explained on this visit.
  const explained = useRef(new Set<string>());
  const catalog = useLoad('models', () => api.call('GET /api/workplace/model-settings'));
  const agentsLoad = useLoad('agents', () => api.call('GET /api/agents'));
  const localModelsLoad = useLoad('local-models', () => api.call('GET /api/models'));
  const models = catalog.data?.catalog ?? [];
  const agentInfoMap = new Map<Agent, AgentInfo>((agentsLoad.data?.agents ?? []).map(a => [a.id, a]));
  const installedExtra = EXTRA_AGENTS.filter(id => agentInfoMap.get(id)?.installed === true);
  const pickableLocal = pickableLocalModels(localModelsLoad.data);
  const missingBuiltIn = AGENTS.filter(agent => {
    const provider = snapshot?.providers.find(x => x.id === PROVIDERS[agent]);
    return provider && blockedBy(provider, auth.status[provider.id]) === 'missing';
  });
  const isMissingAgent = (agent: Agent) =>
    isExtraAgent(agent) ? agentsLoad.data !== undefined && agentInfoMap.get(agent)?.installed !== true : missingBuiltIn.includes(agent);
  const ais: Ais = {catalog: models, missing: isMissingAgent, info: agent => agentInfoMap.get(agent),
    local: {view: localModelsLoad.data, rows: pickableLocal, error: localModelsLoad.error, reload: () => void localModelsLoad.reload()}};

  /** The AIs one button offers; one that cannot be picked says why. */
  function entries(current: Agent, list: readonly Agent[], extraReason?: string): AgentEntry[] {
    const all = list.includes(current) ? [...list] : [...list, current];
    if (extraReason) for (const extra of installedExtra) if (!all.includes(extra)) all.push(extra);
    return all.map(agent => {
      const missing = isMissingAgent(agent), allowed = list.includes(agent);
      const reason = missing ? t.notInstalled : !allowed && isExtraAgent(agent) ? extraReason : undefined;
      return {value: agent, disabled: missing || !allowed, ...(reason ? {reason} : {})};
    });
  }
  const memberAgents = (team: DraftTeam, member: Member) => entries(member.agent,
    canUseExtraAgent(team, member) ? [...AGENTS, ...installedExtra] : AGENTS,
    team.container ? t.extraNeedHost : member.coord ? t.extraNoCoord : isAdvisor(member) ? t.extraNoAdvisor : undefined);

  const text = (issue: Issue) => issue.code === 'badFolder' || issue.code === 'overlap' ? t[issue.code](issue.value!)
    : issue.code === 'coordinatorAgent' ? t.coordinatorAgent(issue.value ?? 'Antigravity')
    : issue.code === 'containerAgent' ? t.containerAgent(issue.value ?? '')
    : t[issue.code === 'teamName' ? 'teamNameIssue' : issue.code];
  const errors = (at: string, codes?: Issue['code'][], not = false) => issues.filter(i => i.at === at && (!codes || codes.includes(i.code) !== not))
    .map((i, n) => <span key={n} role="alert" className="err sm">{text(i)}</span>);
  const usedExtra = EXTRA_AGENTS.filter(id => draft.teams.some(team => team.members.some(m => m.agent === id)));

  // ---- What the settings show: the box chosen on the map, at first the first team.
  const [chosen, setChosen] = useState<string | null>(null);
  function exists(node: string) {
    const way = readWay(node);
    if (way) {
      const module = wiring.modules.find(m => m.id === way.module);
      return module?.kind === 'classify' && (way.branch === 'unknown' || module.branches.some(b => b.id === way.branch));
    }
    return ['goal', 'coordinator', 'merge'].includes(node) || draft.teams.some(x => x.key === node) || wiring.modules.some(m => m.id === node);
  }
  const selected = chosen && exists(chosen) ? chosen : draft.teams[0]?.key ?? 'coordinator';
  const team = draft.teams.find(x => x.key === selected);
  const screen = useRef<HTMLDivElement>(null), settings = useRef<HTMLDivElement>(null);
  // The box of the map the settings were opened from, which Escape goes back to.
  const from = useRef('');
  const [entered, setEntered] = useState<{focus: Focus} | null>(null);
  useEffect(() => {if (settings.current) settings.current.scrollTop = 0;}, [selected]);
  useEffect(() => {
    // A dialog keeps the focus to itself, so this waits until it is closed.
    if (!entered || asking) return;
    setEntered(null);
    const area = settings.current!, heading = area.querySelector<HTMLElement>('h2');
    const rows = area.querySelectorAll<HTMLElement>('.tb-agent input.tm-name');
    // On a phone a field would bring the keyboard over the screen, and the settings are above the map.
    const field = phone || entered.focus === 'heading' ? null
      : entered.focus === 'first' ? area.querySelector<HTMLElement>('input, select, textarea, button:not(:disabled)')
      : rows[entered.focus === 'firstAgent' ? 0 : rows.length - 1];
    const target = field ?? heading;
    target?.focus({preventScroll: true});
    (phone ? area : target)?.scrollIntoView({block: phone ? 'start' : 'nearest'});
  }, [entered, asking]);

  function select(node: string, focus?: Focus) {
    setChosen(node);
    if (focus) setEntered({focus});
  }
  function press(node: string, box: FlowBox | null, keyboard: boolean) {
    from.current = box?.id ?? '';
    select(node, keyboard || phone ? 'first' : undefined);
  }
  function backToMap() {
    const find = (attribute: string, value: string) => screen.current?.querySelector<HTMLElement>(`[${attribute}="${CSS.escape(value)}"]`);
    const box = find('data-box', from.current) ?? find('data-node', selected);
    (box?.querySelector<HTMLElement>('.fl-card-name') ?? box)?.focus();
  }

  // ---- Editing
  const edit = (next: Draft) => {setNotice(null); setError(null); setEditor({...editor, draft: next, touched: true, custom: true});};
  const editTeam = (next: DraftTeam) => edit({...draft, teams: draft.teams.map(x => x.key === next.key ? next : x)});
  const editWiring = (patch: Wiring) => edit({...draft, patch});

  // Who takes the easy work directly: a team work can come to, with a folder of its own or of a team below it.
  const lower = lowerOf(wiring), keys = draft.teams.map(x => x.key);
  const direct = draft.teams.find(x => !lower.has(x.key)
    && draft.teams.some(y => (y.key === x.key || lower.get(y.key) === x.key) && parseFolders(y.folders).length > 0));

  // A review of the chosen team, or of every team work comes to; its AI is another than theirs.
  const unreached = new Set(layoutFlow(wiring, draft.teams.map(x => ({key: x.key, agents: x.members.length}))).unreached);
  const working = keys.filter(key => !unreached.has(key));
  const reviewed = team ? [team.key] : working.length ? working : keys;
  const reviewers = (['antigravity', 'claude'] as const).map(agent => ({agent: agent as Agent, model: ''}))
    .concat([defaultLocalModel(pickableLocal), ...pickableLocal.map(row => row.id)].filter(Boolean).map(model => ({agent: 'opencode' as Agent, model})),
      models.filter(c => (c.provider === 'claude' || c.provider === 'antigravity') && c.modelId !== 'cli').map(c => ({agent: c.provider as Agent, model: c.modelId})))
    .filter(candidate => !isMissingAgent(candidate.agent));
  const reviewer = draft.teams.length && wiring.modules.length < 8 ? pickReviewer(draft, reviewed, reviewers) : null;
  // A saved sorting by difficulty only needs the goal again; a new one needs a team for the easy work.
  const sorted = wiring.cables.some(c => c.from === 'goal' && wiring.modules.some(m => m.id === c.to));
  const saved = wiring.modules.some(m => m.id === DIFFICULTY);
  const add: AddMenu = {
    team: team?.key,
    coordinators: new Map(draft.teams.flatMap(x => {
      const lead = x.members.find(m => m.coord);
      return lead ? [[x.key, memberName(lead, lang)] as const] : [];
    })),
    noSplit: sorted ? p.alreadySplit : !saved && wiring.modules.length >= 8 ? p.modulesFull : !saved && !direct ? p.needsFolder : undefined,
    noBelow(key) {
      const refused = upperRefusal(draft, key);
      return refused === 'depth' ? p.tooDeep : refused === 'lead' ? p.needsClaude(draft.teams.find(x => x.key === key)!.name.trim() || p.team) : undefined;
    },
    noReview: !draft.teams.length ? p.needsTeam : wiring.modules.length >= 8 ? p.modulesFull : reviewer ? undefined : p.noReviewer,
    addTeam() {
      const next = addTeam(draft, lang);
      edit(next);
      from.current = '';
      select(next.teams.at(-1)!.key, 'first');
    },
    addAgent(key) {
      editTeam(addMember(draft.teams.find(x => x.key === key)!, draft.teams));
      from.current = '';
      select(key, 'lastAgent');
    },
    addCoordinator(key) {
      editTeam(addTeamCoordinator(draft.teams.find(x => x.key === key)!, draft.teams));
      from.current = '';
      select(key, 'firstAgent');
    },
    addBelow(key) {
      const next = addTeamBelow(draft, key, lang);
      edit(next);
      from.current = '';
      select(next.teams.at(-1)!.key, 'first');
    },
    review() {
      const {agent, model} = reviewer!;
      const {wiring: next, id} = addReview(wiring, keys, reviewed, {name: p.review, agent, ...(model ? {model} : {})});
      editWiring(next);
      from.current = '';
      select(id, 'first');
    },
    split() {
      const next = splitByDifficulty(wiring, direct?.key ?? '', lang);
      editWiring(next);
      const module = next.modules.find(m => m.id === DIFFICULTY)!;
      from.current = '';
      select(wayId(DIFFICULTY, module.kind === 'classify' ? module.branches[0]!.id : 'unknown'), 'first');
    },
  };

  function applyPreset(preset: Preset) {
    const teams = presetDraft(preset, lang);
    for (const next of teams) if (!next.container) explained.current.add(next.key);
    setNotice(null);
    setError(null);
    setChosen(null);
    setEntered({focus: 'heading'});
    // Every team goes, so their cables go too; the dialog names them first.
    setEditor({...editor, draft: {...draft, teams, patch: withoutTeams(wiring, draft.teams.map(x => x.key))}, preset, touched: true, custom: false});
  }
  const replaces = editor.custom || !!editor.org?.tenants[0]?.teams.length;
  const drop = (key: string) => {
    edit({...draft, teams: draft.teams.filter(x => x.key !== key), patch: withoutTeams(wiring, [key])});
    setEntered({focus: 'heading'});
  };
  const removeTeam = (key: string) => {if (teamCables(wiring, [key]).length) setAsking({remove: key}); else drop(key);};
  /** The cables that go with these teams, by name, and the reviews only they led to. */
  function lost(keys: string[]) {
    const cables = teamCables(wiring, keys), name = (id: string) => draft.teams.find(x => x.key === id)?.name;
    const kept = withoutTeams(wiring, keys).modules, gone = wiring.modules.filter(m => !kept.includes(m));
    return cables.length > 0 && <>
      <span>{p.loseBody}</span>
      {cables.map((cable, i) => <span key={i} className="tm-lost">{cableName(wiring, cable, lang, name)}</span>)}
      {gone.length > 0 && <span>{p.loseReviews(gone.map(m => m.name).join(', '))}</span>}
      {cables.some(c => c.from.startsWith('classify:')) && <span>{p.loseBranch}</span>}
    </>;
  }
  const pick = (preset: Preset) => {if (replaces || preset === 'write') setAsking({preset}); else applyPreset(preset);};
  function toggleContainer(target: DraftTeam, on: boolean) {
    if (on || explained.current.has(target.key)) editTeam({...target, container: on});
    else setAsking({off: target.key});
  }

  async function save() {
    setSaving(true);
    setError(null);
    setNotice(null);
    // Saved teams get their ids, so the chosen one is found again by its place.
    const place = draft.teams.findIndex(x => x.key === selected);
    try {
      const answer = await api.call('PUT /api/projects/:id/org',
        {params: {id: projectId}, request: {org: applyDraft(editor.org, draft), revision: editor.revision}});
      const next = readDraft(answer.org);
      setEditor({org: answer.org, revision: answer.revision, original: next, draft: next, preset: null, touched: false, custom: false});
      if (place >= 0) setChosen(next.teams[place]?.key ?? null);
      setNotice('saved');
    } catch (failure) {
      // The real server answers a revision conflict as a plain 409, so the revision is what tells.
      if (failure instanceof ApiFailure && failure.status === 409) {
        const latest = await api.call('GET /api/projects/:id/org', {params: {id: projectId}}).catch(() => null);
        if (latest && latest.revision !== editor.revision) {
          const fresh = readDraft(latest.org);
          setEditor({org: latest.org, revision: latest.revision, original: fresh, draft: rebase(editor.original, draft, fresh),
            preset: null, touched: true, custom: true});
          setNotice('conflict');
          return;
        }
      }
      setError(failure);
    } finally {setSaving(false);}
  }

  // ---- What is wrong, and on which box
  const teamOf = (key: string) => draft.teams.find(x => x.key === key || x.members.some(m => m.key === key));
  const broken = [
    ...issues.map(issue => {
      const where = teamOf(issue.at);
      return {node: where?.key ?? 'coordinator', alert: issue.at === 'teams',
        text: where ? `${where.name.trim() || t.teamName}: ${text(issue)}` : issue.at === 'top' ? `${t.top}: ${text(issue)}` : text(issue)};
    }),
    ...wiringIssues.map(issue => ({node: issueNode(issue, wiring), alert: true,
      text: explain(issue, wiring, lang, id => draft.teams.find(x => x.key === id)?.name)})),
  ];
  const bad = new Set(broken.map(x => x.node).filter((x): x is string => !!x));

  const flowTeams = draft.teams.map(x => ({key: x.key, name: x.name,
    agents: x.members.map(m => ({key: m.key, name: memberName(m, lang), coord: m.coord}))}));
  function sorter(id: string) {
    const module = wiring.modules.find(m => m.id === id);
    if (!module) return '';
    if (module.kind === 'classify' && module.by.type === 'rule') return p.byWords;
    const {agent, model} = module.kind === 'review' ? module : module.by as Extract<typeof module.by, {type: 'model'}>;
    const entry = models.find(c => c.provider === agent && c.modelId === model);
    return entry ? modelLabel(entry, '', lang) : model?.replace(/^claude-/, '') ?? AGENT_NAMES[agent];
  }
  const chosenModule = wiring.modules.find(m => m.id === selected);
  const sorting = chosenModule?.kind === 'review' ? chosenModule.agent
    : chosenModule?.kind === 'classify' && chosenModule.by.type === 'model' ? chosenModule.by.agent : 'claude';

  const limit = editor.org?.tenants[0]?.limits?.teamsRunning;
  const containers = draft.teams.filter(x => x.container).length, together = Math.min(containers, limit === null ? containers : limit ?? 2);
  const asked = asking && ('preset' in asking || 'leave' in asking ? asking
    : draft.teams.find(x => x.key === ('off' in asking ? asking.off : asking.remove)));
  const offLines = <><span>{t.off1}</span><span>{t.off2}</span><span>{t.off3}</span></>;
  const openProject = () => navigate({view: 'project', project: projectId});
  const openModels = () => navigate({view: 'models'});

  return <>
    {head(() => {if (editor.touched) setAsking({leave: true}); else leave();}, <>
      <span className="note sm tb-tofix" role="status">{toFix > 0 && t.toFix(toFix)}</span>
      <Menu label={t.presets} kind="sec" disabled={saving}>{close => PRESETS.map(preset => <MenuItem key={preset} title={t[preset]} text={t[`${preset}Text`]}
        pressed={editor.preset === preset} onClick={() => {close(); pick(preset);}} />)}</Menu>
      <Button kind="pri" disabled={saving || toFix > 0} onClick={() => void save()}>{saving ? t.saving : t.save}</Button>
    </>)}
    {error !== null && <div><Failed error={error} /><div className="mute sm">{t.keep}</div></div>}
    <div role="status">
      {notice === 'saved' && <div className="bar"><span>{t.saved}</span><Button kind="sec" onClick={openProject}>{t.toProject}</Button></div>}
      {notice === 'conflict' && <div className="bar"><span className="note grow">{t.conflict}</span>
        <Button kind="sec" onClick={() => {setEditor({...editor, draft: editor.original, touched: false, custom: false}); setNotice(null);}}>
          {t.useLatest}</Button></div>}
    </div>
    <div className="tb-screen" ref={screen}>
      {/* From an option, Escape belongs to the open dropdown, and from the AI box (drawn elsewhere) to that box. */}
      <div className="tb-top" ref={settings} role="region" aria-label={t.settings} data-selected={selected}
        onKeyDown={event => {
          if (event.key !== 'Escape' || !event.currentTarget.contains(event.target as Node) || event.target instanceof HTMLOptionElement) return;
          backToMap();
        }}>
        <fieldset key={selected} disabled={saving}>
          {team ? <TeamPanel team={team} draft={draft} root={root} limits={team.id ? limits?.[team.id] : undefined} ais={ais}
              agents={member => memberAgents(team, member)} errors={errors} saving={saving} onChange={editTeam} onWiring={editWiring}
              onContainer={on => toggleContainer(team, on)} onRemove={() => removeTeam(team.key)} openModels={openModels} openProject={openProject} />
            : selected === 'coordinator' ? <TopPanel top={draft.top} teams={draft.teams} wiring={wiring}
              agents={entries(draft.top.agent, ['claude', 'antigravity'], t.extraOnlyHostWorker)} ais={ais} errors={errors} saving={saving}
              teamsRunning={limit} onTop={top => edit({...draft, top})} onWiring={editWiring} openProject={openProject} />
            : <FlowPanel draft={draft} node={selected} onChange={editWiring} onSelect={node => select(node, 'heading')}
              models={{catalog: models, agents: entries(sorting, ['claude', 'antigravity', 'opencode']), disabled: saving,
                local: {rows: pickableLocal, loaded: localModelsLoad.data !== undefined}}} />}
        </fieldset>
      </div>
      <FlowCard wiring={wiring} teams={flowTeams} selected={selected} bad={bad} sorter={sorter} disabled={saving} add={add}
        onSelect={press} onRemoveModule={id => editWiring(removeModule(wiring, id))} />
    </div>
    {broken.length > 0 && <div className="tb-issues" role="group" aria-label={p.issues}><span className="sm">{p.issues}</span>
      {broken.map((x, i) => <button type="button" key={i} className="err sm" onClick={() => {
        from.current = '';
        if (x.node) select(x.node, 'first');
      }}><span {...(x.alert ? {role: 'alert'} : {})}>{x.text}</span></button>)}</div>}
    <div className="tm-notes mute sm">
      {together > 0 && <span>{t.memory(together, memoryGB(together))}</span>}
      {usedExtra.length > 0 && <span data-no-commands-note="">{t.noCommandsNote(usedExtra.map(a => AGENT_NAMES[a]).join(', '))}</span>}
      {missingBuiltIn.map(agent => <span key={agent} className="note">{t.missing(AGENT_NAMES[agent])}</span>)}
      {!toFix && <span>{t.nextWork}</span>}
    </div>
    {catalog.error !== undefined && <Failed error={catalog.error} retry={() => void catalog.reload()} />}

    {asking && asked && ('leave' in asking
      ? <Confirm title={t.leaveTitle} action={t.leaveAction} onClose={() => setAsking(null)} body={t.leaveBody} run={async () => leave()} />
      : 'preset' in asking
      ? <Confirm title={replaces ? t.replaceTitle : t.offTitle} action={replaces ? t.replace : t.off} onClose={() => setAsking(null)}
          run={async () => applyPreset(asking.preset)}
          body={<span className="tm-lines">{replaces && <span>{t.replaceBody}</span>}{asking.preset === 'write' && offLines}{lost(draft.teams.map(x => x.key))}</span>} />
      : 'remove' in asking
      ? <Confirm title={p.loseTitle} action={shared.remove} onClose={() => setAsking(null)}
          body={<span className="tm-lines">{lost([asking.remove])}</span>} run={async () => drop(asking.remove)} />
      : <Confirm title={t.offTitle} action={t.off} onClose={() => setAsking(null)} body={<span className="tm-lines">{offLines}</span>}
          run={async () => {explained.current.add(asking.off); editTeam({...asked as DraftTeam, container: false});}} />)}
  </>;
}
