// Making a project from a folder: the card on the Work home and the "new project" dialog are this one form.
import {useState, type FormEvent} from 'react';
import type {ProjectInfo} from '../../shared/app-api.js';
import {ApiFailure, errorText} from '../core/client.js';
import {useApp, useWords} from '../core/context.js';
import {folderBridge} from '../core/desktop.js';
import {projectAt} from '../core/works.js';
import {common} from '../i18n/common.js';
import {shellWords} from '../i18n/shell.js';
import {folderLabel} from '../project/logic.js';
import {Icon} from './icons.js';
import {Button, FolderButton} from './index.js';

/** done gets the project to open: the new one, or the one that already has the folder. */
export function ProjectForm({dialog, done, cancel}: {dialog?: boolean; done(project: ProjectInfo): void; cancel?(): void}) {
  const {api, lang, projects} = useApp(), shared = useWords(common), t = useWords(shellWords);
  const [folder, setFolder] = useState(''), [edited, setEdited] = useState<string | null>(null), [manual, setManual] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState<unknown>(null);
  const bridge = !!folderBridge(), typing = !bridge || manual, path = folder.trim(), chosen = !!path;
  const name = edited ?? (chosen ? folderLabel(path).slice(0, 80) : '');
  const existing = chosen ? projectAt(projects.items ?? [], path) : undefined;
  const details = !existing && (dialog || chosen);
  const choose = (next: string) => {setFolder(next); setError(null);};

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || existing || !chosen || !name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const made = await api.call('POST /api/projects', {request: {name, rootCwd: path}});
      await projects.reload();
      done(made);
    } catch (failure) {
      setError(failure);
      // The folder may have become a project elsewhere: the list then says so.
      await projects.reload();
    } finally {setBusy(false);}
  }
  return <form className={'stack' + (dialog ? '' : ' aw-make')} onSubmit={submit}
    onKeyDown={event => {if (cancel && event.key === 'Escape') {event.preventDefault(); event.stopPropagation(); cancel();}}}>
    <div className="aw-make-head">
      <Icon name="folder" />
      <div className="grow"><b>{t.folderTitle}</b><div className="mute sm">{shared.worktreeNote}</div></div>
      <FolderButton kind={chosen ? 'sec' : 'pri'} start={path} picked={choose} failed={() => setManual(true)} />
    </div>
    {typing && <label>{dialog ? shared.folder : t.folderPath}
      <input autoFocus={dialog} value={folder} spellCheck={false} onChange={event => choose(event.target.value)} /></label>}
    {typing && <span className="mute sm">{shared.folderHint}</span>}
    {!typing && chosen && <div className="aw-path">{folder}</div>}
    {existing && <div className="aw-already" role="status"><span className="grow">{t.already(existing.name)}</span>
      <Button kind="pri" onClick={() => done(existing)}>{t.open(existing.name)}</Button></div>}
    {details && <label>{dialog ? shared.name : t.projectName}
      <input maxLength={80} value={name} onChange={event => setEdited(event.target.value)} /></label>}
    {error !== null && !existing && <div role="alert" className="err sm">{errorText(error, lang)}
      {error instanceof ApiFailure && error.code === 'INVALID' && <> {t.checkFolder}</>}</div>}
    {(cancel || details) && <div className="bar"><span className="sp" />
      {cancel && <Button onClick={cancel}>{shared.cancel}</Button>}
      {details && <button type="submit" className="pri" disabled={busy || !chosen || !name.trim()}>{shared.create}</button>}</div>}
  </form>;
}
