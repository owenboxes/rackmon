// The frame: the title bar, the left list with settings at the bottom, and the screen the address names.
import {useCallback, useEffect, useId, useRef, useState, type MouseEvent} from 'react';
import type {AppEvent} from '../shared/app-api.js';
import type {RuntimeSnapshot} from '../shared/workplace.js';
import {Chat} from './chat/chat.js';
import {useConversations} from './chat/data.js';
import {ChatList} from './chat/list.js';
import {waitingChats} from './chat/logic.js';
import {useAuth} from './core/auth.js';
import {createClient} from './core/client.js';
import {AppContext, useLoad, type App} from './core/context.js';
import {inDesktop, tellTheme} from './core/desktop.js';
import {watchEvents, watchWorkplace} from './core/live.js';
import {applyLook, readPref, startLang, startTheme, writePref} from './core/prefs.js';
import {PRODUCT} from './core/product.js';
import {parseRoute, routeHash, type Route} from './core/route.js';
import {common, goalWords} from './i18n/common.js';
import {dict} from './i18n/dict.js';
import {ProjectPage} from './project/project-page.js';
import {ModelsPage} from './models/models-page.js';
import {RunPage} from './run/run-page.js';
import {AgentUpdateAsk} from './settings/agent-update-card.js';
import {Settings} from './settings/settings.js';
import {UpdateNotice, UpdateToast} from './settings/updates.js';
import {TeamPage} from './team/team-page.js';
import {CommandPanel, CommandToggle, useCommandPanel} from './ui/command-panel.js';
import {Icon} from './ui/icons.js';
import {Waiting} from './ui/index.js';
import {Search} from './ui/search.js';
import {TitleBar} from './ui/title-bar.js';
import {UsageDock} from './usage/usage-dock.js';
import {WorkHome} from './ui/work-home.js';
import {WorkList} from './work-list.js';

const api = createClient();
const section = (route: Route) => route.view === 'chat' ? 'chat' : route.view === 'settings' || route.view === 'models' ? null : 'work';
const PHONE_MEDIA = '(max-width: 779px), (max-height: 500px)';
const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

const phoneWords = dict({
  menu: '메뉴', openMenu: '목록 열기', closeMenu: '목록 닫기',
  backToGraph: '흐름으로 돌아가기', agentPanel: '선택한 세션',
}, {
  menu: 'Menu', openMenu: 'Open menu', closeMenu: 'Close menu',
  backToGraph: 'Back to flow', agentPanel: 'Selected session',
});

// A narrow desktop window keeps the desktop frame.
function usePhone() {
  const [phone, setPhone] = useState(() => !inDesktop() && typeof matchMedia === 'function' && matchMedia(PHONE_MEDIA).matches);
  useEffect(() => {
    if (inDesktop() || typeof matchMedia !== 'function') return;
    const query = matchMedia(PHONE_MEDIA);
    const update = () => setPhone(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return phone;
}

export function Root() {
  const [lang, setLang] = useState(startLang), [theme, setTheme] = useState(startTheme);
  const [route, setRoute] = useState(() => parseRoute(location.hash));
  const [snapshot, setSnapshot] = useState<RuntimeSnapshot | null>(null), [connected, setConnected] = useState(true);
  const [thread, setThread] = useState(() => ({turn: 0, conversation: route.view === 'chat' ? route.conversation : undefined}));
  const phone = usePhone();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [listOpen, setListOpen] = useState(() => readPref('list') !== 'closed'), [searching, setSearching] = useState(false);
  const toggleList = useCallback(() => setListOpen(open => {writePref('list', open ? 'closed' : 'open'); return !open;}), []);
  const [sheetOpen, setSheetOpen] = useState(false), [hasPanelContent, setHasPanelContent] = useState(false);
  const drawerId = useId();
  const menuBtnRef = useRef<HTMLButtonElement>(null), drawerCloseRef = useRef<HTMLButtonElement>(null), drawerRef = useRef<HTMLElement>(null);
  const drawerWasOpen = useRef(false);
  const mainRef = useRef<HTMLElement>(null), sheetBackRef = useRef<HTMLButtonElement>(null);
  const sheetTriggerRef = useRef<HTMLElement | null>(null), sheetWasOpen = useRef(false);
  const listeners = useRef(new Set<(event: AppEvent | null) => void>());
  const lastList = useRef<'chat' | 'work'>(section(route) ?? 'chat'), lastProject = useRef<Route>({view: 'work'});

  const go = useCallback((next: Route, replace = false, keepDrawer = false) => {
    const hash = routeHash(next);
    if (replace) history.replaceState(null, '', hash); else if (location.hash !== hash) history.pushState(null, '', hash);
    setRoute(next);
    if (!replace && !keepDrawer) setDrawerOpen(false);
  }, []);
  const navigate = useCallback((next: Route, replace = false) => go(next, replace, false), [go]);
  const subscribe = useCallback((listener: (event: AppEvent | null) => void) => {
    listeners.current.add(listener);
    return () => {listeners.current.delete(listener);};
  }, []);
  useEffect(() => {
    const read = () => setRoute(parseRoute(location.hash));
    addEventListener('popstate', read);
    addEventListener('hashchange', read);
    return () => {removeEventListener('popstate', read); removeEventListener('hashchange', read);};
  }, []);
  useEffect(() => watchEvents(event => {for (const listener of listeners.current) listener(event);}), []);
  useEffect(() => watchWorkplace(api, setSnapshot, setConnected), []);
  useEffect(() => applyLook(lang, theme), [lang, theme]);
  useEffect(() => tellTheme(theme), [theme]);

  // Ctrl+K searches, Ctrl+B closes and opens the list. By key position, so they work with Korean input on.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || document.querySelector('dialog[open]:not(.aw-find)')) return;
      if (event.code === 'KeyK') {event.preventDefault(); setSearching(open => !open);}
      else if (event.code === 'KeyB' && !phone) {event.preventDefault(); toggleList();}
    };
    addEventListener('keydown', onKeyDown);
    return () => removeEventListener('keydown', onKeyDown);
  }, [phone, toggleList]);

  // Reset phone overlays when leaving phone layout or switching works.
  const runKey = route.view === 'run' ? `${route.project}:${route.goal}` : '';
  useEffect(() => {
    if (!phone) setDrawerOpen(false);
    setSheetOpen(false);
    setHasPanelContent(false);
  }, [phone, runKey]);

  // Drawer focus: enters on open, returns to menu button on close.
  useEffect(() => {
    if (!phone) {drawerWasOpen.current = false; return;}
    if (drawerOpen) {
      drawerWasOpen.current = true;
      drawerCloseRef.current?.focus();
    } else if (drawerWasOpen.current) {
      drawerWasOpen.current = false;
      menuBtnRef.current?.focus();
    }
  }, [drawerOpen, phone]);

  // Drawer keyboard handling: Escape closes (unless a modal/menu handled it), Tab stays inside.
  useEffect(() => {
    if (!phone || !drawerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (event.defaultPrevented || document.querySelector('dialog[open]')) return;
        event.preventDefault();
        setDrawerOpen(false);
      } else if (event.key === 'Tab' && drawerRef.current && !document.querySelector('dialog[open]')) {
        const focusables = [...drawerRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el => el.offsetParent !== null);
        if (!focusables.length) return;
        const first = focusables[0]!, last = focusables[focusables.length - 1]!;
        if (event.shiftKey && (document.activeElement === first || !drawerRef.current.contains(document.activeElement))) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    addEventListener('keydown', onKeyDown);
    return () => removeEventListener('keydown', onKeyDown);
  }, [phone, drawerOpen]);

  // Watch the work-graph detail panel so the phone overlay tracks picked agents without editing RunPage.
  useEffect(() => {
    if (!phone || route.view !== 'run' || !mainRef.current) return;
    const main = mainRef.current;
    const sync = () => {
      const has = !!main.querySelector('.rn-panel h2');
      setHasPanelContent(has);
      if (!has) setSheetOpen(false);
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(main, {childList: true, subtree: true});
    return () => observer.disconnect();
  }, [phone, route.view, runKey]);

  const sheetActive = phone && route.view === 'run' && sheetOpen && hasPanelContent;
  useEffect(() => {
    if (!phone) {sheetWasOpen.current = false; return;}
    if (sheetActive) {
      sheetWasOpen.current = true;
      sheetBackRef.current?.focus();
    } else if (sheetWasOpen.current) {
      sheetWasOpen.current = false;
      if (sheetTriggerRef.current?.isConnected) sheetTriggerRef.current.focus();
    }
  }, [sheetActive, phone]);

  useEffect(() => {
    if (!sheetActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open]')) {
        event.preventDefault();
        setSheetOpen(false);
      }
    };
    addEventListener('keydown', onKeyDown);
    return () => removeEventListener('keydown', onKeyDown);
  }, [sheetActive]);

  function handleMainClick(event: MouseEvent<HTMLElement>) {
    if (!phone || route.view !== 'run') return;
    const trigger = (event.target as HTMLElement | null)?.closest<HTMLElement>('.rn-node, .rn-waiting button');
    if (trigger) {
      sheetTriggerRef.current = trigger;
      setSheetOpen(true);
    }
  }

  // Another saved chat in the address opens a fresh chat view.
  if (route.view === 'chat' && route.conversation !== thread.conversation) setThread({turn: thread.turn + 1, conversation: route.conversation});
  const list = section(route) ?? lastList.current;
  lastList.current = list;
  if (route.view === 'project' || route.view === 'build' || route.view === 'run' || route.view === 'work') lastProject.current = route;

  const auth = useAuth(api, snapshot?.providers), chats = useConversations(api, snapshot), projects = useProjects(subscribe);
  const panel = useCommandPanel(phone ? null : listOpen ? 248 : 0, routeHash(route));
  const app: App = {api, lang, theme, route, navigate, lastWork: lastProject.current, snapshot, auth, chats, projects, subscribe,
    openSearch: () => {setDrawerOpen(false); setSearching(true);},
    setLang: value => {writePref('lang', value); setLang(value);},
    setTheme: value => {writePref('theme', value); setTheme(value);},
    newChat: () => {setThread(old => ({turn: old.turn + 1, conversation: undefined})); navigate({view: 'chat'});},
    adoptChat: conversation => {
      setThread(old => ({...old, conversation}));
      if (route.view === 'chat') go({view: 'chat', conversation}, true, true);
    }};
  const words = common[lang], pw = phoneWords[lang];
  const barTitle = route.view === 'chat' ? words.chat : route.view === 'settings' ? words.settings : route.view === 'models' ? words.models : words.work;
  // A question in the chat on screen is already in sight; one anywhere else is marked on the way to it.
  const needsYou = goalWords[lang]['needs-user'];
  const waiting = waitingChats(snapshot).some(d => route.view !== 'chat' || d.conversationId !== route.conversation);
  return <AppContext.Provider value={app}>
    <div className="aw" data-list={!phone && !listOpen ? 'closed' : undefined} data-commands={panel.open && !panel.narrow ? '' : undefined}
      data-sheet={sheetActive ? 'open' : phone && route.view === 'run' ? 'closed' : undefined}>
      {!phone && <TitleBar listOpen={listOpen} waiting={waiting && !listOpen ? needsYou : undefined} toggle={toggleList}><CommandToggle panel={panel} /></TitleBar>}
      {phone && <header className="aw-bar">
        <button type="button" ref={menuBtnRef} className="aw-menu" aria-expanded={drawerOpen} aria-controls={drawerId}
          aria-label={waiting ? `${pw.openMenu} · ${needsYou}` : pw.openMenu} onClick={() => setDrawerOpen(true)}>
          <span aria-hidden="true">☰</span><span>{pw.menu}</span>{waiting && <span className="dot wait" aria-hidden="true" />}
        </button>
        <span className="aw-bar-title">{barTitle}</span>
        <CommandToggle panel={panel} />
      </header>}
      {phone && drawerOpen && <div className="aw-backdrop" aria-hidden="true" onClick={() => setDrawerOpen(false)} />}
      <nav id={drawerId} ref={drawerRef} className={'side' + (phone ? ' aw-drawer' : '') + (drawerOpen ? ' open' : '')}
        hidden={phone ? !drawerOpen : !listOpen} aria-label={phone ? pw.menu : undefined}>
        {phone && <div className="aw-drawer-head">
          <b>{PRODUCT}</b>
          <button type="button" ref={drawerCloseRef} className="aw-drawer-close" aria-label={pw.closeMenu}
            onClick={() => setDrawerOpen(false)}>✕</button>
        </div>}
        <div className="tabs">
          <button type="button" aria-current={section(route) === 'chat' ? 'page' : undefined}
            onClick={() => go({view: 'chat', conversation: thread.conversation}, false, phone)}>{words.chat}{waiting && <Waiting word={needsYou} />}</button>
          <button type="button" aria-current={section(route) === 'work' ? 'page' : undefined}
            onClick={() => go(section(route) === 'work' ? {view: 'work'} : lastProject.current, false, phone)}>{words.work}</button>
        </div>
        <div className="aw-list">{list === 'chat' ? <ChatList /> : <WorkList />}</div>
        <UpdateNotice open={() => navigate({view: 'settings'})} />
        {/* Mounted only where it can be seen: the title bar has its own while the list is shut. */}
        {(phone ? drawerOpen : listOpen) && <UsageDock place="list" />}
        <button type="button" className={'aw-models-nav' + (route.view === 'models' ? ' cur' : '')} aria-current={route.view === 'models' ? 'page' : undefined}
          onClick={() => navigate({view: 'models'})}><Icon name="models" /><span>{words.models}</span></button>
        <button type="button" className={'end' + (route.view === 'settings' ? ' cur' : '')} aria-current={route.view === 'settings' ? 'page' : undefined}
          onClick={() => navigate({view: 'settings'})}><Icon name="settings" /><span>{words.settings}</span></button>
      </nav>
      {sheetActive && <div className="aw-sheet-bar" role="region" aria-label={pw.agentPanel}>
        <button type="button" ref={sheetBackRef} className="aw-sheet-back" onClick={() => setSheetOpen(false)}>
          <span aria-hidden="true">←</span><span>{pw.backToGraph}</span>
        </button>
        <CommandToggle panel={panel} />
      </div>}
      <main ref={mainRef} className="main" onClick={handleMainClick}>
        {!connected && <div role="status" className="note sm">{words.reconnecting}</div>}
        {/* Chat stays mounted so what was typed and the open run are kept while other screens show. */}
        <div className="aw-chat-wrap" hidden={route.view !== 'chat'}>
          {route.view === 'chat' && <AgentUpdateAsk />}
          <Chat key={thread.turn} conversation={thread.conversation} />
        </div>
        {route.view === 'models' && <ModelsPage />}
        {route.view === 'settings' && <Settings />}
        {route.view === 'work' && <WorkHome />}
        {route.view === 'project' && <ProjectPage key={route.project} projectId={route.project} />}
        {route.view === 'build' && <TeamPage key={route.project} projectId={route.project} />}
        {route.view === 'run' && <RunPage key={route.goal} projectId={route.project} goalId={route.goal} />}
      </main>
      <CommandPanel panel={panel} />
      <UpdateToast screen={routeHash(route)} />
      {searching && <Search onClose={() => setSearching(false)} />}
    </div>
  </AppContext.Provider>;
}
/** The projects, read once for the list, the title bar, the search and the Work home. */
function useProjects(subscribe: App['subscribe']): App['projects'] {
  const {data, error, reload} = useLoad('projects', async () => (await api.call('GET /api/projects')).projects);
  useEffect(() => subscribe(event => {if (!event || event.type === 'project' || event.type === 'org') void reload();}), [subscribe, reload]);
  return {items: data, error, reload};
}
