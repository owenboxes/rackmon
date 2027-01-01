import type {ReactNode} from 'react';
import type {Agent, CatalogEntry} from '../../shared/model-settings.mjs';
import {useApp} from '../core/context.js';
import {Select} from './index.js';
import {changeEffort, changeModel, effortOptions, family, modelOptions, suffix, type Choice} from './model-effort-logic.js';
export type {Choice} from './model-effort-logic.js';
export function ModelEffort({label,agent,model,effort,catalog,onChange,disabled,defaultModel,children,title,defaultEffort,cloudDisabled}: {
  label: string; agent: Agent; model: string; effort: string; catalog: readonly Readonly<CatalogEntry>[];
  onChange(choice: Choice): void; disabled?: boolean; defaultModel?: string; children?: ReactNode; title?: string; defaultEffort?: string; cloudDisabled?: boolean;
}) {
  const {lang} = useApp(), ko = lang === 'ko', actual = (!model || model === 'cli' ? defaultModel : model) || model || 'cli', choice = {agent,model:agent === 'antigravity' ? actual : model,effort};
  const options = modelOptions(agent,catalog,lang), value = family(agent,model);
  if (!options.some(o => o.value === value)) options.unshift({value,label:model || (ko?'기본':'Default'),title:model});
  const levels = effortOptions(agent,actual,catalog), selected = agent === 'antigravity' ? suffix(actual) ?? '' : effort === 'cli' ? '' : effort;
  const names: Record<string,string> = ko ? {low:'낮음',medium:'보통',high:'높음',xhigh:'매우 높음',max:'최대'} : {low:'Low',medium:'Medium',high:'High',xhigh:'Very high',max:'Max'};
  const defaultLabel = ko?'기본':'Default';
  const efforts = [{value:'',label:defaultLabel+(defaultEffort && names[defaultEffort] ? ` (${names[defaultEffort]})` : '')},...levels.map(value => ({value,label:names[value] ?? value}))];
  if (selected && !efforts.some(o => o.value === selected)) efforts.push({value:selected,label:selected});
  return <div className="model-effort">
    <Select label={label} value={value} options={options.map(o => ({...o,disabled:cloudDisabled}))} disabled={disabled} title={model || defaultModel || title} onChange={next => onChange(changeModel(choice,next,catalog))}>{children}</Select>
    {levels.length > 0 && <Select label={ko?'노력':'Effort'} prefix={ko?'노력':'Effort'} value={selected} options={efforts} disabled={disabled || cloudDisabled} title={title}
      onChange={next => onChange(changeEffort(choice,next,catalog))} />}
  </div>;
}
