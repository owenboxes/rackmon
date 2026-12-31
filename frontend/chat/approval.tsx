// Questions and plan approvals from the AI. The answer route is not part of ApiMap yet, so it is typed here.
import {useState} from 'react';
import type {ApprovalAnswer, ApprovalRequest} from '../../shared/workplace.js';
import {ApiFailure, errorText, type Client} from '../core/client.js';
import {useApp, useWords} from '../core/context.js';
import {Button} from '../ui/index.js';
import {words} from './words.js';

async function answerApproval(api: Client, body: ApprovalAnswer) {
  let response: Response;
  try {
    response = await fetch('/api/workplace/approval', {method: 'POST',
      headers: {'content-type': 'application/json', 'x-agent-world-token': await api.token()}, body: JSON.stringify(body)});
  } catch {throw new ApiFailure('', undefined, 0);}
  if (!response.ok) {
    if (response.status === 403) api.forget();
    const value = await response.json().catch(() => null) as {error?: string} | null;
    throw new ApiFailure(value?.error ?? '', undefined, response.status);
  }
}
function planText(content: string) {
  try {
    const plan = (JSON.parse(content) as {plan?: unknown}).plan;
    return typeof plan === 'string' ? plan : content;
  } catch {return content;}
}

export function ApprovalCard({request}: {request: ApprovalRequest}) {
  const {api, lang} = useApp(), t = useWords(words);
  const [picked, setPicked] = useState<Record<string, string[]>>({}), [own, setOwn] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false), [error, setError] = useState<unknown>(null);
  const answers = Object.fromEntries(request.questions.map(q =>
    [q.question, own[q.question]?.trim() || (picked[q.question] ?? []).join(', ')]));
  async function answer(decision: 'allow' | 'deny') {
    setBusy(true);
    setError(null);
    try {
      await answerApproval(api, {id: request.id, terminalId: request.terminalId, responseToken: request.responseToken, decision,
        ...(decision === 'allow' && request.tool === 'AskUserQuestion' ? {answers} : {})});
    } catch (failure) {setError(failure); setBusy(false);}
  }
  const asking = request.tool === 'AskUserQuestion';
  return <div className="ask stack" role="group" aria-label={asking ? t.questions : t.plan}>
    <b>{asking ? t.questions : t.plan}</b>
    {!asking && <div className="prewrap plan" tabIndex={0}>{planText(request.content)}</div>}
    {request.questions.map(q => <fieldset key={q.question}>
      <legend>{q.question}</legend>
      {q.options?.map(option => <label key={option.label} className="choice">
        <input type={q.multiSelect ? 'checkbox' : 'radio'} name={`${request.id}:${q.question}`}
          checked={picked[q.question]?.includes(option.label) ?? false}
          onChange={event => {
            const before = picked[q.question] ?? [];
            setPicked({...picked, [q.question]: !q.multiSelect ? [option.label]
              : event.target.checked ? [...before, option.label] : before.filter(x => x !== option.label)});
            setOwn({...own, [q.question]: ''});
          }} />
        <span>{option.label}{option.description && <span className="mute sm"> {option.description}</span>}</span></label>)}
      <input aria-label={`${t.ownAnswer}: ${q.question}`} placeholder={t.ownAnswer} value={own[q.question] ?? ''}
        onChange={event => setOwn({...own, [q.question]: event.target.value})} />
    </fieldset>)}
    {error !== null && <div role="alert" className="err sm">{errorText(error, lang)}</div>}
    <div className="bar"><Button kind="pri" disabled={busy || asking && Object.values(answers).some(a => !a)} onClick={() => void answer('allow')}>
      {asking ? t.answer : t.approve}</Button>
      <Button kind="sec" disabled={busy} onClick={() => void answer('deny')}>{t.reject}</Button></div>
  </div>;
}
