// What the goal, a branch, a sorting or review module or merge of the map sets: where work goes, how it is sorted and read.
// Teams and the coordinator are set in frontend/team/team-panel.tsx.
import {useApp, useWords} from '../core/context.js';
import {parseFolders, type Draft} from '../team/logic.js';
import {Button, Select, type Option} from '../ui/index.js';
import {BranchFields, ClassifySettings, type Models} from './classify-settings.js';
import {readWay, wayId} from './flow-layout.js';
import {drawn, lowerOf, removeBranch, removeModule, setDestination, type Out, type Wiring} from './logic.js';
import {ReviewSettings} from './review-settings.js';
import {nodeName, words} from './words.js';

/** Where a way (or the goal) sends its work now. */
export function destinationOf(wiring: Wiring, teams: string[], from: Out): string | undefined {
  return drawn(wiring, teams).find(c => c.from === from.node && (c.out ?? '') === (from.out ?? ''))?.to;
}
export const outOf = (way: string): Out => {
  const {module, branch} = readWay(way)!;
  return {node: module, out: branch};
};

/** node: 'goal', 'merge', a way id or a module id. */
export function FlowPanel({draft, node, models, onChange, onSelect}: {
  draft: Draft; node: string; models: Models; onChange(patch: Wiring): void;
  /** Another box is to be shown: a new branch, the coordinator, or what is left after a removal. */
  onSelect(node: string): void;
}) {
  const t = useWords(words), {lang} = useApp();
  const wiring = draft.patch, keys = draft.teams.map(team => team.key);
  const name = (id: string) => nodeName(wiring, id, lang, key => draft.teams.find(team => team.key === key)?.name);
  const head = (title: string) => <h2 tabIndex={-1}>{title}</h2>;

  function destination(from: Out, label: string) {
    const now = destinationOf(wiring, keys, from);
    // A team needs an owned folder, of its own or of a team below it, to take work directly. A team below takes none.
    const lower = lowerOf(wiring);
    const options: Option[] = [{value: 'coordinator', label: t.toCoordinator},
      ...draft.teams.filter(team => !lower.has(team.key) || now === team.key).map(team => {
        const owns = draft.teams.some(x => (x.key === team.key || lower.get(x.key) === team.key) && parseFolders(x.folders).length > 0), title = name(team.key);
        return {value: team.key, label: owns ? t.toTeam(title) : t.noFolder(title), disabled: !owns && now !== team.key};
      }),
      // Sorting again is shown where it is saved; the goal can also be given back to any sorting module.
      ...wiring.modules.filter(m => m.kind === 'classify' && (from.node === 'goal' || m.id === now))
        .map(m => ({value: m.id, label: from.node === 'goal' ? name(m.id) : t.toClassify(name(m.id))}))];
    const missing = now === undefined || !options.some(o => o.value === now);
    if (missing) options.unshift({value: '', label: t.pickFirst, disabled: true});
    return <div className="tb-row"><b>{label}</b><Select label={label} value={missing ? '' : now!} options={options}
      onChange={to => onChange(setDestination(wiring, from, to))} /></div>;
  }

  const way = readWay(node);
  if (way) {
    const module = wiring.modules.find(m => m.id === way.module);
    if (module?.kind !== 'classify') return null;
    const branch = module.branches.find(b => b.id === way.branch);
    return <>
      {head(way.branch === 'unknown' ? t.unknown : branch?.name.trim() || way.branch)}
      {way.branch === 'unknown' ? <p className="mute sm">{t.unknownText}</p>
        : <BranchFields key={node} wiring={wiring} module={module} branch={way.branch} onChange={onChange} />}
      {destination(outOf(node), t.destination)}
      {way.branch !== 'unknown' && module.branches.length > 1 && <Button kind="sec" className="sm tb-remove"
        onClick={() => {onSelect(module.id); onChange(removeBranch(wiring, module.id, way.branch));}}>{t.dropBranch}</Button>}
    </>;
  }
  const module = wiring.modules.find(m => m.id === node);
  if (module?.kind === 'classify') return <>
    {head(name(module.id))}
    <ClassifySettings key={module.id} wiring={wiring} module={module} models={models} onChange={onChange}
      onBranch={branch => onSelect(wayId(module.id, branch))} onRemove={() => {onSelect('coordinator'); onChange(removeModule(wiring, module.id));}} />
  </>;
  if (module?.kind === 'review') return <>
    {head(name(module.id))}
    <ReviewSettings key={module.id} draft={draft} module={module} models={models} onChange={onChange}
      onRemove={next => {onSelect('coordinator'); onChange(next);}} />
  </>;
  if (node === 'goal') return <>
    {head(t.goal)}
    <p className="mute sm">{t.goalText}</p>
    {destination({node: 'goal'}, t.firstDestination)}
    {/* The coordinator has no box when no work goes to it, and is still to be set. */}
    <Button kind="sec" className="sm tb-remove" onClick={() => onSelect('coordinator')}>{t.coordinatorSettings}</Button>
  </>;
  if (node === 'merge') return <>{head(t.merge)}<p>{t.mergeText}</p></>;
  return null;
}
