// Our 40px of the window frame. In the desktop app it drags the window and leaves room for the Windows buttons.
import {useApp, useWords} from '../core/context.js';
import {useHistoryEnds} from '../core/history.js';
import {PRODUCT} from '../core/product.js';
import {common} from '../i18n/common.js';
import {shellWords} from '../i18n/shell.js';
import {UsageDock} from '../usage/usage-dock.js';
import {Icon} from './icons.js';

export function TitleBar({listOpen, toggle}: {listOpen: boolean; toggle(): void}) {
  const {route, navigate, projects} = useApp(), shared = useWords(common), t = useWords(shellWords), ends = useHistoryEnds();
  const label = listOpen ? t.closeList : t.openList;
  return <header className="aw-title">
    <div className="aw-brand"><Icon name="brand" /><span>{PRODUCT}</span><span className="sp" />
      <button type="button" className="aw-ib" aria-label={label} title={label + ' (Ctrl+B)'} aria-expanded={listOpen} onClick={toggle}><Icon name="panel" /></button>
    </div>
    <button type="button" className="aw-ib" aria-label={t.back} title={t.back} disabled={!ends.back} onClick={() => history.back()}><Icon name="back" /></button>
    <button type="button" className="aw-ib" aria-label={t.forward} title={t.forward} disabled={!ends.forward} onClick={() => history.forward()}><Icon name="forward" /></button>
    <nav className="aw-crumb" aria-label={t.where}>{'project' in route ? <>
      <button type="button" onClick={() => navigate({view: 'work'})}>{shared.projects}</button><span aria-hidden="true">/</span>
      {route.view === 'project' ? <b>{projects.items?.find(p => p.id === route.project)?.name}</b> : <>
        <button type="button" onClick={() => navigate({view: 'project', project: route.project})}>{projects.items?.find(p => p.id === route.project)?.name}</button>
        <span aria-hidden="true">/</span><b>{route.view === 'build' ? t.team : t.work}</b></>}
    </> : <b>{route.view === 'chat' ? shared.chat : route.view === 'settings' ? shared.settings : shared.work}</b>}</nav>
    {!listOpen && <UsageDock place="bar" />}
  </header>;
}
