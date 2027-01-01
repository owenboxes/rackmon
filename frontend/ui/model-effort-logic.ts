import type {Agent, CatalogEntry} from '../../shared/model-settings.mjs';
import {modelLabel} from '../chat/logic.js';
export type Choice = {agent: Agent; model: string; effort: string};
type Catalog = readonly Readonly<CatalogEntry>[];
const levels = ['low','medium','high','xhigh','max'];
export function suffix(model: string) {return levels.find(l => model.endsWith('-' + l));}
export function family(agent: string, model: string) {const level = agent === 'antigravity' && suffix(model); return level ? model.slice(0,-level.length-1) : model;}
export function modelOptions(agent: Agent, catalog: Catalog, lang: 'ko' | 'en' = 'ko') {
  const seen = new Set<string>();
  const options = catalog.filter(c => c.provider === agent).flatMap(c => {
    const value = family(agent,c.modelId);
    if (seen.has(value)) return [];
    seen.add(value);
    const label = modelLabel(c, lang === 'ko' ? 'CLI 기본 모델' : 'CLI default model', lang);
    return [{value, label: agent === 'antigravity' && suffix(c.modelId) ? label.replace(/\s*\((Low|Medium|High|XHigh|Max)\)$/i,'') : label, title:c.modelId}];
  });
  return options.map(o => ({...o,label:options.some(other=>other.value!==o.value&&other.label===o.label)?`${o.label} · ${o.value}`:o.label}));
}
export function effortOptions(agent: Agent, model: string, catalog: Catalog): string[] {
  if (agent === 'opencode' || agent === 'copilot') return [];
  if (agent === 'antigravity') return levels.filter(l => catalog.some(c => c.provider === agent && c.modelId === family(agent,model)+'-'+l));
  return [...(catalog.find(c => c.provider === agent && c.modelId === model)?.efforts ?? [])];
}
export function changeModel(choice: Choice, model: string, catalog: Catalog): Choice {
  const supported = effortOptions(choice.agent,model,catalog), effort = choice.effort || (choice.agent === 'antigravity' ? suffix(choice.model) ?? '' : '');
  const kept = supported.includes(effort) ? effort : '';
  if (choice.agent === 'antigravity' && supported.length) {
    const level = kept || (supported.includes('medium') ? 'medium' : supported[0]!);
    return {...choice,model:family(choice.agent,model)+'-'+level,effort:''};
  }
  return {...choice,model,effort:kept};
}
export function changeEffort(choice: Choice, effort: string, catalog: Catalog): Choice {
  if (choice.agent === 'antigravity') return changeModel({...choice,effort:effort || 'medium'},family(choice.agent,choice.model),catalog);
  return {...choice,effort};
}
