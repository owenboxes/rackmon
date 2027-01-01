import {useState} from 'react';
import type {Effort} from '../../shared/model-settings.mjs';
import type {ModelSettingsView} from '../../shared/workplace.js';
import {modelLabel} from '../chat/logic.js';
import {useWords} from '../core/context.js';
import {Button, Select} from '../ui/index.js';
import {DEFAULT_GOAL_MODELS, effortsFor, setModel, type Choice} from './logic.js';
import {words} from './words.js';

/** The model of one role. Effort sits behind a step of its own, and only where the model takes one. */
export function ModelChoice<T extends Choice>({label, choice, catalog, onChange}: {label: string; choice: T; catalog: ModelSettingsView['catalog']; onChange(next: T): void}) {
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
