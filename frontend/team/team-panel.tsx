// The settings of a team and of the top coordinator, above the flow map.
import {useState, type ReactNode} from 'react';
import type {AgentInfo, OrgView} from '../../shared/app-api.js';
import type {Agent} from '../../shared/model-settings.mjs';
import type {ModelRow, ModelsView} from '../../shared/models.js';
import type {ModelSettingsView} from '../../shared/workplace.js';
import {useApp, useWords} from '../core/context.js';
import {common} from '../i18n/common.js';
import {failedMostCoding} from '../models/logic.js';
import {coordinatorTargets, lowerOf, setCoordinatorTeam, setUpper, topTeams, type Wiring} from '../patch/logic.js';
import {words as patchWords} from '../patch/words.js';
import {Button, Failed, FolderButton, Select, Switch} from '../ui/index.js';
import {AiChoice, type AgentEntry} from './ai-choice.js';
import {addFolder, addMember, AGENT_NAMES, DEFAULT_GOAL_MODELS, isAdvisor, isCodingTeam, isExtraAgent, localModelRow, parseFolders, pickedFolder, roleLabel,
  setAgent, setCoordinator, upperRefusal, type Draft, type DraftTeam, type Issue, type Member, type TopDraft} from './logic.js';
import {words} from './words.js';

export type Errors = (at: string, codes?: Issue['code'][], not?: boolean) => ReactNode;
/** What every AI button of the screen needs. */
export type Ais = {
  catalog: ModelSettingsView['catalog'];
  local: {view: ModelsView | undefined; rows: ModelRow[]; error: unknown; reload(): void};
  missing(agent: Agent): boolean;
  info(agent: Agent): AgentInfo | undefined;
};
const FOLDER_CODES: Issue['code'][] = ['noFolder', 'badFolder', 'overlap'];

export const memberName = (member: Member, lang: 'ko' | 'en') => member.name.trim() || roleLabel(member.id ?? 'role:' + member.slug, lang);

export function TeamPanel({team, draft, root, limits, ais, agents, errors, saving, onChange, onWiring, onContainer, onRemove, openModels, openProject}: {
  team: DraftTeam; draft: Draft; root: string | undefined; limits: OrgView['limits'][string] | undefined; ais: Ais;
  /** The AIs one member may run. */
  agents(member: Member): AgentEntry[];
  errors: Errors; saving: boolean; onChange(next: DraftTeam): void; onWiring(next: Wiring): void; onContainer(on: boolean): void; onRemove(): void;
  openModels(): void; openProject(): void;
}) {
  const {lang} = useApp(), t = useWords(words), shared = useWords(common), [open, setOpen] = useState(false), [more, setMore] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  function add(path: string) {
    const picked = pickedFolder(root!, path);
    setRefused(picked.ok ? null : picked.reason === 'bad' ? t.badFolder(picked.folder) : picked.reason === 'whole' ? t.wholeFolder : t.outsideFolder);
    if (picked.ok) onChange({...team, folders: addFolder(team.folders, picked.folder)});
  }
  const incompatible = team.container ? team.members.filter(m => isExtraAgent(m.agent)||m.agent==='antigravity'&&!isAdvisor(m)) : [];
  const {teams} = draft;

  return <>
    <h2 tabIndex={-1}>{team.name.trim() || t.teamName}</h2>
    <div className="tb-set">
      <div className="tb-col">
        <input className="tm-name" aria-label={t.teamName} maxLength={80} value={team.name} onChange={event => onChange({...team, name: event.target.value})} />
        {errors(team.key, ['teamName'])}
        <Switch label={t.container} checked={team.container} onChange={onContainer} />
        {incompatible.length > 0 && <span role="alert" className="err sm">{t.containerNeedsChange(incompatible.map(m => memberName(m, lang)).join(', '))}</span>}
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
        <UpperTeam team={team} draft={draft} onWiring={onWiring} />
        <div className="bar">
          <Button kind="sec" className="sm" aria-expanded={more} onClick={() => setMore(!more)}>{t.more}</Button>
          <Button className="sm mute" aria-label={t.removeTeam(team.name)} onClick={onRemove}>{t.deleteTeam}</Button>
        </div>
        {more && <div className="tm-limits">
          <LimitValues limits={limits} members={team.members} />
          <Button className="sm tm-more" onClick={openProject}>{t.setOnProject}</Button>
        </div>}
      </div>
      <div className="tb-agents">
        {team.members.map(member => <AgentRow key={member.key} team={team} member={member} ais={ais} agents={agents(member)} errors={errors}
          saving={saving} onChange={onChange} openModels={openModels} />)}
        {errors(team.key, [...FOLDER_CODES, 'teamName'], true)}
        {!team.container && team.members.length > 0 && !team.members.some(m => m.coord) && <span className="mute sm">{t.topManages}</span>}
        <Button kind="sec" className="tm-add" onClick={() => onChange(addMember(team, teams))}>{t.addAgent}</Button>
      </div>
    </div>
  </>;
}

/** Which team this one stands below, and the teams below it. */
function UpperTeam({team, draft, onWiring}: {team: DraftTeam; draft: Draft; onWiring(next: Wiring): void}) {
  const t = useWords(words), p = useWords(patchWords);
  const {teams, patch} = draft, lower = lowerOf(patch), upper = lower.get(team.key);
  const name = (key: string) => teams.find(x => x.key === key)?.name.trim() || p.team;
  const below = teams.filter(x => lower.get(x.key) === team.key).map(x => name(x.key));
  if (teams.length < 2 && upper === undefined) return null;
  const options = [{value: '', label: t.noUpper, disabled: false}, ...teams.filter(x => x.key !== team.key).map(x => {
    const refused = x.key === upper ? null : upperRefusal(draft, x.key, team.key);
    return {value: x.key, disabled: refused !== null,
      label: refused === 'lead' ? t.upperNoLead(name(x.key)) : refused === 'depth' && lower.has(x.key) ? t.upperIsLower(name(x.key)) : name(x.key)};
  })];
  return <>
    <div className="tb-upper"><span className="mute sm">{t.upperTeam}</span>
      <Select label={t.upperTeam} value={upper ?? ''} options={options} disabled={below.length > 0}
        onChange={to => onWiring(setUpper(patch, teams.map(x => x.key), team.key, to || null))} /></div>
    {upper !== undefined && <span className="mute sm">{t.fromUpper(name(upper))}</span>}
    {below.length > 0 && <><span className="mute sm">{t.lowerTeams(below.join(', '))}</span><span className="mute sm">{t.hasLower}</span></>}
  </>;
}

function AgentRow({team, member, ais, agents, errors, saving, onChange, openModels}: {
  team: DraftTeam; member: Member; ais: Ais; agents: AgentEntry[]; errors: Errors; saving: boolean; onChange(next: DraftTeam): void; openModels(): void;
}) {
  const {lang} = useApp(), t = useWords(words), shared = useWords(common), [details, setDetails] = useState(false);
  const unnamed = roleLabel(member.id ?? 'role:' + member.slug, lang), label = memberName(member, lang);
  const patch = (next: Partial<Member>) => onChange({...team, members: team.members.map(m => m.key === member.key ? {...m, ...next} : m)});
  const extra = isExtraAgent(member.agent), info = extra ? ais.info(member.agent) : undefined;
  const local = extra && (info?.models ?? (member.agent === 'opencode' ? 'local' : 'own')) === 'local';
  const meta = info ? [info.version ? `v${info.version}` : null, info.verdict === 'partial' ? t.verdictPartial : null].filter(Boolean).join(' · ') : '';
  const coordDisabled = (member.agent === 'antigravity'&&team.container || extra) && !member.coord;
  const coordReason = coordDisabled ? (member.agent === 'antigravity' ? t.agyNeedHost : t.coordinatorAgent(AGENT_NAMES[member.agent])) : undefined;

  return <div className="tb-agent" role="group" aria-label={label}>
    <div className="tb-agent-row">
      <input className="tm-name" aria-label={t.nameOf(unnamed)} placeholder={unnamed} maxLength={80} value={member.name}
        onChange={event => patch({name: event.target.value})} />
      <AiChoice label={t.ai(label)} name={label} choice={member} agents={agents} catalog={ais.catalog} disabled={saving}
        local={{rows: ais.local.rows, loaded: ais.local.view !== undefined}} saved={member.id !== null}
        onApply={next => {
          // Through setAgent, so that an AI that cannot coordinate stops coordinating.
          const changed = setAgent(team, member.key, next.agent);
          onChange({...changed, members: changed.members.map(m => m.key === member.key ? {...m, model: next.model, effort: next.effort as Member['effort']} : m)});
        }} />
      <label className="sw" title={coordReason}>
        <input type="checkbox" role="switch" checked={member.coord} disabled={coordDisabled} title={coordReason} aria-description={coordReason}
          onChange={event => onChange(setCoordinator(team, member.key, event.target.checked))} />
        {t.coordinator}
      </label>
      <Button className="sm mute" aria-label={t.removeAgent(label)}
        onClick={event => {
          // The button goes with its row; the keyboard goes on at "+ agent".
          event.currentTarget.closest('.tb-agents')?.querySelector<HTMLElement>('.tm-add')?.focus();
          onChange({...team, members: team.members.filter(m => m.key !== member.key)});
        }}>{shared.remove}</Button>
    </div>
    {local && <LocalNotes team={team} member={member} ais={ais} openModels={openModels} />}
    {(extra||member.agent==='antigravity'&&!member.coord) && <>
      <Button className="sm mute tm-more" aria-expanded={details} onClick={() => setDetails(!details)}>{t.details}</Button>
      {details && <div className="tm-details mute sm">
        {member.agent==='antigravity'&&<Switch label={t.textRole} checked={isAdvisor(member)} onChange={on=>patch({advisor:on?'antigravity':null})} />}
        {meta && <span>{meta}</span>}
        {extra&&!local && <span>{t.copilotCostUnknown}</span>}
        {extra&&<span>{local ? t.opencodeLimits : t.copilotLimits}</span>}
      </div>}
    </>}
    {ais.missing(member.agent) && <span className="note sm">{t.notHere}</span>}
    {member.agent === 'antigravity'&&isAdvisor(member) && <span className="mute sm">{team.container ? t.agyContainerAdvisor : t.textOnly}</span>}
    {errors(member.key)}
  </div>;
}

/** What is to be said about a role that runs a model of this PC. */
function LocalNotes({team, member, ais, openModels}: {team: DraftTeam; member: Member; ais: Ais; openModels(): void}) {
  const t = useWords(words), loaded = ais.local.view !== undefined, rows = ais.local.rows;
  const model = member.model || (member.id !== null ? DEFAULT_GOAL_MODELS.opencode : '');
  const missing = loaded && !!model && !rows.some(m => m.id.toLowerCase() === model.toLowerCase());
  const row = localModelRow(ais.local.view, model), coding = row && failedMostCoding(row) && isCodingTeam(team) ? row.info?.coding : undefined;
  return <>
    {loaded && rows.length === 0 && <span className="note sm">{missing ? t.savedMissingHint : t.noLocalModels}</span>}
    {loaded && rows.length > 0 && missing && <span className="note sm">{t.savedMissingHint}</span>}
    {loaded && (rows.length === 0 || missing) && <Button kind="sec" className="sm tm-more" onClick={openModels}>{t.openModels}</Button>}
    {coding && <span className="note sm" data-coding-warn="">{t.codingWarn(coding.passed, coding.runs)}</span>}
    {ais.local.error !== undefined && <Failed error={ais.local.error} retry={ais.local.reload} />}
  </>;
}

function LimitValues({limits, members}: {limits: OrgView['limits'][string] | undefined; members: Member[]}) {
  const t = useWords(words);
  const rows = ([['usdPerTask', t.cost], ['tokensPerTask', t.tokens]] as const).flatMap(([key, label]) => {
    const limit = limits?.[key];
    return !limit || limit.state === 'undecided' ? [] : [<span key={key}>{label} {limit.state === 'released' ? t.noLimit :
      (key === 'usdPerTask' ? '$' : '') + limit.value}</span>];
  });
  if (members.some(m => isExtraAgent(m.agent))) rows.push(<span key="partial">{t.someLimitsNotApplied}</span>);
  return rows.length ? <><b>{t.taskLimits}</b>{rows}</> : <span>{t.noTaskLimits}</span>;
}

export function TopPanel({top, teams, wiring, agents, ais, errors, saving, teamsRunning, onTop, onWiring, openProject}: {
  top: TopDraft; teams: DraftTeam[]; wiring: Wiring; agents: AgentEntry[]; ais: Ais; errors: Errors; saving: boolean;
  /** null: no limit; undefined: not decided. */
  teamsRunning: number | null | undefined;
  onTop(next: TopDraft): void; onWiring(next: Wiring): void; openProject(): void;
}) {
  const t = useWords(words), p = useWords(patchWords);
  const keys = teams.map(x => x.key), chosen = coordinatorTargets(wiring, keys), reachable = topTeams(wiring, keys);
  return <>
    <h2 tabIndex={-1}>{p.coordinator}</h2>
    <p className="mute sm">{t.coordinatorText}</p>
    <div className="tb-row"><b>{p.ai}</b>
      <AiChoice label={t.topAi} name={t.top} choice={top} agents={agents} catalog={ais.catalog} disabled={saving}
        local={{rows: ais.local.rows, loaded: ais.local.view !== undefined}}
        onApply={next => onTop({...top, agent: next.agent, model: next.model, effort: next.effort as TopDraft['effort']})} />
    </div>
    <div className="tb-row"><b>{p.name}</b>
      <input className="tm-name" aria-label={t.nameOf(t.top)} placeholder={t.nameOptional} maxLength={80} value={top.name}
        onChange={event => onTop({...top, name: event.target.value})} />
    </div>
    <div className="tb-row"><b>{t.concurrentTeams}</b><span>{teamsRunning === undefined ? t.undecided : teamsRunning === null ? t.noLimit : teamsRunning}</span></div>
    <div className="tb-row"><b>{t.totalLimits}</b><Button kind="sec" className="sm" onClick={openProject}>{t.setOnProject}</Button></div>
    {teams.length > 0 && <div className="tb-row"><b id="tb-split">{p.splitTeams}</b>
      <span className="tb-checks" role="group" aria-labelledby="tb-split">
        {teams.filter(team => reachable.includes(team.key)).map(team => {
          const on = chosen.includes(team.key), last = on && chosen.length === 1;
          return <label key={team.key} className="tb-check" title={last ? p.lastTeam : undefined}>
            <input type="checkbox" checked={on} disabled={last}
              onChange={event => onWiring(setCoordinatorTeam(wiring, keys, team.key, event.target.checked))} />{team.name.trim() || p.team}</label>;
        })}
      </span>
    </div>}
    {ais.missing(top.agent) && <span className="note sm">{t.notHere}</span>}
    {errors('top')}
  </>;
}
