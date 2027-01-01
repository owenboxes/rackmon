// The one question about automatic updates, on the first screen until it is answered.
import {useState} from 'react';
import {useApp, useLoad, useWords} from '../core/context.js';
import {routeHash} from '../core/route.js';
import {Button, Failed} from '../ui/index.js';
import {agentUpdateWords} from './agent-update-words.js';

/** An answer cannot be taken back to "not asked", so after it was seen the PC's programs are not read again. */
let answered = false;

export function AgentUpdateAsk() {
  const {api} = useApp(), t = useWords(agentUpdateWords);
  const list = useLoad('agent-update-ask', async () => answered ? null : api.call('GET /api/workplace/agent-updates'));
  const [error, setError] = useState<unknown>();
  if (list.data && list.data.consent !== null) answered = true;
  if (answered || !list.data?.programs.length) return null;
  async function answer(automatic: boolean) {
    setError(undefined);
    try {await api.call('POST /api/workplace/agent-updates', {request: {action: 'consent', automatic}});}
    catch (caught) {return setError(caught);}
    await list.reload();
  }
  return <section className="st-card st-ask" aria-label={t.title}>
    <div className="st-row wrap">
      <div className="grow st-text"><div>{t.ask}</div><div className="mute sm">{t.cardNote}</div></div>
      <Button kind="pri" onClick={() => void answer(true)}>{t.yes}</Button>
      <Button kind="sec" onClick={() => void answer(false)}>{t.later}</Button>
      <a className="sm" href={routeHash({view: 'settings'})}>{t.toSettings}</a>
    </div>
    {error !== undefined && <Failed error={error} />}
  </section>;
}
