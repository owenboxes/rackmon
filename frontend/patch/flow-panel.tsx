// What the chosen box of the flow sets: where work goes, how it is sorted, who the coordinator splits it between.
// A team is only summed up here; it is set up in the Team tab.
import type {ModelSettingsView} from '../../shared/workplace.js';
import {modelLabel} from '../chat/logic.js';
import {useApp, useWords} from '../core/context.js';
import {AGENT_NAMES, parseFolders, roleLabel, type Draft, type DraftTeam} from '../team/logic.js';
import {ModelChoice} from '../team/model-choice.js';
import {words as teamWords} from '../team/words.js';
import {Button, Select, type Option} from '../ui/index.js';
import {BranchFields, ClassifySettings, type Models} from './classify-settings.js';
import {readWay} from './flow-layout.js';
import {coordinatorTargets, drawn, removeBranch, removeModule, setCoordinatorTeam, setDestination, type Out, type Wiring} from './logic.js';
import {nodeName, words} from './words.js';

/** node: the box that was pressed. via: the way whose row a directly reached team stands on. */
export type Selection = {node: string; via?: string | undefined};

/** Where a way (or the goal) sends its work now. */
export function destinationOf(wiring: Wiring, teams: string[], from: Out): string | undefined {
  return drawn(wiring, teams).find(c => c.from === from.node && (c.out ?? '') === (from.out ?? ''))?.to;
}
export const outOf = (way: string): Out => {
  const {module, branch} = readWay(way)!;
  return {node: module, out: branch};
};

export function FlowPanel({draft, selection, models, onChange, onTop, onGone, openTeam, onClose}: {
  draft: Draft; selection: Selection; models: Models & {catalog: ModelSettingsView['catalog']};
  onChange(patch: Wiring): void; onTop(top: Draft['top']): void;
  /** What was chosen no longer exists. */
  onGone(): void;
  /** No key: the coordinator at the top of the Team tab. */
  openTeam(key?: string): void;
  /** Given where the settings cover the map and need closing. */
  onClose: (() => void) | undefined;
}) {
  const t = useWords(words), tt = useWords(teamWords), {lang} = useApp();
  const wiring = draft.patch, keys = draft.teams.map(team => team.key);
  const teamOf = (key: string | undefined) => draft.teams.find(team => team.key === key);
  const name = (node: string) => nodeName(wiring, node, lang, id => teamOf(id)?.name);
  const branchName = (way: string) => {
    const {module, branch} = readWay(way)!, found = wiring.modules.find(m => m.id === module);
    if (branch === 'unknown') return t.unknown;
    return (found?.kind === 'classify' && found.branches.find(b => b.id === branch)?.name.trim()) || branch;
  };

  function destination(from: Out, label: string) {
    const now = destinationOf(wiring, keys, from);
    // A team needs an owned folder to take work directly.
    const options: Option[] = [{value: 'coordinator', label: t.toCoordinator},
      ...draft.teams.map(team => {
        const owns = parseFolders(team.folders).length > 0, title = name(team.key);
        return {value: team.key, label: owns ? t.toTeam(title) : t.noFolder(title), disabled: !owns && now !== team.key};
      }),
      // Sorting again is shown where it is saved; the goal can also be given back to any sorting module.
      ...wiring.modules.filter(m => m.kind === 'classify' && (from.node === 'goal' || m.id === now))
        .map(m => ({value: m.id, label: from.node === 'goal' ? name(m.id) : t.toClassify(name(m.id))}))];
    const missing = now === undefined || !options.some(o => o.value === now);
    if (missing) options.unshift({value: '', label: t.pickFirst, disabled: true});
    return <label>{label}<Select label={label} value={missing ? '' : now!} options={options}
      onChange={to => onChange(setDestination(wiring, from, to))} /></label>;
  }

  function summary(team: DraftTeam) {
    const agent = (m: DraftTeam['members'][number]) => {
      const entry = models.catalog.find(c => c.provider === m.agent && c.modelId === m.model);
      return [AGENT_NAMES[m.agent], m.model ? entry ? modelLabel(entry, '') : m.model : '', m.effort ? `${tt.effort} ${m.effort}` : ''].filter(Boolean).join(' · ');
    };
    return <>
      <dl>
        <dt>{t.folders}</dt><dd>{parseFolders(team.folders).join(', ') || t.none}</dd>
        <dt>{t.agents}</dt><dd>{team.members.map(m => <span key={m.key}>{m.name.trim() || roleLabel(m.id ?? 'role:' + m.slug, lang)}
          <span className="mute sm"> {agent(m)}</span></span>)}{!team.members.length && t.none}</dd>
        <dt>{t.runs}</dt><dd>{team.container ? t.inContainer : t.onHost}</dd>
      </dl>
      <Button kind="sec" onClick={() => openTeam(team.key)}>{t.openTeam}</Button>
    </>;
  }
  const head = (title: string) => <div className="fl-head"><h3 tabIndex={-1}>{title}</h3>
    {onClose && <Button kind="sec" onClick={onClose}>{t.closePanel}</Button>}</div>;

  if (selection.via) {
    const from = outOf(selection.via), team = teamOf(destinationOf(wiring, keys, from));
    return <>
      {head(team ? name(team.key) : branchName(selection.via))}
      {destination(from, t.destination)}
      {team && summary(team)}
    </>;
  }
  const way = readWay(selection.node);
  if (way) {
    const module = wiring.modules.find(m => m.id === way.module);
    if (module?.kind !== 'classify') return null;
    return <>
      {head(branchName(selection.node))}
      {way.branch === 'unknown' ? <span className="mute sm">{t.unknownText}</span>
        : <BranchFields key={selection.node} wiring={wiring} module={module} branch={way.branch} onChange={onChange} />}
      {destination(outOf(selection.node), t.destination)}
      {way.branch !== 'unknown' && module.branches.length > 1 && <Button className="sm mute fl-remove"
        onClick={() => {onGone(); onChange(removeBranch(wiring, module.id, way.branch));}}>{t.dropBranch}</Button>}
    </>;
  }
  const module = wiring.modules.find(m => m.id === selection.node);
  if (module?.kind === 'classify') return <>
    {head(name(module.id))}
    <ClassifySettings key={module.id} wiring={wiring} module={module} models={models} onChange={onChange}
      onRemove={() => {onGone(); onChange(removeModule(wiring, module.id));}} />
  </>;
  if (selection.node === 'goal') return <>
    {head(t.goal)}
    <span className="mute sm">{t.goalText}</span>
    {destination({node: 'goal'}, t.firstDestination)}
  </>;
  if (selection.node === 'coordinator') {
    const chosen = coordinatorTargets(wiring, keys);
    return <>
      {head(t.coordinator)}
      <div className="fl-model"><span className="mute sm">{t.ai}: {AGENT_NAMES[draft.top.agent]}</span>
        <ModelChoice label={tt.top} choice={draft.top} catalog={models.catalog} onChange={onTop} /></div>
      <fieldset>
        <legend>{t.splitTeams}</legend>
        {draft.teams.map(team => {
          const on = chosen.includes(team.key), last = on && chosen.length === 1;
          return <label key={team.key} className="fl-check" title={last ? t.lastTeam : undefined}>
            <input type="checkbox" checked={on} disabled={last}
              onChange={event => onChange(setCoordinatorTeam(wiring, keys, team.key, event.target.checked))} />{name(team.key)}</label>;
        })}
      </fieldset>
      <Button kind="sec" onClick={() => openTeam()}>{t.openTeam}</Button>
    </>;
  }
  const team = teamOf(selection.node);
  if (team) return <>{head(name(team.key))}{summary(team)}</>;
  if (selection.node === 'merge') return <>{head(t.merge)}<span>{t.mergeText}</span></>;
  if (selection.node === 'result') return <>{head(t.result)}<span>{t.resultText}</span></>;
  return null;
}
