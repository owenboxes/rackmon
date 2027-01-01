// The settings of a sorting module and of one of its branches. Every change goes straight into the draft.
import {useState} from 'react';
import type {Classify} from '../../shared/patch.mjs';
import {useWords} from '../core/context.js';
import {AiChoice, type AgentEntry, type Values} from '../team/ai-choice.js';
import {defaultLocalModel} from '../team/logic.js';
import type {ModelRow} from '../../shared/models.js';
import type {ModelSettingsView} from '../../shared/workplace.js';
import {Button, Select} from '../ui/index.js';
import {addBranch, parseWords, setMethod, setModule, setWords, SMALL_MODEL, type Wiring} from './logic.js';
import {words} from './words.js';

export type Models = {
  catalog: ModelSettingsView['catalog'];
  /** The AIs that can sort, with what is not installed marked. */
  agents: AgentEntry[];
  local: {rows: ModelRow[]; loaded: boolean};
  disabled: boolean;
};
type Edit = {wiring: Wiring; module: Classify; onChange(next: Wiring): void};

/** The name, description and, when fixed words sort, the words of one branch. */
export function BranchFields({wiring, module, branch: id, onChange}: Edit & {branch: string}) {
  const t = useWords(words), i = module.branches.findIndex(b => b.id === id), branch = module.branches[i];
  // What is typed stays as typed, so a comma is not taken away while the next word is on its way.
  const [typed, setTyped] = useState<string | null>(null);
  if (!branch) return null;
  const change = (next: Partial<typeof branch>) =>
    onChange(setModule(wiring, {...module, branches: module.branches.map(b => b.id === id ? {...b, ...next} : b)}));
  return <>
    <label className="tb-row"><b>{t.name}</b><input aria-label={t.branchName(i + 1)} value={branch.name} maxLength={80} onChange={event => change({name: event.target.value})} /></label>
    <label className="tb-row"><b>{t.hint}</b><textarea aria-label={t.branchHint(i + 1)} rows={2} value={branch.hint} maxLength={500}
      onChange={event => change({hint: event.target.value.replace(/[\r\n]+/g, ' ')})} /></label>
    {module.by.type === 'rule' && <div className="tb-row"><b>{t.byRule}</b><input aria-label={t.wordsOf(branch.name)} placeholder={t.wordsOf(branch.name)}
      value={typed ?? module.by.rules.find(r => r.branch === id)?.words.join(', ') ?? ''} onChange={event => {
        setTyped(event.target.value);
        onChange(setModule(wiring, setWords(module, id, parseWords(event.target.value))));
      }} /></div>}
  </>;
}

export function ClassifySettings({wiring, module, models, onChange, onBranch, onRemove}: Edit & {models: Models; onBranch(branch: string): void; onRemove(): void}) {
  const t = useWords(words), by = module.by.type === 'model' ? module.by : null;
  const set = (next: Partial<Classify>) => onChange(setModule(wiring, {...module, ...next}));
  const start = (agent: Values['agent']) => agent === 'claude' ? SMALL_MODEL : agent === 'opencode' ? defaultLocalModel(models.local.rows) : '';

  function more() {
    const next = addBranch(wiring, module.id, t.newBranch), added = next.modules.find(m => m.id === module.id);
    onChange(next);
    if (added?.kind === 'classify') onBranch(added.branches.at(-1)!.id);
  }

  return <>
    <label className="tb-row"><b>{t.name}</b><input value={module.name} maxLength={80} onChange={event => set({name: event.target.value})} /></label>
    <div className="tb-row"><b>{t.method}</b><Select label={t.method} value={module.by.type} options={[{value: 'model', label: t.byModel}, {value: 'rule', label: t.byRule}]}
      onChange={value => set({by: setMethod(module, value as 'rule' | 'model').by})} /></div>
    {by && <div className="tb-row"><b>{t.classifyAi}</b>
      <AiChoice label={t.classifyAi} name={module.name.trim() || t.classify} choice={{agent: by.agent, model: by.model ?? '', effort: by.effort ?? ''}}
        agents={models.agents} catalog={models.catalog} local={models.local} starting={start} disabled={models.disabled}
        onApply={({agent, model, effort}) => set({by: {type: 'model', agent, ...(model ? {model} : {}), ...(effort ? {effort: effort as NonNullable<typeof by.effort>} : {})}})} />
    </div>}
    {by?.agent === 'opencode' && models.local.rows.length === 0 && <span className="note sm">{t.noLocalModel}</span>}
    <p className="mute sm">{by ? t.modelHint : t.wordsHint}</p>
    <div className="bar">
      <Button kind="sec" className="sm" disabled={module.branches.length >= 8} onClick={more}>{t.addBranch}</Button>
      <Button className="sm mute" onClick={onRemove}>{t.removeModule}</Button>
    </div>
  </>;
}
