// The Work side of the left list: pinned and other projects, with the works of the open one.
import {useState} from 'react';
import type {ProjectInfo, ProjectPatch} from '../shared/app-api.js';
import {useApp, useResource, useWords} from './core/context.js';
import {statusKind} from './core/format.js';
import {common, goalWords} from './i18n/common.js';
import {folderLabel} from './project/logic.js';
import {Button, Empty, Failed, FolderButton, Form, InlineName, Modal, RowMenu} from './ui/index.js';

export function WorkList() {
  const {api, route, navigate} = useApp(), shared = useWords(common), status = useWords(goalWords);
  const open = 'project' in route ? route.project : '';
  const projects = useResource('projects', async () => (await api.call('GET /api/projects')).projects,
    event => event.type === 'project' || event.type === 'org');
  const goals = useResource('goals:' + open,
    async () => open ? (await api.call('GET /api/projects/:id/goals', {params: {id: open}})).goals : [],
    event => event.type === 'goal' && event.project === open);
  const [renaming, setRenaming] = useState<string | null>(null), [adding, setAdding] = useState(false), [error, setError] = useState<unknown>(null);
  async function patch(id: string, request: ProjectPatch) {
    await api.call('PATCH /api/projects/:id', {params: {id}, request});
    await projects.reload();
  }
  const row = (p: ProjectInfo) => renaming === p.id
    ? <InlineName key={p.id} label={shared.name} value={p.name} save={name => patch(p.id, {name})} onClose={() => setRenaming(null)} />
    : <RowMenu key={p.id} name={p.name} current={open === p.id && route.view !== 'run'} open={() => navigate({view: 'project', project: p.id})}
        actions={[{label: p.pinned ? shared.unpin : shared.pin,
          run: () => {setError(null); patch(p.id, {pinned: !p.pinned}).catch(setError);}},
          {label: shared.rename, run: () => setRenaming(p.id)}]}>
        {open === p.id && <>
          {goals.error !== undefined && <Failed error={goals.error} retry={() => void goals.reload()} />}
          {goals.data?.map(g => <button type="button" key={g.id} className={'nest' + (route.view === 'run' && route.goal === g.id ? ' cur' : '')}
            title={`${g.text} · ${status[g.status]}`} onClick={() => navigate({view: 'run', project: p.id, goal: g.id})}>
            <span className={'dot ' + statusKind(g.status)} aria-hidden="true" />{g.text}<span className="hidden-text"> {status[g.status]}</span></button>)}
        </>}
      </RowMenu>;
  return <>
    <Button onClick={() => setAdding(true)}>{shared.newProject}</Button>
    {projects.error !== undefined && <Failed error={projects.error} retry={() => void projects.reload()} />}
    {error !== null && <Failed error={error} />}
    {([[shared.pinned, true], [shared.projects, false]] as const).map(([title, pinned]) => {
      const list = projects.data?.filter(p => p.pinned === pinned) ?? [];
      return list.length > 0 && <div key={title} className="group"><h4>{title}</h4>{list.map(row)}</div>;
    })}
    {projects.data?.length === 0 && <Empty>{shared.noProjects}</Empty>}
    {adding && <NewProject onClose={() => setAdding(false)} onMade={async made => {
      await projects.reload();
      navigate({view: 'project', project: made.id});
    }} />}
  </>;
}

function NewProject({onClose, onMade}: {onClose(): void; onMade(project: ProjectInfo): Promise<void>}) {
  const {api} = useApp(), shared = useWords(common);
  const [name, setName] = useState(''), [folder, setFolder] = useState('');
  return <Modal title={shared.newProject.replace('+ ', '')} onClose={onClose}>
    <Form label={shared.create} disabled={!name.trim() || !folder.trim()} onCancel={onClose} onDone={onClose}
      submit={async () => onMade(await api.call('POST /api/projects', {request: {name, rootCwd: folder.trim()}}))}>
      <label>{shared.folder}<input autoFocus value={folder} spellCheck={false} onChange={event => setFolder(event.target.value)} /></label>
      <FolderButton start={folder.trim()} picked={path => {
        setFolder(path);
        setName(typed => typed.trim() ? typed : folderLabel(path).slice(0, 80));
      }} />
      <span className="mute sm">{shared.folderHint}</span>
      <label>{shared.name}<input maxLength={80} value={name} onChange={event => setName(event.target.value)} /></label>
      <span className="mute sm">{shared.worktreeNote}</span>
    </Form>
  </Modal>;
}
