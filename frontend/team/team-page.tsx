// Team builder: presets, then the graph edited in place. Nothing is saved until the rules hold.
import {useEffect, useRef, useState} from 'react';
import type {AgentInfo, AppOrg, OrgView} from '../../shared/app-api.js';
import type {Agent, Effort} from '../../shared/model-settings.mjs';
import type {Fit, ModelRow, ModelsView} from '../../shared/models.js';
import type {ModelSettingsView, ProviderId} from '../../shared/workplace.js';
import {blockedBy, modelLabel} from '../chat/logic.js';
import {aiLetter} from '../core/ai.js';
import {ApiFailure} from '../core/client.js';
import {useApp, useLoad, useResource, useWords} from '../core/context.js';
import type {Lang} from '../i18n/dict.js';
import {common} from '../i18n/common.js';
import {failedMostCoding} from '../models/logic.js';
import {Button, Confirm, Failed, FolderButton, Select, Switch} from '../ui/index.js';
import {addFolder, addMember, addTeam, AGENT_NAMES, applyDraft, canUseExtraAgent, check, DEFAULT_GOAL_MODELS, defaultLocalModel, effortsFor, EXTRA_AGENTS,
  isAdvisor, isCodingTeam, isExtraAgent, localModelRow, memoryGB, parseFolders, pickableLocalModels, pickedFolder, presetDraft, PRESETS, readDraft, rebase,
  roleLabel, setAgent, setCoordinator, setModel, withAgent, type Choice, type Draft, type DraftTeam, type Issue, type Member, type Preset} from './logic.js';
import {Tree} from './tree.js';
import {useTeamView, ViewSwitch} from './view-switch.js';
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

export function TeamPage({projectId}: {projectId: string}) {
  const {api, lang, navigate} = useApp(), t = useWords(words), shared = useWords(common);
  const view = useResource('org:' + projectId, () => api.call('GET /api/projects/:id/org', {params: {id: projectId}}),
    event => event.type === 'org' && event.project === projectId);
  const projects = useResource('projects', async () => (await api.call('GET /api/projects')).projects, event => event.type === 'project');
  const project = projects.data?.find(p => p.id === projectId), name = project?.name ?? '';
  const [layout, setLayout] = useTeamView();
  const [editor, setEditor] = useState<Editor | null>(() => kept.get(projectId) ?? null);
  useEffect(() => {
    const data = view.data;
    // A change made elsewhere never replaces what the user edited; saving handles that.
    if (data) setEditor(old => !old || !old.touched && old.revision !== data.revision ? start(data, lang) : old);
  }, [view.data]);
  useEffect(() => {if (editor?.touched) kept.set(projectId, editor); else kept.delete(projectId);}, [editor, projectId]);
  const leave = () => {kept.delete(projectId); setEditor(null); navigate({view: 'project', project: projectId});};

  return <section data-screen="team" data-project={projectId} data-layout={layout}>
    <div className="tm-crumb"><Button onClick={leave} title={name}>{name || shared.projects}</Button>/<span>{t.title}</span></div>
    <div className="tm-page-head"><h1>{t.title}</h1><ViewSwitch view={layout} setView={setLayout} /></div><div className="mute">{t.intro}</div>
    {view.error !== undefined && <Failed error={view.error} retry={() => void view.reload()} />}
    {editor ? <Builder limits={view.data?.limits} projectId={projectId} root={project?.rootCwd} editor={editor} setEditor={setEditor} leave={leave} />
      : view.loading && <div className="mute sm" role="status">{shared.loading}</div>}
  </section>;
}

function Builder({projectId, root, editor, setEditor, leave, limits}:
  {limits: OrgView['limits'] | undefined; projectId: string; root: string | undefined; editor: Editor; setEditor(next: Editor): void; leave(): void}) {
  const {api, lang, snapshot, auth, navigate} = useApp(), t = useWords(words), shared = useWords(common);
  const {draft} = editor, issues = check(draft);
  const [asking, setAsking] = useState<{preset: Preset} | {off: string} | null>(null);
  const [saving, setSaving] = useState(false), [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<'saved' | 'conflict' | null>(null);
  // Teams whose difference was already explained on this visit.
  const explained = useRef(new Set<string>());
  const catalog = useLoad('models', () => api.call('GET /api/workplace/model-settings'));
  const agentsLoad = useLoad('agents', () => api.call('GET /api/agents'));
  const localModelsLoad = useLoad('local-models', () => api.call('GET /api/models'));
  const models = catalog.data?.catalog ?? [];
  const agentInfoMap = new Map((agentsLoad.data?.agents ?? []).map(a => [a.id, a]));
  const installedExtra = EXTRA_AGENTS.filter(id => agentInfoMap.get(id)?.installed === true);
  const extraNames = installedExtra.map(id => AGENT_NAMES[id]).join(', ');
  const pickableLocal = pickableLocalModels(localModelsLoad.data);
  const missingBuiltIn = AGENTS.filter(agent => {
    const provider = snapshot?.providers.find(p => p.id === PROVIDERS[agent]);
    return provider && blockedBy(provider, auth.status[provider.id]) === 'missing';
  });
  const isMissingAgent = (agent: Agent) =>
    isExtraAgent(agent) ? agentsLoad.data !== undefined && agentInfoMap.get(agent)?.installed !== true : missingBuiltIn.includes(agent);
  const options = (current: Agent, list: readonly Agent[]) => (list.includes(current) ? list : [...list, current]).map(agent => ({value: agent,
    label: AGENT_NAMES[agent] + (isMissingAgent(agent) ? ` (${t.notInstalled})` : ''), disabled: isMissingAgent(agent) || !list.includes(agent)}));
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
    setEditor({...editor, draft: {...draft, teams}, preset, touched: true, custom: false});
  }
  const replaces = editor.custom || !!editor.org?.tenants[0]?.teams.length;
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
  const asked = asking && ('preset' in asking ? asking : draft.teams.find(x => x.key === asking.off));
  const offLines = <><span>{t.off1}</span><span>{t.off2}</span><span>{t.off3}</span></>;

  return <>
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
        <Select label={t.topAi} value={draft.top.agent} options={options(draft.top.agent, ['claude', 'antigravity'])}
          onChange={value => edit({...draft, top: withAgent(draft.top, value as Agent)})} />
        <ModelChoice label={t.top} choice={draft.top} catalog={models} onChange={top => edit({...draft, top})} />
        </div><div className="tm-limits">{limit !== undefined && <><b>{t.totalLimits}</b><span>{t.concurrentTeams} {limit === null ? t.noLimit : limit}</span></>}</div>
        {isMissingAgent(draft.top.agent) && <span className="note sm">{t.notHere}</span>}
        {installedExtra.length > 0 && <span className="mute sm">{t.extraTopOnly(extraNames)}</span>}
        {errors('top')}
      </div>} teams={draft.teams.map(team => ({key: team.key, node:
        <TeamBox limits={<LimitValues limits={team.id ? limits?.[team.id] : undefined} members={team.members} />} team={team} teams={draft.teams} root={root}
          extraNames={extraNames} onChange={editTeam} onContainer={on => toggleContainer(team, on)} errors={errors}
          onRemove={() => edit({...draft, teams: draft.teams.filter(x => x.key !== team.key)})}
          agentCard={member => <AgentCard key={member.key} team={team} member={member} onChange={editTeam} errors={errors}
            options={options(member.agent, canUseExtraAgent(team, member) ? [...AGENTS, ...installedExtra] : AGENTS)}
            models={models} missing={isMissingAgent(member.agent)} extraNames={extraNames}
            agentInfo={isExtraAgent(member.agent) ? agentInfoMap.get(member.agent) : undefined}
            localModels={localModelsLoad.data} localModelsError={localModelsLoad.error} reloadLocalModels={() => void localModelsLoad.reload()}
            pickableLocal={pickableLocal} openModels={() => navigate({view: 'models'})} />} />}))} />
    </fieldset>
    <div className="tm-notes mute sm">
      {usedExtra.length > 0 && <span className="note" data-no-commands-note="">{t.noCommandsNote(usedExtra.map(a => AGENT_NAMES[a]).join(', '))}</span>}
      {missingBuiltIn.map(agent => <span key={agent} className="note">{t.missing(AGENT_NAMES[agent])}</span>)}
    </div>
    {catalog.error !== undefined && <Failed error={catalog.error} retry={() => void catalog.reload()} />}
    <div className="bar tm-foot">
      <Button kind="sec" disabled={saving} onClick={() => edit(addTeam(draft, lang))}>{lang === 'ko' ? t.plugTeam : t.addTeam}</Button>
      <span className="mute sm grow">{together > 0 && t.memory(together, memoryGB(together))}</span>
      <Button onClick={leave}>{shared.cancel}</Button>
      <Button kind="pri" disabled={saving || issues.length > 0} onClick={() => void save()}>{saving ? t.saving : t.save}</Button>
    </div>
    {errors('teams')}
    <div className="sm mute">{issues.length ? t.toFix(issues.length) : t.nextWork}</div>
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
          body={<span className="tm-lines">{replaces && <span>{t.replaceBody}</span>}{asking.preset === 'write' && offLines}</span>} />
      : <Confirm title={t.offTitle} action={t.off} onClose={() => setAsking(null)} body={<span className="tm-lines">{offLines}</span>}
          run={async () => {explained.current.add(asking.off); editTeam({...asked as DraftTeam, container: false});}} />)}
  </>;
}

type Errors = (at: string, codes?: Issue['code'][], not?: boolean) => React.ReactNode;
type Models = ModelSettingsView['catalog'];
const FOLDER_CODES: Issue['code'][] = ['noFolder', 'badFolder', 'overlap'];

function TeamBox({team, teams, root, limits, extraNames, onChange, onContainer, onRemove, errors, agentCard}: {team: DraftTeam; teams: DraftTeam[]; root: string | undefined; limits: React.ReactNode;
  extraNames: string; onChange(next: DraftTeam): void; onContainer(on: boolean): void; onRemove(): void; errors: Errors; agentCard(member: Member): React.ReactNode}) {
  const {lang} = useApp(), t = useWords(words), shared = useWords(common), [open, setOpen] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  function add(path: string) {
    const picked = pickedFolder(root!, path);
    setRefused(picked.ok ? null : picked.reason === 'bad' ? t.badFolder(picked.folder) : picked.reason === 'whole' ? t.wholeFolder : t.outsideFolder);
    if (picked.ok) onChange({...team, folders: addFolder(team.folders, picked.folder)});
  }
  const incompatible = team.container ? team.members.filter(m => isExtraAgent(m.agent)) : [];
  const memberName = (m: Member) => m.name.trim() || roleLabel(m.id ?? 'role:' + m.slug, lang);
  return <div className={'tm-box' + (team.container ? ' on' : '')} role="group" aria-label={team.name || t.teamName}>
    <div className="tm-team-info"><div className="tm-head">
      <input className="tm-grow" aria-label={t.teamName} maxLength={80} value={team.name} onChange={event => onChange({...team, name: event.target.value})} />
      <Button className="sm mute" aria-label={t.removeTeam(team.name)} onClick={onRemove}>{shared.remove}</Button>
    </div>
    <Switch label={t.container} checked={team.container} onChange={onContainer} />
    {incompatible.length > 0 && <span role="alert" className="err sm">{t.containerNeedsChange(incompatible.map(memberName).join(', '))}</span>}
    {team.container && incompatible.length === 0 && extraNames && <span className="mute sm">{t.extraContainerOnly(extraNames)}</span>}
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

function AgentCard({team, member, onChange, errors, options, models, missing, extraNames, agentInfo, localModels, localModelsError, reloadLocalModels, pickableLocal, openModels}: {
  team: DraftTeam; member: Member; onChange(next: DraftTeam): void; errors: Errors;
  options: {value: string; label: string; disabled?: boolean}[]; models: Models; missing: boolean; extraNames: string;
  agentInfo: AgentInfo | undefined; localModels: ModelsView | undefined; localModelsError: unknown; reloadLocalModels(): void;
  pickableLocal: ModelRow[]; openModels(): void;
}) {
  const {lang} = useApp(), t = useWords(words), shared = useWords(common);
  const unnamed = roleLabel(member.id ?? 'role:' + member.slug, lang), label = member.name.trim() || unnamed;
  const patch = (next: Partial<Member>) => onChange({...team, members: team.members.map(m => m.key === member.key ? {...m, ...next} : m)});
  const extra = isExtraAgent(member.agent);
  const modelsKind = extra ? (agentInfo?.models ?? (member.agent === 'opencode' ? 'local' : 'own')) : null;
  const agentMeta = extra && agentInfo ? [agentInfo.version ? `v${agentInfo.version}` : null, agentInfo.verdict === 'partial' ? t.verdictPartial : null].filter(Boolean).join(' · ') : '';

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
    {agentMeta && <span className="mute sm">{agentMeta}</span>}
    {modelsKind === 'local' ? (
      <LocalModelChoice label={label} team={team} member={member} localModels={localModels} error={localModelsError}
        reload={reloadLocalModels} pickable={pickableLocal} onChange={patch} openModels={openModels} />
    ) : modelsKind === 'own' ? (
      <span className="mute sm">{t.copilotModelNote}</span>
    ) : (
      <ModelChoice label={label} choice={member} catalog={models} onChange={patch} />
    )}
    {modelsKind === 'local' && <span className="mute sm">{t.opencodeLimits}</span>}
    {modelsKind === 'own' && <span className="mute sm">{t.copilotLimits}</span>}
    {missing && <span className="note sm">{t.notHere}</span>}
    <Switch label={t.coordinator} checked={member.coord} disabled={(member.agent === 'antigravity' || extra) && !member.coord}
      onChange={on => onChange(setCoordinator(team, member.key, on))} />
    {member.agent === 'antigravity' && <span className="mute sm">{t.textOnly}</span>}
    {extra && <span className="mute sm">{t.extraWorkerOnly(AGENT_NAMES[member.agent])}</span>}
    {!team.container && extraNames && member.coord && <span className="mute sm">{t.extraCoordOnly(extraNames)}</span>}
    {!team.container && extraNames && isAdvisor(member) && <span className="mute sm">{t.extraAdvisorOnly(extraNames)}</span>}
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

/** The model of one role. Effort sits behind a step of its own, and only where the model takes one. */
function ModelChoice<T extends Choice>({label, choice, catalog, onChange}: {label: string; choice: T; catalog: Models; onChange(next: T): void}) {
  const t = useWords(words), [open, setOpen] = useState(false);
  const entries = catalog.filter(c => c.provider === choice.agent && c.modelId !== 'cli');
  const nameOf = (id: string) => {
    const entry = entries.find(c => c.modelId === id);
    return entry ? modelLabel(entry, '') : id;
  };
  const list = [{value: '', label: t.defaultModel(nameOf(DEFAULT_GOAL_MODELS[choice.agent]))},
    ...entries.map(c => ({value: c.modelId, label: nameOf(c.modelId)}))];
  // What is stored is always shown, also when the catalogue lacks it or did not load.
  if (choice.model && !list.some(o => o.value === choice.model)) list.push({value: choice.model, label: choice.model});
  const known = effortsFor(catalog, choice.agent, choice.model);
  const efforts = choice.effort && !known.includes(choice.effort) ? [...known, choice.effort] : known;
  return <>
    <Select label={t.modelOf(label)} value={choice.model} options={list} onChange={model => onChange(setModel(choice, model, catalog))} />
    {efforts.length > 0 && <>
      <Button className="sm mute tm-more" aria-expanded={open} onClick={() => setOpen(!open)}>
        {t.details}{!open && choice.effort && ` · effort ${choice.effort}`}</Button>
      {open && <Select label={`${label} effort`} value={choice.effort}
        options={[{value: '', label: t.defaultEffort}, ...efforts.map(value => ({value, label: 'effort ' + value}))]}
        onChange={value => onChange({...choice, effort: value as Effort | ''})} />}
    </>}
  </>;
}

function LimitValues({limits, members}: {limits: OrgView['limits'][string] | undefined; members: Member[]}) {
  const t = useWords(words);
  const hasOpenCode = members.some(m => m.agent === 'opencode');
  const hasCopilot = members.some(m => m.agent === 'copilot');
  const hasExtra = hasOpenCode || hasCopilot;
  const hasMetered = members.some(m => m.agent === 'claude' || m.agent === 'codex');
  const rows: React.ReactNode[] = [];
  const cost = limits?.usdPerTask;
  if (hasExtra && !hasMetered) {
    rows.push(<span key="usdPerTask">{t.cost} {hasOpenCode && !hasCopilot ? t.localZeroCost : t.notApplied}</span>);
  } else if (cost && cost.state !== 'undecided') {
    rows.push(<span key="usdPerTask">{t.cost} {cost.state === 'released' ? t.noLimit : '$' + cost.value}</span>);
  }
  const tokens = limits?.tokensPerTask;
  if (tokens && tokens.state !== 'undecided') {
    rows.push(<span key="tokensPerTask">{t.tokens} {tokens.state === 'released' ? t.noLimit : tokens.value}</span>);
  }
  if (hasExtra && hasMetered) {
    if (hasOpenCode) rows.push(<span key="oc">OpenCode: {t.localZeroCost}</span>);
    if (hasCopilot) rows.push(<span key="cp">Copilot: {t.cost} {t.notApplied}</span>);
  }
  if (hasExtra && tokens && tokens.state === 'set') {
    rows.push(<span key="tok-note">{t.tokens}: {t.tokenWhenReported}</span>);
  }
  return rows.length ? <><b>{t.taskLimits}</b>{rows}</> : null;
}
