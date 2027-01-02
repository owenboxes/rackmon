// The Work home: what waits for the user, a new project right here, and what was worked on last.
import type {ProjectInfo} from '../../shared/app-api.js';
import {AI_NAMES} from '../core/auth.js';
import {useApp, useWords} from '../core/context.js';
import {statusKind} from '../core/format.js';
import {aiState, recentProjects, recentWorks, waitsForUser, type Work} from '../core/works.js';
import {common, goalWords} from '../i18n/common.js';
import {shellWords} from '../i18n/shell.js';
import {carriedText, folderLabel, goalReason} from '../project/logic.js';
import {Icon} from './icons.js';
import {Failed} from './index.js';
import {ProjectForm} from './project-form.js';
import {useWorks} from './use-works.js';

export function WorkHome() {
  const {lang, projects, navigate} = useApp(), shared = useWords(common), status = useWords(goalWords), t = useWords(shellWords);
  const works = useWorks(), list = projects.items;
  const open = (project: ProjectInfo) => navigate({view: 'project', project: project.id});
  const failed = projects.error !== undefined && <Failed error={projects.error} retry={() => void projects.reload()} />;
  // Text from /work that no project has taken yet.
  const waitingText = carriedText();
  const carried = waitingText && <div role="status" className="note sm">{t.carried}<div className="prewrap">{waitingText}</div></div>;
  if (!list) return <>{failed || <div className="mute">{shared.loading}</div>}</>;
  if (!list.length) return <div className="aw-home aw-first">{failed}
    <div><h1>{t.asking}</h1><p className="mute">{t.askingHint}</p></div>
    {carried}
    <ProjectForm done={open} />
    <Connections />
  </div>;

  const name = (id: string) => list.find(p => p.id === id)?.name ?? '';
  const all = works.data?.works ?? [], waiting = all.filter(w => waitsForUser(w.goal));
  const recent = recentWorks(all.filter(w => !waitsForUser(w.goal)));
  const row = ({project, goal}: Work, waits: boolean) => {
    const reason = waits ? goalReason(goal, status[goal.status], lang) : null;
    // A waiting work is answered on its project's screen; the others open their graph.
    return <button type="button" key={project + goal.id} className={waits ? 'aw-ask' : 'aw-jb'} title={goal.text}
      onClick={() => navigate(waits ? {view: 'project', project} : {view: 'run', project, goal: goal.id})}>
      <span className={'dot ' + (waits ? 'wait' : statusKind(goal.status))} aria-hidden="true" />
      <span className="grow"><span>{goal.text}</span><small>{[name(project), reason].filter(Boolean).join(' · ')}</small></span>
      <span className="mute sm">{status[goal.status]}</span>
    </button>;
  };
  return <div className="aw-home">
    <h1 className="hidden-text">{shared.work}</h1>
    {failed}
    {carried}
    {works.data?.failed.map(id => <div key={id} role="alert" className="failed"><span className="err">{t.unread(name(id))}</span>
      <button type="button" className="sec" onClick={() => void works.reload()}>{shared.retry}</button></div>)}
    {waiting.length > 0 && <section><h2>{t.waiting}</h2>{waiting.map(w => row(w, true))}</section>}
    <section><h2>{t.newProject}</h2><ProjectForm done={open} /></section>
    {recent.length > 0 && <section><h2>{t.recentWorks}</h2>{recent.map(w => row(w, false))}</section>}
    <section><h2>{t.recentProjects}</h2>{recentProjects(list, all).map(p =>
      <button type="button" key={p.id} className="aw-jb" title={p.rootCwd} onClick={() => open(p)}>
        <Icon name="folder" /><span className="grow"><span>{p.name}</span><small>{folderLabel(p.rootCwd)}</small></span>
      </button>)}</section>
  </div>;
}

/** The real sign-in state of each AI: nothing is called connected before it says so. */
function Connections() {
  const {snapshot, auth} = useApp(), t = useWords(shellWords);
  return <ul className="aw-ais" aria-label={t.ais}>{snapshot?.providers.map(p => {
    const state = aiState(p.available, auth.status[p.id]);
    return <li key={p.id} data-connection={p.id}>
      <span className={'dot ' + (state === 'connected' ? 'ok' : state === 'signedOut' ? 'wait' : '')} aria-hidden="true" />{AI_NAMES[p.id]} {t[state]}</li>;
  })}</ul>;
}
