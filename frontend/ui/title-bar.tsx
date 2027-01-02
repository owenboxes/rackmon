// Our 40px of the window frame. In the desktop app it drags the window and leaves room for the window buttons.
import {useApp, useWords} from '../core/context.js';
import {useHistoryEnds} from '../core/history.js';
import {PRODUCT} from '../core/product.js';
import {keys} from '../core/shortcut.js';
import {common} from '../i18n/common.js';
import {shellWords} from '../i18n/shell.js';
import {UsageDock} from '../usage/usage-dock.js';
import {Icon} from './icons.js';

/** waiting: the word to add while something behind the shut list waits for the user. */
export function TitleBar({listOpen, waiting, toggle, children}: {listOpen: boolean; waiting?: string; toggle(): void; children?: React.ReactNode}) {
  const {route, navigate, projects} = useApp(), shared = useWords(common), t = useWords(shellWords), ends = useHistoryEnds();
  const label = listOpen ? t.closeList : t.openList, spoken = waiting ? `${label} · ${waiting}` : label;
  return <header className="aw-title">
    <div className="aw-brand"><Icon name="brand" /><span>{PRODUCT}</span><span className="sp" />
      <button type="button" className="aw-ib" aria-label={spoken} title={`${spoken} (${keys('B')})`} aria-expanded={listOpen} onClick={toggle}><Icon name="panel" />{waiting && <span className="dot wait" aria-hidden="true" />}</button>
    </div>
    <button type="button" className="aw-ib" aria-label={t.back} title={t.back} disabled={!ends.back} onClick={() => history.back()}><Icon name="back" /></button>
    <button type="button" className="aw-ib" aria-label={t.forward} title={t.forward} disabled={!ends.forward} onClick={() => history.forward()}><Icon name="forward" /></button>
    <nav className="aw-crumb" aria-label={t.where}>{'project' in route ? <>
      <button type="button" onClick={() => navigate({view: 'work'})}>{shared.projects}</button><span aria-hidden="true">/</span>
      {route.view === 'project' ? <b>{projects.items?.find(p => p.id === route.project)?.name}</b> : <>
        <button type="button" onClick={() => navigate({view: 'project', project: route.project})}>{projects.items?.find(p => p.id === route.project)?.name}</button>
        <span aria-hidden="true">/</span><b>{route.view === 'build' ? t.team : t.work}</b></>}
    </> : <b>{route.view === 'chat' ? shared.chat : route.view === 'settings' ? shared.settings : route.view === 'models' ? shared.models : shared.work}</b>}</nav>
    {!listOpen && <UsageDock place="bar" />}
    {children}
  </header>;
}
