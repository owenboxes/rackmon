// Card below the last Chat answer offering to carry the suggested goal into Work (D-080).
import {useEffect, useRef, useState} from 'react';
import type {WorkHint} from '../../shared/work-hint.js';
import {useApp, useWords} from '../core/context.js';
import {readPref, writePref} from '../core/prefs.js';
import {common} from '../i18n/common.js';
import {carry} from '../project/logic.js';
import {useToWork} from '../ui/command-box.js';
import {Button} from '../ui/index.js';
import {words} from './words.js';

const PREF_KEY = 'work-hint-min';
const MAX_MINIMIZED = 100;

function readMinimized(): string[] {
  const raw = readPref(PREF_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128).slice(-MAX_MINIMIZED)
      : [];
  } catch {
    return [];
  }
}

export function isWorkHintMinimized(conversationId: string | undefined): boolean {
  return !!conversationId && readMinimized().includes(conversationId);
}

export function minimizeWorkHint(conversationId: string): void {
  const list = readMinimized().filter(id => id !== conversationId);
  list.push(conversationId);
  writePref(PREF_KEY, JSON.stringify(list.slice(-MAX_MINIMIZED)));
}

export function WorkHintCard({hint, conversationId}: {hint: WorkHint; conversationId: string | undefined}) {
  const {navigate, projects} = useApp(), t = useWords(words), shared = useWords(common);
  const toWork = useToWork();
  const [localMin, setLocalMin] = useState(false);
  const [picking, setPicking] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  const prevId = useRef(conversationId);
  // Reset inline picker when moving to another chat or receiving a newer hint.
  useEffect(() => {setPicking(false);}, [conversationId, hint.goal, hint.reason]);
  // Persist the minimized choice once a new conversation receives its ID; reset local override on chat switch.
  useEffect(() => {
    if (localMin && conversationId) minimizeWorkHint(conversationId);
    if (prevId.current !== undefined && prevId.current !== conversationId) setLocalMin(false);
    prevId.current = conversationId;
  }, [localMin, conversationId]);

  const minimized = localMin || isWorkHintMinimized(conversationId);
  const list = projects.items ?? [];

  function continueInWork() {
    if (list.length >= 2) {
      setPicking(open => !open);
      return;
    }
    if (list.length === 1) {
      carry(hint.goal);
      navigate({view: 'project', project: list[0]!.id});
      return;
    }
    toWork(hint.goal);
  }

  function pickProject(projectId: string) {
    setPicking(false);
    carry(hint.goal);
    navigate({view: 'project', project: projectId});
  }

  function explainOnly() {
    setPicking(false);
    setLocalMin(true);
    if (conversationId) minimizeWorkHint(conversationId);
  }

  const picker = picking && list.length >= 2 && (
    <div className="work-hint-pick" role="group" aria-label={t.workHintPickProject}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          setPicking(false);
          trigger.current?.focus();
        }
      }}>
      <div className="mute sm">{t.workHintPickProject}</div>
      <div className="work-hint-projects">
        {list.map(project => <button key={project.id} type="button" className="sec" onClick={() => pickProject(project.id)}>
          {project.name}
        </button>)}
        <Button onClick={() => {setPicking(false); trigger.current?.focus();}}>{shared.cancel}</Button>
      </div>
    </div>
  );

  if (minimized) {
    return <div className="work-hint-min-wrap" role="region" aria-label={t.workHintTitle}>
      <div className="work-hint-min sm mute">
        <span>{t.workHintMinimized}</span>
        <button ref={trigger} type="button" className="work-hint-link"
          aria-expanded={list.length >= 2 ? picking : undefined} onClick={continueInWork}>
          {t.workHintGo}
        </button>
      </div>
      {picker}
    </div>;
  }

  return <section className="work-hint" aria-label={t.workHintTitle}>
    <div className="work-hint-title">{t.workHintTitle}</div>
    <div className="mute sm prewrap">{hint.reason}</div>
    <div className="sm prewrap"><span className="mute">{t.workHintGoal}: </span>{hint.goal}</div>
    <div className="bar">
      <button ref={trigger} type="button" className="pri"
        aria-expanded={list.length >= 2 ? picking : undefined} onClick={continueInWork}>
        {t.workHintGo}
      </button>
      <Button kind="sec" onClick={explainOnly}>{t.workHintExplainOnly}</Button>
    </div>
    {picker}
  </section>;
}
