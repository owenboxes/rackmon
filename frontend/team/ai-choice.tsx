// The AI, model and effort of one role of the team screen, as one button that opens the shared box (frontend/ui/ai-settings).
import type {Agent} from '../../shared/model-settings.mjs';
import type {Fit, ModelRow} from '../../shared/models.js';
import type {ModelSettingsView} from '../../shared/workplace.js';
import {modelLabel} from '../chat/logic.js';
import {useApp, useWords} from '../core/context.js';
import {AiSettings, type AiAgent, type AiChoice, type AiModel} from '../ui/ai-settings.js';
import {modelOptions} from '../ui/model-effort-logic.js';
import {AGENT_NAMES, DEFAULT_GOAL_MODELS, defaultLocalModel} from './logic.js';
import {words} from './words.js';

type Catalog = ModelSettingsView['catalog'];
/** An AI as the box lists it. reason says why it cannot be chosen. */
export type AgentEntry = {value: Agent; disabled?: boolean; reason?: string};
export type Values = {agent: Agent; model: string; effort: string};

/** A model's name as the screens say it, without the level an Antigravity name carries. */
export function modelName(catalog: Catalog, agent: Agent, id: string, lang: 'ko' | 'en'): string {
  const entry = catalog.find(c => c.provider === agent && c.modelId === id);
  if (!entry) return id;
  const label = modelLabel(entry, '', lang);
  return agent === 'antigravity' ? label.replace(/\s*\((Low|Medium|High|XHigh|Max)\)$/i, '') : label;
}

export function AiChoice({label, name, choice, agents, catalog, local, saved, starting, disabled, onApply}: {
  /** The button's name, such as "web-1 AI"; name is the title of the box. */
  label: string; name: string; choice: Values; agents: AgentEntry[]; catalog: Catalog;
  /** The models of this PC that can work here, and whether the list has loaded. */
  local: {rows: ModelRow[]; loaded: boolean};
  /** A saved role without a model runs the default local one, which is shown. */
  saved?: boolean;
  /** The model another AI starts with, when it is not that AI's own default. */
  starting?(agent: Agent): string;
  disabled?: boolean; onApply(next: Values): void;
}) {
  const t = useWords(words), {lang} = useApp();
  const shown = choice.agent === 'opencode' && !choice.model && saved ? {...choice, model: DEFAULT_GOAL_MODELS.opencode} : choice;
  const fit = (value: Fit) => ({good: t.fitGood, fair: t.fitFair, slow: t.fitSlow, hard: t.fitHard, unknown: t.fitUnknown})[value];

  function models(agent: Agent): AiModel[] {
    if (agent === 'copilot') return [{value: '', label: t.copilotOwnSetting}];
    if (agent === 'opencode') {
      const list: AiModel[] = local.rows.map(row => ({value: row.id, label: `${row.id} (${fit(row.fit)})`}));
      const current = shown.agent === 'opencode' ? local.rows.find(row => row.id.toLowerCase() === shown.model.toLowerCase())?.id ?? shown.model : '';
      // A saved model that is not there stays in the list, as one that cannot be picked anew.
      if (current && !list.some(o => o.value === current)) {
        list.unshift(local.loaded ? {value: current, label: current, disabled: true, reason: t.notDownloadedModel} : {value: current, label: current});
      }
      return list;
    }
    // "CLI default" is not a model a role can be saved with.
    return [{value: '', label: t.defaultModel(modelName(catalog, agent, DEFAULT_GOAL_MODELS[agent], lang))},
      ...modelOptions(agent, catalog, lang).filter(o => o.value !== 'cli')];
  }
  const start = (agent: Agent) => starting?.(agent) ?? (agent === 'opencode' ? defaultLocalModel(local.rows) : '');
  const entries: AiAgent<Agent>[] = agents.map(a => ({...a, label: AGENT_NAMES[a.value],
    choice: a.value === shown.agent ? shown : {agent: a.value, model: start(a.value), effort: ''}}));

  return <AiSettings<Agent> label={label} name={name} choice={shown as AiChoice<Agent>} agents={entries} catalog={catalog} models={models}
    defaultModel={agent => agent === 'opencode' || agent === 'copilot' ? undefined : DEFAULT_GOAL_MODELS[agent]}
    {...(disabled ? {disabled} : {})} onApply={next => onApply(next)} />;
}
