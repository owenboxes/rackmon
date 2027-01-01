// The details of one sorting module, opened from its place on the rack. Every change goes straight into the draft.
import {useState} from 'react';
import type {Agent} from '../../shared/model-settings.mjs';
import type {Classify} from '../../shared/patch.mjs';
import type {ModelSettingsView} from '../../shared/workplace.js';
import {useWords} from '../core/context.js';
import {defaultLocalModel} from '../team/logic.js';
import {ModelChoice} from '../team/model-choice.js';
import type {ModelRow} from '../../shared/models.js';
import {Button, Modal, Select, type Option} from '../ui/index.js';
import {addBranch, parseWords, removeBranch, setMethod, setModule, setWords, SMALL_MODEL, type Wiring} from './logic.js';
import {words} from './words.js';

export type Models = {
  catalog: ModelSettingsView['catalog'];
  /** The AIs that can sort, with what is not installed marked. */
  agents(current: Agent): Option[];
  local: ModelRow[];
};

export function ClassifySettings({wiring, module, models, issues, onChange, onRemove, onClose}: {
  wiring: Wiring; module: Classify; models: Models; issues: string[];
  onChange(next: Wiring): void; onRemove(): void; onClose(): void;
}) {
  const t = useWords(words);
  // What is typed stays as typed, so a comma is not taken away while the next word is on its way.
  const [typed, setTyped] = useState<Record<string, string>>({});
  const set = (next: Partial<Classify>) => onChange(setModule(wiring, {...module, ...next}));
  const wordsOf = (branch: string) => typed[branch]
    ?? (module.by.type === 'rule' ? module.by.rules.find(r => r.branch === branch)?.words.join(', ') ?? '' : '');
  const by = module.by.type === 'model' ? module.by : null;

  function pickAgent(agent: Agent) {
    const model = agent === 'claude' ? SMALL_MODEL : agent === 'opencode' ? defaultLocalModel(models.local) : '';
    set({by: {type: 'model', agent, ...(model ? {model} : {})}});
  }

  return <Modal title={t.settingsOf(module.name.trim() || t.classify)} onClose={onClose}>
    <div className="pt-form">
      <label>{t.name}<input value={module.name} maxLength={80} onChange={event => set({name: event.target.value})} /></label>
      <fieldset>
        <legend>{t.branches}</legend>
        {module.branches.map((branch, i) => {
          const change = (next: Partial<typeof branch>) => set({branches: module.branches.map(b => b.id === branch.id ? {...b, ...next} : b)});
          return <div className="pt-branch" key={branch.id}>
            <div className="pt-branch-head">
              <input aria-label={t.branchName(i + 1)} value={branch.name} maxLength={80} onChange={event => change({name: event.target.value})} />
              <Button className="sm mute" aria-label={t.removeBranch(branch.name)} disabled={module.branches.length === 1}
                onClick={() => {
                // The next new branch may get this number, so what was typed for it goes too.
                const {[branch.id]: _, ...rest} = typed;
                setTyped(rest);
                onChange(removeBranch(wiring, module.id, branch.id));
              }}>×</Button>
            </div>
            <input aria-label={t.branchHint(i + 1)} placeholder={t.hint} value={branch.hint} maxLength={500}
              onChange={event => change({hint: event.target.value})} />
            {module.by.type === 'rule' && <input aria-label={t.wordsOf(branch.name)} placeholder={t.wordsOf(branch.name)}
              value={wordsOf(branch.id)} onChange={event => {
                setTyped({...typed, [branch.id]: event.target.value});
                onChange(setModule(wiring, setWords(module, branch.id, parseWords(event.target.value))));
              }} />}
          </div>;
        })}
        <Button className="sm" disabled={module.branches.length >= 8}
          onClick={() => onChange(addBranch(wiring, module.id, t.newBranch))}>{t.addBranch}</Button>
      </fieldset>
      <label>{t.method}<Select label={t.method} value={module.by.type} options={[{value: 'model', label: t.byModel}, {value: 'rule', label: t.byRule}]}
        onChange={value => {setTyped({}); set({by: setMethod(module, value as 'rule' | 'model').by});}} /></label>
      <span className="mute sm">{by ? t.modelHint : t.wordsHint}</span>
      {by && <div className="pt-model">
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
      {issues.map((text, i) => <span key={i} role="alert" className="err sm">{text}</span>)}
      <div className="bar"><Button kind="sec" onClick={onRemove}>{t.removeModule}</Button><span className="sp" />
        <Button kind="pri" onClick={onClose}>{t.done}</Button></div>
    </div>
  </Modal>;
}
