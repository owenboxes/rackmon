// "Needs your decision" cards: questions, hash-bound container approvals, and held unsaved-file merges.
import {useState, useSyncExternalStore} from 'react';
import type {GoalView, LandingHold, TaskChanges, TaskView} from '../../shared/app-api.js';
import {ApiFailure, errorText} from '../core/client.js';
import {useApp, useWords} from '../core/context.js';
import {Button, Failed} from '../ui/index.js';
import type {DecisionItem} from './logic.js';
import {words} from './words.js';

export function Decisions({
  projectId,
  items,
  onChanged,
}: {
  projectId: string;
  items: DecisionItem[];
  onChanged(): Promise<void>;
}) {
  const t = useWords(words);
  if (items.length === 0) return null;
  return <section className="sect" aria-label={t.needsDecision}>
    <h2>{t.needsDecision}</h2>
    {items.map(item => {
      if (item.kind === 'question') {
        return <QuestionCard key={item.key} projectId={projectId} goal={item.goal} question={item.question} onChanged={onChanged} />;
      }
      if (item.kind === 'approval') {
        return <ApprovalCard key={item.key} projectId={projectId} goal={item.goal} task={item.task} onChanged={onChanged} />;
      }
      return <HoldCard key={item.key} projectId={projectId} goal={item.goal} hold={item.hold} onChanged={onChanged} />;
    })}
  </section>;
}

function QuestionCard({
  projectId,
  goal,
  question,
  onChanged,
}: {
  projectId: string;
  goal: GoalView;
  question: string;
  onChanged(): Promise<void>;
}) {
  const {api, lang, navigate} = useApp(), t = useWords(words);
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit() {
    const trimmed = answer.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.call('POST /api/projects/:id/goals/:goal/answer', {
        params: {id: projectId, goal: goal.id},
        request: {text: trimmed},
      });
      setAnswer('');
      await onChanged();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  return <div className="ask stack" data-decision="question">
    <div className="prj-ask-head">
      <span className="prj-tag">{t.questionTag}</span>
      <b className="prj-ask-title">{goal.text}</b>
      <span className="sp" />
      <Button className="sm mute" onClick={() => navigate({view: 'run', project: projectId, goal: goal.id})}>{t.openWork}</Button>
    </div>
    <p className="prj-ask-p prewrap">{question}</p>
    <textarea
      rows={2}
      aria-label={t.answerLabel}
      placeholder={t.answerPlaceholder}
      value={answer}
      onChange={event => setAnswer(event.target.value)}
      onKeyDown={event => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
          event.preventDefault();
          void submit();
        }
      }}
    />
    {error !== null && <div role="alert" className="err sm">{errorText(error, lang)} {t.retryHint}</div>}
    <div className="bar">
      <span className="sp" />
      <Button kind="pri" disabled={!answer.trim() || busy} onClick={() => void submit()}>
        {busy ? t.sendingAnswer : t.sendAnswer}
      </Button>
    </div>
  </div>;
}

function ApprovalCard({
  projectId,
  goal,
  task,
  onChanged,
}: {
  projectId: string;
  goal: GoalView;
  task: Extract<TaskView, {container: true}>;
  onChanged(): Promise<void>;
}) {
  const {api, lang, navigate} = useApp(), t = useWords(words);
  const [changes, setChanges] = useState<TaskChanges | null>(null);
  const [loadingChanges, setLoadingChanges] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<unknown>(null);

  const stale = Boolean(changes && task.hash && changes.hash && task.hash !== changes.hash);
  const canDecide = Boolean(changes && changes.hash && !stale && !busy && !loadingChanges);

  async function loadChanges() {
    setLoadingChanges(true);
    setLoadError(null);
    setSubmitError(null);
    try {
      const result = await api.call('GET /api/projects/:id/goals/:goal/tasks/:task/changes', {
        params: {id: projectId, goal: goal.id, task: task.id},
      });
      setChanges(result);
    } catch (failure) {
      setLoadError(failure);
    } finally {
      setLoadingChanges(false);
    }
  }

  async function decide(decision: 'approve' | 'reject') {
    if (!canDecide || !changes?.hash) return;
    setBusy(true);
    setSubmitError(null);
    try {
      await api.call('POST /api/projects/:id/goals/:goal/tasks/:task/decision', {
        params: {id: projectId, goal: goal.id, task: task.id},
        request: {decision, hash: changes.hash},
      });
      await onChanged();
    } catch (failure) {
      setSubmitError(failure);
    } finally {
      setBusy(false);
    }
  }

  const hashMismatch = submitError instanceof ApiFailure && submitError.code === 'HASH_MISMATCH';

  return <div className="ask stack" data-decision="approval">
    <div className="prj-ask-head">
      <span className="prj-tag">{t.approvalTag}</span>
      <b className="prj-ask-title">{task.title}</b>
      <span className="mute sm prj-clip">{goal.text}</span>
      <span className="sp" />
      <Button className="sm mute" onClick={() => navigate({view: 'run', project: projectId, goal: goal.id})}>{t.openWork}</Button>
    </div>
    {(task.approval?.reason || task.reason) && <p className="prj-ask-p mute sm prewrap">{task.approval?.reason || task.reason}</p>}
    {!changes && <div className="mute sm">{t.approvalHint}</div>}
    {loadingChanges && <div className="mute sm" role="status">{t.loadingChanges}</div>}
    {loadError !== null && <Failed error={loadError} retry={() => void loadChanges()} />}
    {changes && <div className="stack">
      <div className="bar sm">
        <span>{t.changedFiles(changes.files.length)}</span>
        {changes.hash && <span className="mute">{t.hashLabel(changes.hash.slice(0, 8))}</span>}
      </div>
      {changes.files.length > 0 && <ul className="prj-files">
        {changes.files.map(file => <li key={file}>{file}</li>)}
      </ul>}
      {changes.diff
        ? <pre className="prj-diff"><code>{changes.diff}</code></pre>
        : <div className="mute sm">{t.noChanges}</div>}
      {changes.truncated && <div className="note sm">{t.diffTruncated}</div>}
      {!changes.hash && <div role="alert" className="err sm">{t.noHash}</div>}
      {stale && <div role="alert" className="note sm">{t.hashStale}</div>}
    </div>}
    {submitError !== null && <div role="alert" className="err sm">
      {errorText(submitError, lang)} {hashMismatch ? '' : t.retryHint}
    </div>}
    <div className="bar">
      <Button kind="sec" disabled={loadingChanges || busy} onClick={() => void loadChanges()}>
        {changes || hashMismatch ? t.reloadChanges : t.viewChanges}
      </Button>
      <span className="sp" />
      <Button kind="sec" disabled={!canDecide} onClick={() => void decide('reject')}>{t.reject}</Button>
      <Button kind="pri" disabled={!canDecide} onClick={() => void decide('approve')}>{t.approve}</Button>
    </div>
  </div>;
}

// A work is "running" while it tries to merge, so its card is taken away and comes back as a new one. What the attempt
// is doing and what the server said are kept here, for whichever card is on the screen.
type Merge = {busy: boolean; error: unknown};
const merges = new Map<string, Merge>(), watching = new Set<() => void>(), idle: Merge = {busy: false, error: null};
const watch = (listener: () => void) => {
  watching.add(listener);
  return () => void watching.delete(listener);
};
function setMerge(key: string, merge: Merge | null) {
  if (merge) merges.set(key, merge);
  else merges.delete(key);
  for (const listener of watching) listener();
}

function HoldCard({
  projectId,
  goal,
  hold,
  onChanged,
}: {
  projectId: string;
  goal: GoalView;
  hold: LandingHold;
  onChanged(): Promise<void>;
}) {
  const {api, lang, navigate} = useApp(), t = useWords(words);
  const key = `${projectId} ${goal.id}`;
  const {busy, error} = useSyncExternalStore(watch, () => merges.get(key) ?? idle);

  async function land() {
    if (busy) return;
    setMerge(key, {busy: true, error: null});
    try {
      await api.call('POST /api/projects/:id/git', {
        params: {id: projectId},
        request: {action: 'land', goal: goal.id},
      });
      setMerge(key, null);
      await onChanged();
    } catch (failure) {
      setMerge(key, {busy: false, error: failure});
    }
  }

  return <div className="ask stack" data-decision="hold">
    <div className="prj-ask-head">
      <span className="prj-tag">{t.holdTag}</span>
      <b className="prj-ask-title">{goal.text}</b>
      <span className="sp" />
      <Button className="sm mute" onClick={() => navigate({view: 'run', project: projectId, goal: goal.id})}>{t.openWork}</Button>
    </div>
    <p className="prj-ask-p mute sm prewrap">{goal.reason || t.holdDefaultReason}</p>
    {hold.files.length > 0 && <ul className="prj-files">
      {hold.files.map(file => <li key={file}>{file}</li>)}
    </ul>}
    {error !== null && <div role="alert" className="err sm">{errorText(error, lang)} {t.holdRetryHint}</div>}
    <div className="bar">
      <span className="sp" />
      <Button kind="pri" disabled={busy} onClick={() => void land()}>
        {busy ? t.merging : t.saveThenMerge}
      </Button>
    </div>
  </div>;
}
