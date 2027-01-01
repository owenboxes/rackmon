// The settings of a review: its name, its AI, how often it may send work back, and whose results it reads.
import type {Review} from '../../shared/patch.mjs';
import {DEFAULT_MODELS} from '../../shared/default-models.mjs';
import {useApp, useWords} from '../core/context.js';
import {AiChoice} from '../team/ai-choice.js';
import {defaultLocalModel, patchIssues, type Draft, type Member} from '../team/logic.js';
import {memberName} from '../team/team-panel.js';
import {Button, Select} from '../ui/index.js';
import type {Models} from './classify-settings.js';
import {removeModule, reviewChains, reviewLimit, setModule, setReviewLimit, setReviewTeam, type Wiring} from './logic.js';
import {words} from './words.js';

export function ReviewSettings({draft, module, models, onChange, onRemove}: {
  draft: Draft; module: Review; models: Models; onChange(next: Wiring): void; onRemove(next: Wiring): void;
}) {
  const t = useWords(words), {lang} = useApp(), wiring = draft.patch, keys = draft.teams.map(team => team.key);
  const chains = reviewChains(wiring, keys), read = keys.filter(key => chains.get(key)!.includes(module.id));
  const at = `modules.${wiring.modules.findIndex(m => m.id === module.id)}.agent`;
  // Whose model the chosen one matches: the team, the member and the model that member would run.
  const same = (patchIssues(draft).find(issue => issue.path === at)?.clashes ?? []).map(({team, role}) => {
    const member = role as Member, name = draft.teams.find(x => x.key === team)!.name.trim() || t.team;
    return `${name} · ${memberName(member, lang)} (${member.model || DEFAULT_MODELS[member.agent]})`;
  });

  return <>
    <label className="tb-row"><b>{t.name}</b><input value={module.name} maxLength={80} onChange={event => onChange(setModule(wiring, {...module, name: event.target.value}))} /></label>
    <div className="tb-row"><b>{t.reviewAi}</b>
      <AiChoice label={t.reviewAi} name={module.name.trim() || t.review} choice={{agent: module.agent, model: module.model ?? '', effort: module.effort ?? ''}}
        agents={models.agents} catalog={models.catalog} local={models.local} disabled={models.disabled}
        starting={agent => agent === 'opencode' ? defaultLocalModel(models.local.rows) : ''}
        onApply={({agent, model, effort}) => {
          const {model: _model, effort: _effort, ...rest} = module;
          onChange(setModule(wiring, {...rest, agent, ...(model ? {model} : {}), ...(effort ? {effort: effort as NonNullable<Review['effort']>} : {})}));
        }} />
    </div>
    {same.length > 0 && <div className="err sm" data-same-model="">{t.sameAs(same.join(', '))}</div>}
    <div className="tb-row"><b>{t.rounds}</b><Select label={t.rounds} value={String(reviewLimit(wiring, module.id))}
      options={[1, 2, 3, 4, 5].map(n => ({value: String(n), label: String(n)}))} onChange={value => onChange(setReviewLimit(wiring, module.id, Number(value)))} /></div>
    <div className="tb-row"><b id="tb-reads">{t.reviewOf}</b>
      <span className="tb-checks" role="group" aria-labelledby="tb-reads">
        {draft.teams.map(team => {
          const on = read.includes(team.key), next = setReviewTeam(wiring, keys, module.id, team.key, !on);
          // A review with nothing to read would stand outside the flow.
          const why = on && read.length === 1 ? t.lastReviewed : next ? undefined : t.reviewOrder;
          return <label key={team.key} className="tb-check" title={why}>
            <input type="checkbox" checked={on} disabled={!!why} aria-description={why}
              onChange={() => onChange(next!)} />{team.name.trim() || t.team}</label>;
        })}
      </span>
    </div>
    <div className="bar"><Button className="sm mute" onClick={() => onRemove(removeModule(wiring, module.id))}>{t.removeReview}</Button></div>
  </>;
}
