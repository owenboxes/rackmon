// Team builder in two tabs: Flow, the map of where work goes (frontend/patch), and Team, where the teams are set up.
// Both edit one draft, saved together, and nothing is saved until the rules of both hold.
import {useEffect, useRef, useState} from 'react';
import type {AgentInfo, AppOrg, OrgView} from '../../shared/app-api.js';
import type {Agent} from '../../shared/model-settings.mjs';
import type {Fit, ModelRow, ModelsView} from '../../shared/models.js';
import type {ModelSettingsView, ProviderId} from '../../shared/workplace.js';
import {blockedBy} from '../chat/logic.js';
import {aiLetter} from '../core/ai.js';
import {ApiFailure} from '../core/client.js';
import {useApp, useLoad, useResource, useWords} from '../core/context.js';
import type {Lang} from '../i18n/dict.js';
import {common} from '../i18n/common.js';
import {failedMostCoding} from '../models/logic.js';
import {Button, Confirm, Failed, FolderButton, Select, Switch} from '../ui/index.js';
import {FlowTab} from '../patch/flow-tab.js';
import {teamCables, withoutTeams} from '../patch/logic.js';
import {cableName, words as patchWords} from '../patch/words.js';
import {addFolder, addMember, addTeam, AGENT_NAMES, applyDraft, canUseExtraAgent, check, DEFAULT_GOAL_MODELS, defaultLocalModel, EXTRA_AGENTS,
  isAdvisor, isCodingTeam, isExtraAgent, localModelRow, memoryGB, parseFolders, patchIssues, pickableLocalModels, pickedFolder, presetDraft, PRESETS, readDraft, rebase,
  roleLabel, setAgent, setCoordinator, withAgent, type Choice, type Draft, type DraftTeam, type Issue, type Member, type Preset} from './logic.js';
import {ModelChoice} from './model-choice.js';
import {Tree} from './tree.js';
import {useTeamView, ViewSwitch} from './view-switch.js';
import {words} from './words.js';

type Tab = 'flow' | 'team';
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

export function TeamPage({projectId}: {projectId: string}) {
  const {api, lang, navigate} = useApp(), t = useWords(words), shared = useWords(common);
  const view = useResource('org:' + projectId, () => api.call('GET /api/projects/:id/org', {params: {id: projectId}}),
    event => event.type === 'org' && event.project === projectId);
  const projects = useResource('projects', async () => (await api.call('GET /api/projects')).projects, event => event.type === 'project');
  const project = projects.data?.find(p => p.id === projectId), name = project?.name ?? '';
  const [layout, setLayout] = useTeamView();
  const patchText = useWords(patchWords);
  const [opened, setOpened] = useState<{project: string; tab: Tab} | null>(null);
  const [editor, setEditor] = useState<Editor | null>(() => kept.get(projectId) ?? null);
  useEffect(() => {
    const data = view.data;
    // A change made elsewhere never replaces what the user edited; saving handles that.
    if (data) setEditor(old => !old || !old.touched && old.revision !== data.revision ? start(data, lang) : old);
  }, [view.data]);
  useEffect(() => {if (editor?.touched) kept.set(projectId, editor); else kept.delete(projectId);}, [editor, projectId]);
  // Chosen once, from what is saved: the first save must not turn the screen over.
  const tab = opened?.project === projectId ? opened.tab : null;
  const setTab = (next: Tab) => setOpened({project: projectId, tab: next});
  if (editor && !tab) setTab(editor.original.teams.length ? 'flow' : 'team');
  const leave = () => {kept.delete(projectId); setEditor(null); navigate({view: 'project', project: projectId});};

  /** Arrows move between the two tabs, as in any tab list. */
  function arrows(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!tab || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    const next = tab === 'flow' ? 'team' : 'flow';
    setTab(next);
    event.currentTarget.querySelector<HTMLElement>(`[data-tab-button=${next}]`)?.focus();
  }

  return <section data-screen="team" data-project={projectId} data-layout={layout} data-tab={tab ?? undefined}>
    <div className="tm-crumb"><Button onClick={leave} title={name}>{name || shared.projects}</Button>/<span>{t.title}</span></div>
    <div className="tm-page-head"><h1>{t.title}</h1><div className="tm-head-tools">
      {tab === 'team' && <ViewSwitch view={layout} setView={setLayout} />}
      <div className="tm-tabs" role="tablist" aria-label={patchText.tabs} onKeyDown={arrows}>
        {(['flow', 'team'] as const).map(id => <button type="button" role="tab" key={id} id={'tm-tab-' + id} data-tab-button={id}
          aria-selected={tab === id} tabIndex={tab === id ? 0 : -1} disabled={!editor} onClick={() => setTab(id)}>
          {id === 'flow' ? patchText.flowTab : patchText.teamTab}</button>)}
      </div></div></div>
    {tab === 'team' && <div className="mute">{t.intro}</div>}
    {view.error !== undefined && <Failed error={view.error} retry={() => void view.reload()} />}
    {editor && tab ? <Builder tab={tab} setTab={setTab} limits={view.data?.limits} projectId={projectId} root={project?.rootCwd} editor={editor} setEditor={setEditor} leave={leave} />
      : view.loading && <div className="mute sm" role="status">{shared.loading}</div>}
  </section>;
}

function Builder({projectId, root, editor, setEditor, leave, limits, tab, setTab}:
  {tab: Tab; setTab(tab: Tab): void; limits: OrgView['limits'] | undefined; projectId: string; root: string | undefined; editor: Editor; setEditor(next: Editor): void; leave(): void}) {
  const {api, lang, snapshot, auth, navigate} = useApp(), t = useWords(words), shared = useWords(common);
  const {draft} = editor, issues = check(draft), wiringIssues = patchIssues(draft), toFix = issues.length + wiringIssues.length;
  const patchText = useWords(patchWords);
  const [asking, setAsking] = useState<{preset: Preset} | {off: string} | {remove: string} | null>(null);
  const [saving, setSaving] = useState(false), [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<'saved' | 'conflict' | null>(null);
  // The team (or 'top') to show once the Team tab is open.
  const [showing, setShowing] = useState<string | null>(null);
  const teamPanel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (tab !== 'team' || !showing) return;
    const node = teamPanel.current?.querySelector<HTMLElement>(showing === 'top' ? '.tm-topnode' : `[data-team="${CSS.escape(showing)}"]`);
    node?.scrollIntoView({block: 'nearest'});
    node?.querySelector('input')?.focus();
    setShowing(null);
  }, [tab, showing]);
  // Teams whose difference was already explained on this visit.
  const explained = useRef(new Set<string>());
  const catalog = useLoad('models', () => api.call('GET /api/workplace/model-settings'));
  const agentsLoad = useLoad('agents', () => api.call('GET /api/agents'));
  const localModelsLoad = useLoad('local-models', () => api.call('GET /api/models'));
  const models = catalog.data?.catalog ?? [];
  const agentInfoMap = new Map((agentsLoad.data?.agents ?? []).map(a => [a.id, a]));
  const installedExtra = EXTRA_AGENTS.filter(id => agentInfoMap.get(id)?.installed === true);
  const pickableLocal = pickableLocalModels(localModelsLoad.data);
  const missingBuiltIn = AGENTS.filter(agent => {
    const provider = snapshot?.providers.find(p => p.id === PROVIDERS[agent]);
    return provider && blockedBy(provider, auth.status[provider.id]) === 'missing';
  });
  const isMissingAgent = (agent: Agent) =>
    isExtraAgent(agent) ? agentsLoad.data !== undefined && agentInfoMap.get(agent)?.installed !== true : missingBuiltIn.includes(agent);
  const options = (current: Agent, list: readonly Agent[], extraReason?: string) => {
    const base = (list.includes(current) ? list : [...list, current]).map(agent => ({
      value: agent,
      label: AGENT_NAMES[agent] + (isMissingAgent(agent) ? ` (${t.notInstalled})`
        : extraReason && isExtraAgent(agent) && !list.includes(agent) ? ` (${extraReason})` : ''),
      disabled: isMissingAgent(agent) || !list.includes(agent),
    }));
    if (!extraReason) return base;
    for (const extra of installedExtra) {
      if (!base.some(o => o.value === extra)) base.push({value: extra, label: `${AGENT_NAMES[extra]} (${extraReason})`, disabled: true});
    }
    return base;
  };
  const extraReasonFor = (team: DraftTeam, member: Member): string | undefined =>
    team.container ? t.extraNeedHost : member.coord ? t.extraNoCoord : isAdvisor(member) ? t.extraNoAdvisor : undefined;
  const text = (issue: Issue) => issue.code === 'badFolder' || issue.code === 'overlap' ? t[issue.code](issue.value!)
    : issue.code === 'coordinatorAgent' ? t.coordinatorAgent(issue.value ?? 'Antigravity')
    : issue.code === 'containerAgent' ? t.containerAgent(issue.value ?? '')
    : t[issue.code === 'teamName' ? 'teamNameIssue' : issue.code];
  const errors = (at: string, codes?: Issue['code'][], not = false) => issues.filter(i => i.at === at && (!codes || codes.includes(i.code) !== not))
    .map((i, n) => <span key={n} role="alert" className="err sm">{text(i)}</span>);
  const usedExtra = EXTRA_AGENTS.filter(id => draft.teams.some(team => team.members.some(m => m.agent === id)));

  const edit = (next: Draft) => {setNotice(null); setError(null); setEditor({...editor, draft: next, touched: true, custom: true});};
  const editTeam = (next: DraftTeam) => edit({...draft, teams: draft.teams.map(x => x.key === next.key ? next : x)});

  function applyPreset(preset: Preset) {
    const teams = presetDraft(preset, lang);
    for (const team of teams) if (!team.container) explained.current.add(team.key);
    setNotice(null);
    setError(null);
    // Every team goes, so their cables go too; the dialog names them first.
    setEditor({...editor, draft: {...draft, teams, patch: withoutTeams(draft.patch, draft.teams.map(x => x.key))}, preset, touched: true, custom: false});
  }
  const replaces = editor.custom || !!editor.org?.tenants[0]?.teams.length;
  const drop = (key: string) => edit({...draft, teams: draft.teams.filter(x => x.key !== key), patch: withoutTeams(draft.patch, [key])});
  const removeTeam = (key: string) => {if (teamCables(draft.patch, [key]).length) setAsking({remove: key}); else drop(key);};
  /** The cables that go with these teams, by name. */
  function lost(keys: string[]) {
    const cables = teamCables(draft.patch, keys), name = (id: string) => draft.teams.find(x => x.key === id)?.name;
    return cables.length > 0 && <>
      <span>{patchText.loseBody}</span>
      {cables.map((cable, i) => <span key={i} className="tm-lost">{cableName(draft.patch, cable, lang, name)}</span>)}
      {cables.some(c => c.from.startsWith('classify:')) && <span>{patchText.loseBranch}</span>}
    </>;
  }
  const pick = (preset: Preset) => {if (replaces || preset === 'write') setAsking({preset}); else applyPreset(preset);};
  function toggleContainer(team: DraftTeam, on: boolean) {
    if (on || explained.current.has(team.key)) editTeam({...team, container: on});
    else setAsking({off: team.key});
  }

  async function save() {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const answer = await api.call('PUT /api/projects/:id/org',
        {params: {id: projectId}, request: {org: applyDraft(editor.org, draft), revision: editor.revision}});
      const saved = readDraft(answer.org);
      setEditor({org: answer.org, revision: answer.revision, original: saved, draft: saved, preset: null, touched: false, custom: false});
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

  const limit = editor.org?.tenants[0]?.limits?.teamsRunning;
  const containers = draft.teams.filter(x => x.container).length, together = Math.min(containers, limit === null ? containers : limit ?? 2);
  const asked = asking && ('preset' in asking ? asking : draft.teams.find(x => x.key === ('off' in asking ? asking.off : asking.remove)));
  const offLines = <><span>{t.off1}</span><span>{t.off2}</span><span>{t.off3}</span></>;

  return <>
    {tab === 'flow' ? <div role="tabpanel" aria-labelledby="tm-tab-flow" className="fl-wrap">
      <FlowTab draft={draft} disabled={saving} issues={wiringIssues} onChange={patch => edit({...draft, patch})} onTop={top => edit({...draft, top})}
        openTeam={key => {setShowing(key ?? 'top'); setTab('team');}}
        models={{catalog: models, local: pickableLocal, agents: current => options(current, ['claude', 'antigravity', 'opencode'])}} />
    </div> : <div role="tabpanel" aria-labelledby="tm-tab-team" ref={teamPanel}>
    <div className="tm-presets" role="group" aria-label={t.presets}>
      {PRESETS.map(preset => <button type="button" key={preset} aria-pressed={editor.preset === preset} disabled={saving} onClick={() => pick(preset)}>
        <b>{t[preset]}</b><span className="mute sm">{t[`${preset}Text`]}</span></button>)}
    </div>
    <fieldset className="tm-set" disabled={saving}>
      <Tree label={t.graph} top={<div className="tm-node tm-topnode">
        <div className="tm-top-info"><b>{t.top}</b>
        <input className="tm-name" aria-label={t.nameOf(t.top)} placeholder={t.nameOptional} maxLength={80} value={draft.top.name}
          onChange={event => edit({...draft, top: {...draft.top, name: event.target.value}})} /></div>
        <div className="tm-top-choice"><span className="tm-ai" aria-hidden="true">{aiLetter(draft.top.agent, AGENT_NAMES[draft.top.agent])}</span>
        <Select label={t.topAi} value={draft.top.agent} options={options(draft.top.agent, ['claude', 'antigravity'], t.extraOnlyHostWorker)}
          onChange={value => edit({...draft, top: withAgent(draft.top, value as Agent)})} />
        <ModelChoice label={t.top} choice={draft.top} catalog={models} onChange={top => edit({...draft, top})} />
        </div><div className="tm-limits">{limit !== undefined && <><b>{t.totalLimits}</b><span>{t.concurrentTeams} {limit === null ? t.noLimit : limit}</span></>}</div>
        {isMissingAgent(draft.top.agent) && <span className="note sm">{t.notHere}</span>}
        {errors('top')}
      </div>} teams={draft.teams.map(team => ({key: team.key, node:
        <TeamBox limits={<LimitValues limits={team.id ? limits?.[team.id] : undefined} members={team.members} />} team={team} teams={draft.teams} root={root}
          onChange={editTeam} onContainer={on => toggleContainer(team, on)} errors={errors}
          onRemove={() => removeTeam(team.key)}
          agentCard={member => <AgentCard key={member.key} team={team} member={member} onChange={editTeam} errors={errors}
            options={options(member.agent, canUseExtraAgent(team, member) ? [...AGENTS, ...installedExtra] : AGENTS, extraReasonFor(team, member))}
            models={models} missing={isMissingAgent(member.agent)}
            agentInfo={isExtraAgent(member.agent) ? agentInfoMap.get(member.agent) : undefined}
            localModels={localModelsLoad.data} localModelsError={localModelsLoad.error} reloadLocalModels={() => void localModelsLoad.reload()}
            pickableLocal={pickableLocal} openModels={() => navigate({view: 'models'})} />} />}))} />
    </fieldset>
    <div className="tm-notes mute sm">
      {usedExtra.length > 0 && <span data-no-commands-note="">{t.noCommandsNote(usedExtra.map(a => AGENT_NAMES[a]).join(', '))}</span>}
      {missingBuiltIn.map(agent => <span key={agent} className="note">{t.missing(AGENT_NAMES[agent])}</span>)}
    </div>
    </div>}
    {catalog.error !== undefined && <Failed error={catalog.error} retry={() => void catalog.reload()} />}
    <div className="bar tm-foot">
      {tab === 'team' && <Button kind="sec" disabled={saving} onClick={() => edit(addTeam(draft, lang))}>{lang === 'ko' ? t.plugTeam : t.addTeam}</Button>}
      <span className="mute sm grow">{tab === 'team' && together > 0 && t.memory(together, memoryGB(together))}</span>
      <Button onClick={leave}>{shared.cancel}</Button>
      <Button kind="pri" disabled={saving || toFix > 0} onClick={() => void save()}>{saving ? t.saving : t.save}</Button>
    </div>
    {errors('teams')}
    <div className="sm mute">{toFix ? t.toFix(toFix) : tab === 'flow' ? patchText.nextWork : t.nextWork}</div>
    {tab === 'team' && wiringIssues.length > 0 && <div className="bar"><span role="alert" className="err sm">{patchText.onFlow}</span>
      <Button kind="sec" className="sm" onClick={() => setTab('flow')}>{patchText.openFlow}</Button></div>}
    {tab === 'flow' && issues.length > 0 && <div className="bar"><span role="alert" className="err sm">{patchText.onTeam}</span>
      <Button kind="sec" className="sm" onClick={() => setTab('team')}>{patchText.openTeamTab}</Button></div>}
    {error !== null && <div><Failed error={error} /><div className="mute sm">{t.keep}</div></div>}
    <div role="status">
      {notice === 'saved' && <div className="bar"><span>{t.saved}</span>
        <Button kind="sec" onClick={() => navigate({view: 'project', project: projectId})}>{t.toProject}</Button></div>}
      {notice === 'conflict' && <div className="bar"><span className="note grow">{t.conflict}</span>
        <Button kind="sec" onClick={() => {setEditor({...editor, draft: editor.original, touched: false, custom: false}); setNotice(null);}}>
          {t.useLatest}</Button></div>}
    </div>

    {asking && asked && ('preset' in asking
      ? <Confirm title={replaces ? t.replaceTitle : t.offTitle} action={replaces ? t.replace : t.off} onClose={() => setAsking(null)}
          run={async () => applyPreset(asking.preset)}
          body={<span className="tm-lines">{replaces && <span>{t.replaceBody}</span>}{asking.preset === 'write' && offLines}{lost(draft.teams.map(x => x.key))}</span>} />
      : 'remove' in asking
      ? <Confirm title={patchText.loseTitle} action={shared.remove} onClose={() => setAsking(null)}
          body={<span className="tm-lines">{lost([asking.remove])}</span>} run={async () => drop(asking.remove)} />
      : <Confirm title={t.offTitle} action={t.off} onClose={() => setAsking(null)} body={<span className="tm-lines">{offLines}</span>}
          run={async () => {explained.current.add(asking.off); editTeam({...asked as DraftTeam, container: false});}} />)}
  </>;
}

type Errors = (at: string, codes?: Issue['code'][], not?: boolean) => React.ReactNode;
type Models = ModelSettingsView['catalog'];
const FOLDER_CODES: Issue['code'][] = ['noFolder', 'badFolder', 'overlap'];

function TeamBox({team, teams, root, limits, onChange, onContainer, onRemove, errors, agentCard}: {team: DraftTeam; teams: DraftTeam[]; root: string | undefined; limits: React.ReactNode;
  onChange(next: DraftTeam): void; onContainer(on: boolean): void; onRemove(): void; errors: Errors; agentCard(member: Member): React.ReactNode}) {
  const {lang} = useApp(), t = useWords(words), shared = useWords(common), [open, setOpen] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  function add(path: string) {
    const picked = pickedFolder(root!, path);
    setRefused(picked.ok ? null : picked.reason === 'bad' ? t.badFolder(picked.folder) : picked.reason === 'whole' ? t.wholeFolder : t.outsideFolder);
    if (picked.ok) onChange({...team, folders: addFolder(team.folders, picked.folder)});
  }
  const incompatible = team.container ? team.members.filter(m => isExtraAgent(m.agent)) : [];
  const memberName = (m: Member) => m.name.trim() || roleLabel(m.id ?? 'role:' + m.slug, lang);
  return <div className={'tm-box' + (team.container ? ' on' : '')} role="group" aria-label={team.name || t.teamName} data-team={team.key}>
    <div className="tm-team-info"><div className="tm-head">
      <input className="tm-grow" aria-label={t.teamName} maxLength={80} value={team.name} onChange={event => onChange({...team, name: event.target.value})} />
      <Button className="sm mute" aria-label={t.removeTeam(team.name)} onClick={onRemove}>{shared.remove}</Button>
    </div>
    <Switch label={t.container} checked={team.container} onChange={onContainer} />
    {incompatible.length > 0 && <span role="alert" className="err sm">{t.containerNeedsChange(incompatible.map(memberName).join(', '))}</span>}
    {!team.container && <span className="note sm">{t.hostNote}</span>}
    <div className="tm-head">
      <span className="tm-grow mute sm">{t.folders}: {parseFolders(team.folders).join(', ') || t.none}</span>
      <Button className="sm" aria-expanded={open} aria-label={`${t.folders} ${open ? shared.close : shared.edit}`}
        onClick={() => setOpen(!open)}>{open ? shared.close : shared.edit}</Button>
    </div>
    {open && <>
      <textarea rows={3} aria-label={t.folders} spellCheck={false} value={team.folders}
        onChange={event => {setRefused(null); onChange({...team, folders: event.target.value});}} />
      {root && <FolderButton start={root} picked={add} />}
      {refused && <span role="alert" className="err sm">{refused}</span>}
      <span className="mute sm">{t.foldersHint}</span>
    </>}
    {errors(team.key, FOLDER_CODES)}
    </div><div className="tm-members">{team.members.map(agentCard)}</div><div className="tm-limits">{limits}</div>
    {errors(team.key, FOLDER_CODES, true)}
    {!team.container && team.members.length > 0 && !team.members.some(m => m.coord) && <span className="mute sm">{t.topManages}</span>}
    <Button kind="sec" className="tm-add" onClick={() => onChange(addMember(team, teams))}>{t.addAgent}</Button>
  </div>;
}

function AgentCard({team, member, onChange, errors, options, models, missing, agentInfo, localModels, localModelsError, reloadLocalModels, pickableLocal, openModels}: {
  team: DraftTeam; member: Member; onChange(next: DraftTeam): void; errors: Errors;
  options: {value: string; label: string; disabled?: boolean}[]; models: Models; missing: boolean;
  agentInfo: AgentInfo | undefined; localModels: ModelsView | undefined; localModelsError: unknown; reloadLocalModels(): void;
  pickableLocal: ModelRow[]; openModels(): void;
}) {
  const {lang} = useApp(), t = useWords(words), shared = useWords(common), [detailsOpen, setDetailsOpen] = useState(false);
  const unnamed = roleLabel(member.id ?? 'role:' + member.slug, lang), label = member.name.trim() || unnamed;
  const patch = (next: Partial<Member>) => onChange({...team, members: team.members.map(m => m.key === member.key ? {...m, ...next} : m)});
  const extra = isExtraAgent(member.agent);
  const modelsKind = extra ? (agentInfo?.models ?? (member.agent === 'opencode' ? 'local' : 'own')) : null;
  const agentMeta = extra && agentInfo ? [agentInfo.version ? `v${agentInfo.version}` : null, agentInfo.verdict === 'partial' ? t.verdictPartial : null].filter(Boolean).join(' · ') : '';
  const coordDisabled = (member.agent === 'antigravity' || extra) && !member.coord;
  const coordReason = coordDisabled ? (member.agent === 'antigravity' ? t.textOnly : t.coordinatorAgent(AGENT_NAMES[member.agent])) : undefined;

  function pickAgent(value: Agent) {
    const next = setAgent(team, member.key, value);
    if (value === 'opencode') {
      const initial = defaultLocalModel(pickableLocal);
      if (initial) {
        onChange({...next, members: next.members.map(m => m.key === member.key ? {...m, model: initial} : m)});
        return;
      }
    }
    onChange(next);
  }

  return <div className="tm-node" role="group" aria-label={label}>
    <div className="tm-head">
      <span className="tm-ai" aria-hidden="true">{aiLetter(member.agent, AGENT_NAMES[member.agent])}</span>
      <input className="tm-grow tm-name" aria-label={t.nameOf(unnamed)} placeholder={unnamed} maxLength={80} value={member.name}
        onChange={event => patch({name: event.target.value})} />
      <Button className="sm mute" aria-label={t.removeAgent(label)}
        onClick={() => onChange({...team, members: team.members.filter(m => m.key !== member.key)})}>{shared.remove}</Button>
    </div>
    <Select label={t.ai(label)} value={member.agent} options={options} onChange={value => pickAgent(value as Agent)} />
    {modelsKind === 'local' ? (
      <LocalModelChoice label={label} team={team} member={member} localModels={localModels} error={localModelsError}
        reload={reloadLocalModels} pickable={pickableLocal} onChange={patch} openModels={openModels} />
    ) : modelsKind === 'own' ? (
      <span className="mute sm">{t.copilotOwnSetting}</span>
    ) : (
      <ModelChoice label={label} choice={member} catalog={models} onChange={patch} />
    )}
    {extra && <>
      <Button className="sm mute tm-more" aria-expanded={detailsOpen} onClick={() => setDetailsOpen(open => !open)}>{t.details}</Button>
      {detailsOpen && <div className="tm-details mute sm">
        {agentMeta && <span>{agentMeta}</span>}
        {modelsKind === 'own' && <span>{t.copilotCostUnknown}</span>}
        <span>{modelsKind === 'local' ? t.opencodeLimits : t.copilotLimits}</span>
      </div>}
    </>}
    {missing && <span className="note sm">{t.notHere}</span>}
    <label className="sw" title={coordReason}>
      <input type="checkbox" role="switch" checked={member.coord} disabled={coordDisabled}
        title={coordReason} aria-description={coordReason}
        onChange={event => onChange(setCoordinator(team, member.key, event.target.checked))} />
      {t.coordinator}
    </label>
    {member.agent === 'antigravity' && <span className="mute sm">{t.textOnly}</span>}
    {errors(member.key)}
  </div>;
}

function LocalModelChoice({label, team, member, localModels, error, reload, pickable, onChange, openModels}: {
  label: string; team: DraftTeam; member: Member; localModels: ModelsView | undefined; error: unknown; reload(): void;
  pickable: ModelRow[]; onChange(next: Partial<Member>): void; openModels(): void;
}) {
  const t = useWords(words);
  const fitText = (fit: Fit) => fit === 'good' ? t.fitGood : fit === 'fair' ? t.fitFair
    : fit === 'slow' ? t.fitSlow : fit === 'hard' ? t.fitHard : t.fitUnknown;
  const loaded = localModels !== undefined;
  const effective = member.model || (member.id !== null ? DEFAULT_GOAL_MODELS.opencode : '');
  const matched = effective ? pickable.find(m => m.id.toLowerCase() === effective.toLowerCase()) : undefined;
  const missingSaved = loaded && Boolean(effective) && !matched;
  const currentValue = matched ? matched.id : effective;
  const opts: {value: string; label: string; disabled?: boolean}[] = pickable.map(m => ({value: m.id, label: `${m.id} (${fitText(m.fit)})`}));
  if (missingSaved) opts.unshift({value: effective, label: `${effective} (${t.notDownloadedModel})`, disabled: true});
  else if (!loaded && effective && !opts.some(o => o.value === effective)) opts.push({value: effective, label: effective});
  const chosenRow = localModelRow(localModels, currentValue);
  const warnCoding = Boolean(chosenRow && failedMostCoding(chosenRow) && isCodingTeam(team));

  return <>
    {opts.length > 0 && <Select label={t.modelOf(label)} value={currentValue} options={opts}
      onChange={model => onChange({model, effort: ''})} />}
    {loaded && pickable.length === 0 && <>
      <span className="note sm">{missingSaved ? t.savedMissingHint : t.noLocalModels}</span>
      <Button kind="sec" className="sm tm-more" onClick={openModels}>{t.openModels}</Button>
    </>}
    {loaded && pickable.length > 0 && missingSaved && <>
      <span className="note sm">{t.savedMissingHint}</span>
      <Button kind="sec" className="sm tm-more" onClick={openModels}>{t.openModels}</Button>
    </>}
    {warnCoding && chosenRow?.info?.coding && <span className="note sm" data-coding-warn="">{t.codingWarn(chosenRow.info.coding.passed, chosenRow.info.coding.runs)}</span>}
    {error !== undefined && <Failed error={error} retry={reload} />}
  </>;
}

function LimitValues({limits, members}: {limits: OrgView['limits'][string] | undefined; members: Member[]}) {
  const t = useWords(words);
  const hasExtra = members.some(m => isExtraAgent(m.agent));
  const rows = ([['usdPerTask', t.cost], ['tokensPerTask', t.tokens]] as const).flatMap(([key, label]) => {
    const limit = limits?.[key];
    return !limit || limit.state === 'undecided' ? [] : [<span key={key}>{label} {limit.state === 'released' ? t.noLimit :
      (key === 'usdPerTask' ? '$' : '') + limit.value}</span>];
  });
  if (hasExtra) rows.push(<span key="partial">{t.someLimitsNotApplied}</span>);
  return rows.length ? <><b>{t.taskLimits}</b>{rows}</> : null;
}
