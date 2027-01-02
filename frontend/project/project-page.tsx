// Project screen: start works, answer pending decisions, browse works, and edit project/team settings in place.
import {useEffect, useRef, useState} from 'react';
import type {OrgView} from '../../shared/app-api.js';
import {errorText} from '../core/client.js';
import {useApp, useLoad, useResource, useWords} from '../core/context.js';
import {statusKind} from '../core/format.js';
import {common, goalWords} from '../i18n/common.js';
import {CommandTextarea, useCommandBox} from '../ui/command-box.js';
import {Button, Confirm, Empty, Failed, Status} from '../ui/index.js';
import {Decisions} from './decisions.js';
import {canStartGoal, carriedText, folderLabel, goalProgress, goalReason, pendingDecisions, takeCarried, topModelLabel} from './logic.js';
import {ProjectSidebar} from './sidebar.js';
import {words} from './words.js';

// Unsent composer text stays per project when switching screens.
const drafts = new Map<string, string>();

export function ProjectPage({projectId}: {projectId: string}) {
  const {api, lang, navigate} = useApp(), t = useWords(words), shared = useWords(common), statusLabels = useWords(goalWords);

  const projects = useResource(
    'projects',
    async () => (await api.call('GET /api/projects')).projects,
    event => event.type === 'project' || event.type === 'org',
  );
  const latestOrg = useRef<OrgView | undefined>(undefined);
  const org = useResource(
    'org:' + projectId,
    async () => {
      const data = await api.call('GET /api/projects/:id/org', {params: {id: projectId}});
      latestOrg.current = data;
      return data;
    },
    event => event.type === 'org' && event.project === projectId,
  );
  const goals = useResource(
    'goals:' + projectId,
    async () => (await api.call('GET /api/projects/:id/goals', {params: {id: projectId}})).goals,
    event => event.type === 'goal' && event.project === projectId,
  );
  const roi = useResource(
    'roi:' + projectId,
    () => api.call('GET /api/projects/:id/roi', {params: {id: projectId}, request: {}}),
    event => event.type === 'goal' && event.project === projectId,
  );
  const models = useLoad('models', () => api.call('GET /api/workplace/model-settings'));

  const [draft, setDraft] = useState(() => drafts.get(projectId) ?? '');
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [confirmGit, setConfirmGit] = useState(false);
  const [notice, setNotice] = useState('');

  const project = projects.data?.find(p => p.id === projectId);
  const found = !!project && !projects.loading;
  const box = useCommandBox({place: 'work', can: ['team'], shown: found, room: 880, draft, setDraft: typeDraft,
    run: () => navigate({view: 'build', project: projectId})});
  // What /work carried over from Chat goes under what is already written here. Nothing is started.
  useEffect(() => {
    if (!found || !carriedText()) return;
    const old = drafts.get(projectId), text = takeCarried();
    typeDraft(old ? `${old}\n${text}` : text);
    box.area.current?.focus();
  }, [found]);

  if (projects.loading) {
    return <section data-screen="project" data-project={projectId} className="mute sm" role="status">{shared.loading}</section>;
  }
  if (projects.error !== undefined && !project) {
    return <section data-screen="project" data-project={projectId}>
      <Failed error={projects.error} retry={() => void projects.reload()} />
    </section>;
  }
  if (!project) {
    return <section data-screen="project" data-project={projectId}>
      <div role="alert" className="err">{t.notFound}</div>
    </section>;
  }

  const orgDoc = org.data?.org ?? null;
  const gate = canStartGoal(project, orgDoc);
  const canStart = gate.ok && Boolean(draft.trim()) && !starting;
  const topModel = topModelLabel(orgDoc, models.data, t.cliDefault);
  const decisions = pendingDecisions(goals.data ?? []);
  const notGit = project.git.state === 'none' || project.git.state === 'empty';
  const dirty = project.git.state === 'ready' && project.git.dirty;

  function typeDraft(value: string) {
    drafts.set(projectId, value);
    setDraft(value);
  }

  async function startWork() {
    // A "/" command is never given to the team.
    if (box.take(draft) || !canStart || !orgDoc?.tenants[0]) return;
    const text = draft.trim();
    setStarting(true);
    setStartError(null);
    setNotice('');
    try {
      await api.call('POST /api/projects/:id/goals', {
        params: {id: projectId},
        request: {
          tenant: orgDoc.tenants[0].id,
          text,
          ...(project!.check?.length ? {check: project!.check} : {}),
        },
      });
      setDraft(now => {
        if (now.trim() === text) {drafts.delete(projectId); return '';}
        return now;
      });
      await goals.reload();
    } catch (failure) {
      setStartError(`${errorText(failure, lang)} ${t.retryHint}`);
    } finally {
      setStarting(false);
    }
  }

  async function initGit() {
    await api.call('POST /api/projects/:id/git', {params: {id: projectId}, request: {action: 'init'}});
    await projects.reload();
  }

  async function refreshAfterDecision() {
    await Promise.all([goals.reload(), projects.reload(), roi.reload()]);
  }

  return <section data-screen="project" data-project={projectId}>
    <h1 className="prj-title">{project.name}</h1>

    <div className="prj-cols">
      <div>
        <div className="prj-comp">
          <CommandTextarea
            box={box}
            rows={3}
            aria-label={t.newWork}
            placeholder={t.workPlaceholder(project.name)}
            value={draft}
            onChange={event => typeDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void startWork();
              }
            }}
          />
          <div className="prj-comp-foot">
            <span className="mute sm prj-comp-folder" title={project.rootCwd}>{t.folderInline(folderLabel(project.rootCwd))}</span>
            <span className="sp" />
            {topModel && <span className="mute sm">{topModel}</span>}
            <Button kind="pri" disabled={!canStart} onClick={() => void startWork()}>
              {starting ? t.starting : t.start}
            </Button>
          </div>
        </div>

        {startError && <div role="alert" className="err sm prj-note-row">{startError}</div>}

        <Decisions projectId={projectId} items={decisions} onChanged={refreshAfterDecision} />

        {project.git.state === 'missing' && (
          <div role="alert" className="prj-banner prj-bad sm">
            <span>{t.missingFolderBanner}</span>
          </div>
        )}

        {project.git.state !== 'missing' && (!orgDoc || project.team.teams === 0) && !org.loading && (
          <div className="prj-banner prj-warn sm">
            <span>{t.noTeamBanner}</span>
            <div className="bar">
              <Button kind="pri" onClick={() => navigate({view: 'build', project: projectId})}>{t.setupTeam}</Button>
            </div>
          </div>
        )}

        {notGit && (
          <div className="prj-banner prj-warn sm">
            <span>{project.git.state === 'empty' ? t.emptyGitBanner : t.notGitBanner}</span>
            <div className="bar">
              <Button kind="sec" onClick={() => setConfirmGit(true)}>{t.initGit}</Button>
            </div>
          </div>
        )}

        {dirty && <div role="status" className="note sm prj-note-row">{t.dirtyBanner}</div>}

        <div className="sect">
          <h2>{t.works}</h2>
          {goals.error !== undefined && <Failed error={goals.error} retry={() => void goals.reload()} />}
          {goals.loading && <div className="mute sm" role="status">{shared.loading}</div>}
          <div className="list">
            {goals.data && goals.data.length === 0 && <Empty>{t.noWorks}</Empty>}
            {goals.data?.map(g => {
              const progress = goalProgress(g);
              const label = statusLabels[g.status];
              const reason = goalReason(g, label, lang) ?? (g.status === 'unchecked' ? t.uncheckedHint : null);
              return <button
                type="button"
                key={g.id}
                className="prj-rowb"
                onClick={() => navigate({view: 'run', project: projectId, goal: g.id})}
              >
                <span className="grow">
                  <span className="prj-wname" title={g.text}>{g.text}</span>
                  {progress && (
                    <span className={statusKind(g.status) === 'work' ? 'prog work' : 'prog'} style={{display: 'block'}} aria-hidden="true">
                      <i style={{width: `${progress.percent}%`}} />
                    </span>
                  )}
                  {reason && (
                    <span
                      className={`${g.status === 'failed' ? 'err prj-reason-wrap' : 'mute prj-reason'} sm`}
                      title={reason}
                    >{reason}</span>
                  )}
                </span>
                {progress && <span className="mute sm">{progress.done}/{progress.total}</span>}
                <Status kind={statusKind(g.status)}>{label}</Status>
              </button>;
            })}
          </div>
        </div>
      </div>

      <ProjectSidebar
        project={project}
        orgView={org.data}
        orgError={org.error}
        roi={roi.data}
        roiError={roi.error}
        roiLoading={roi.loading}
        onReloadProject={projects.reload}
        onReloadOrg={async () => {await Promise.all([org.reload(), projects.reload()]); return latestOrg.current;}}
        onReloadRoi={roi.reload}
        onSaved={setNotice}
      />
    </div>

    {notice && <div role="status" className="mute sm prj-note-row">{notice}</div>}

    {confirmGit && (
      <Confirm
        title={t.initGitTitle}
        body={t.initGitBody(project.rootCwd)}
        action={t.initGit}
        run={initGit}
        onClose={() => setConfirmGit(false)}
      />
    )}
  </section>;
}
