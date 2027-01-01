// The settings of a sorting module and of one of its branches, as the side panel of the flow shows them.
// Every change goes straight into the draft.
import {useState} from 'react';
import type {Agent} from '../../shared/model-settings.mjs';
import type {Classify} from '../../shared/patch.mjs';
import type {ModelSettingsView} from '../../shared/workplace.js';
import {useWords} from '../core/context.js';
import {defaultLocalModel} from '../team/logic.js';
import {ModelChoice} from '../team/model-choice.js';
import type {ModelRow} from '../../shared/models.js';
import {Button, Select, type Option} from '../ui/index.js';
import {addBranch, parseWords, removeBranch, setMethod, setModule, setWords, SMALL_MODEL, type Wiring} from './logic.js';
import {words} from './words.js';

export type Models = {
  catalog: ModelSettingsView['catalog'];
  /** The AIs that can sort, with what is not installed marked. */
  agents(current: Agent): Option[];
  local: ModelRow[];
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
    <label>{t.name}<input aria-label={t.branchName(i + 1)} value={branch.name} maxLength={80} onChange={event => change({name: event.target.value})} /></label>
    <label>{t.hint}<textarea aria-label={t.branchHint(i + 1)} rows={3} value={branch.hint} maxLength={500}
      onChange={event => change({hint: event.target.value.replace(/[\r\n]+/g, ' ')})} /></label>
    {module.by.type === 'rule' && <input aria-label={t.wordsOf(branch.name)} placeholder={t.wordsOf(branch.name)}
      value={typed ?? module.by.rules.find(r => r.branch === id)?.words.join(', ') ?? ''} onChange={event => {
        setTyped(event.target.value);
        onChange(setModule(wiring, setWords(module, id, parseWords(event.target.value))));
      }} />}
  </>;
}

export function ClassifySettings({wiring, module, models, onChange, onRemove}: Edit & {models: Models; onRemove(): void}) {
  const t = useWords(words), by = module.by.type === 'model' ? module.by : null;
  // A removed branch leaves its number to the next new one, which must not show what was typed for the old.
  const [removals, setRemovals] = useState(0);
  const set = (next: Partial<Classify>) => onChange(setModule(wiring, {...module, ...next}));

  function pickAgent(agent: Agent) {
    const model = agent === 'claude' ? SMALL_MODEL : agent === 'opencode' ? defaultLocalModel(models.local) : '';
    set({by: {type: 'model', agent, ...(model ? {model} : {})}});
  }

  return <>
    <label>{t.name}<input value={module.name} maxLength={80} onChange={event => set({name: event.target.value})} /></label>
    <fieldset>
      <legend>{t.branches}</legend>
      {module.branches.map(branch => <div className="fl-branch" key={`${removals}:${module.by.type}:${branch.id}`}>
        <BranchFields wiring={wiring} module={module} branch={branch.id} onChange={onChange} />
        <Button className="sm mute" aria-label={t.removeBranch(branch.name)} disabled={module.branches.length === 1}
          onClick={() => {setRemovals(removals + 1); onChange(removeBranch(wiring, module.id, branch.id));}}>{t.dropBranch}</Button>
      </div>)}
      <Button className="sm" disabled={module.branches.length >= 8}
        onClick={() => onChange(addBranch(wiring, module.id, t.newBranch))}>{t.addBranch}</Button>
    </fieldset>
    <label>{t.method}<Select label={t.method} value={module.by.type} options={[{value: 'model', label: t.byModel}, {value: 'rule', label: t.byRule}]}
      onChange={value => set({by: setMethod(module, value as 'rule' | 'model').by})} /></label>
    <span className="mute sm">{by ? t.modelHint : t.wordsHint}</span>
    {by && <div className="fl-model">
      <Select label={t.classifyAi} value={by.agent} options={models.agents(by.agent)} onChange={value => pickAgent(value as Agent)} />
      {by.agent === 'opencode'
        ? <>{(models.local.length > 0 || by.model) && <Select label={t.localModel} value={by.model ?? ''}
            options={[...(by.model && !models.local.some(m => m.id === by.model) ? [by.model] : []), ...models.local.map(m => m.id)]
              .map(id => ({value: id, label: id}))}
            onChange={model => set({by: {...by, model}})} />}
          {models.local.length === 0 && <span className="note sm">{t.noLocalModel}</span>}</>
        : <ModelChoice label={t.classify} choice={{agent: by.agent, model: by.model ?? '', effort: by.effort ?? ''}} catalog={models.catalog}
            onChange={({agent, model, effort}) => set({by: {type: 'model', agent, ...(model ? {model} : {}), ...(effort ? {effort} : {})}})} />}
    </div>}
    <Button kind="sec" className="fl-remove" onClick={onRemove}>{t.removeModule}</Button>
  </>;
}
