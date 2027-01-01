// The CLIs on this PC, their versions and their updates.
import {useEffect, useState} from 'react';
import type {AgentProgramView, AgentUpdatesAction, ContainerClisView} from '../../shared/app-api.js';
import {useApp, useLoad, useWords} from '../core/context.js';
import type {StatusKind} from '../core/format.js';
import {common} from '../i18n/common.js';
import {Button, Confirm, Failed, Status, Switch, Time} from '../ui/index.js';
import {agentUpdateWords} from './agent-update-words.js';

const KINDS: Record<AgentProgramView['status'], StatusKind> =
  {unchecked: 'idle', latest: 'done', waiting: 'wait', updating: 'work', updated: 'done', failed: 'fail', unknown: 'wait'};

const CONTAINER_REASONS = {team: 'containerTeam', disk: 'containerDisk', memory: 'containerMemory', nothing: 'containerNothing',
  failed: 'containerFailed'} as const satisfies Record<NonNullable<ContainerClisView['reason']>, string>;

export function AgentUpdateSettings() {
  const {api} = useApp(), t = useWords(agentUpdateWords), shared = useWords(common);
  const list = useLoad('agent-updates', () => api.call('GET /api/workplace/agent-updates'));
  const [error, setError] = useState<unknown>();
  const [opening, setOpening] = useState<AgentProgramView>();
  const containers = list.data?.containers;
  const moving = containers?.status === 'updating' || list.data?.programs.some(p => p.status === 'waiting' || p.status === 'updating');
  useEffect(() => {
    if (!moving) return;
    const timer = setInterval(() => void list.reload(), 3000);
    return () => clearInterval(timer);
  }, [moving]);
  async function send(request: AgentUpdatesAction) {
    setError(undefined);
    try {await api.call('POST /api/workplace/agent-updates', {request});}
    catch (caught) {setError(caught);}
    await list.reload();
  }
  function explain(p: AgentProgramView) {
    if (!p.reason) return null;
    if (p.reason === 'outside') return t.outside(p.holders.join(', '));
    if (p.reason === 'version') return t.version_(p.manual);
    if (p.reason === 'exit' || p.reason === 'connect' || p.reason === 'start') return t[p.reason](p.manual);
    return t[p.reason];
  }

  return <div className="st-group" data-agents>
    <h2>{t.title}</h2>
    {list.error !== undefined && <Failed error={list.error} retry={() => void list.reload()} />}
    {error !== undefined && <Failed error={error} />}
    {!list.data && list.error === undefined && <div className="mute sm">{shared.loading}</div>}
    {list.data && <div className="st-card">
      {list.data.consent === null && <div className="st-row wrap">
        <div className="grow st-text"><div>{t.ask}</div><div className="mute sm">{t.askNote}</div></div>
        <Button kind="pri" onClick={() => void send({action: 'consent', automatic: true})}>{t.yes}</Button>
        <Button kind="sec" onClick={() => void send({action: 'consent', automatic: false})}>{t.no}</Button>
      </div>}
      {list.data.consent !== null && <div className="st-row">
        <Switch label={t.automatic} checked={list.data.consent} onChange={automatic => void send({action: 'consent', automatic})} />
      </div>}
      {!list.data.programs.length && <div className="st-row mute">{t.none}</div>}
      {list.data.programs.map(p => <div key={p.id} className="st-row wrap" data-program={p.id}>
        <div className="grow st-text">
          <div>{p.name} <span className="mute sm">{p.version ? t.version(p.version) : t.noVersion}{p.available && ` → ${p.available}`}</span></div>
          {p.checkedAt && <div className="mute sm">{t.checked} <Time at={p.checkedAt} /></div>}
          {p.untested && <div className="mute sm">{t.untested}</div>}
          {p.reason && <div className="mute sm" role="status">{explain(p)}</div>}
        </div>
        <Status kind={KINDS[p.status]}>{t[p.status]}</Status>
        {list.data!.consent && !p.removed && <Switch label={<span className="sm">{t.automatic}</span>} checked={p.automatic}
          onChange={automatic => void send({action: 'auto', id: p.id, automatic})} />}
        {!p.removed && <Button kind="sec" disabled={p.status === 'updating'} aria-label={`${p.name} ${t.now}`}
          onClick={() => void send({action: 'update', id: p.id})}>{t.now}</Button>}
        {p.openUpdate && <Button kind="sec" onClick={() => setOpening(p)}>{t.openNow}</Button>}
      </div>)}
      {containers && <div className="st-row wrap" data-containers>
        <div className="grow st-text">
          <div>{t.containers} <span className="mute sm">Claude {containers.claude ?? '–'} · Codex {containers.codex ?? '–'}</span></div>
          <div className="mute sm">{t.containerNote}</div>
          {containers.checkedAt && <div className="mute sm">{t.checked} <Time at={containers.checkedAt} /></div>}
          {containers.reason && <div className="mute sm" role="status">{t[CONTAINER_REASONS[containers.reason]]}</div>}
        </div>
        <Status kind={KINDS[containers.status]}>{t[containers.status]}</Status>
      </div>}
    </div>}
    {opening && <Confirm title={t.openNow} body={t.openBody(opening.holders.join(', '))} action={t.openAction}
      run={async () => {await api.call('POST /api/workplace/agent-updates', {request: {action: 'update-open', id: opening.id}}); await list.reload();}}
      onClose={() => setOpening(undefined)} />}
  </div>;
}
