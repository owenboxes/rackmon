// The frame: the left list, settings at the bottom, and the screen the address names.
import {useCallback, useEffect, useRef, useState} from 'react';
import type {AppEvent} from '../shared/app-api.js';
import type {RuntimeSnapshot} from '../shared/workplace.js';
import {Chat} from './chat/chat.js';
import {useConversations} from './chat/data.js';
import {ChatList} from './chat/list.js';
import {useAuth} from './core/auth.js';
import {createClient} from './core/client.js';
import {AppContext, useWords, type App} from './core/context.js';
import {watchEvents, watchWorkplace} from './core/live.js';
import {applyLook, startLang, startTheme, writePref} from './core/prefs.js';
import {parseRoute, routeHash, type Route} from './core/route.js';
import {common} from './i18n/common.js';
import {ProjectPage} from './project/project-page.js';
import {RunPage} from './run/run-page.js';
import {Settings} from './settings/settings.js';
import {TeamPage} from './team/team-page.js';
import {WorkList} from './work-list.js';

const api = createClient();
const section = (route: Route) => route.view === 'chat' ? 'chat' : route.view === 'settings' ? null : 'work';

export function Root() {
  const [lang, setLang] = useState(startLang), [theme, setTheme] = useState(startTheme);
  const [route, setRoute] = useState(() => parseRoute(location.hash));
  const [snapshot, setSnapshot] = useState<RuntimeSnapshot | null>(null), [connected, setConnected] = useState(true);
  const [thread, setThread] = useState(() => ({turn: 0, conversation: route.view === 'chat' ? route.conversation : undefined}));
  const listeners = useRef(new Set<(event: AppEvent | null) => void>());
  const lastList = useRef<'chat' | 'work'>(section(route) ?? 'chat'), lastProject = useRef<Route>({view: 'work'});

  const navigate = useCallback((next: Route, replace = false) => {
    const hash = routeHash(next);
    if (replace) history.replaceState(null, '', hash); else if (location.hash !== hash) history.pushState(null, '', hash);
    setRoute(next);
  }, []);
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

  // Another saved chat in the address opens a fresh chat view.
  if (route.view === 'chat' && route.conversation !== thread.conversation) setThread({turn: thread.turn + 1, conversation: route.conversation});
  const list = section(route) ?? lastList.current;
  lastList.current = list;
  if (route.view === 'project' || route.view === 'build' || route.view === 'run') lastProject.current = route;

  const auth = useAuth(api, snapshot?.providers), chats = useConversations(api, snapshot);
  const app: App = {api, lang, theme, route, navigate, snapshot, auth, chats, subscribe,
    setLang: value => {writePref('lang', value); setLang(value);},
    setTheme: value => {writePref('theme', value); setTheme(value);},
    newChat: () => {setThread(old => ({turn: old.turn + 1, conversation: undefined})); navigate({view: 'chat'});},
    adoptChat: conversation => {
      setThread(old => ({...old, conversation}));
      if (route.view === 'chat') navigate({view: 'chat', conversation}, true);
    }};
  const words = common[lang];
  return <AppContext.Provider value={app}>
    <div className="aw">
      <nav className="side">
        <div className="tabs">
          <button type="button" aria-current={section(route) === 'chat' ? 'page' : undefined}
            onClick={() => navigate({view: 'chat', conversation: thread.conversation})}>{words.chat}</button>
          <button type="button" aria-current={section(route) === 'work' ? 'page' : undefined}
            onClick={() => navigate(lastProject.current)}>{words.work}</button>
        </div>
        {list === 'chat' ? <ChatList /> : <WorkList />}
        <button type="button" className={'end' + (route.view === 'settings' ? ' cur' : '')} aria-current={route.view === 'settings' ? 'page' : undefined}
          onClick={() => navigate({view: 'settings'})}>{words.settings}</button>
      </nav>
      <main className="main">
        {!connected && <div role="status" className="note sm">{words.reconnecting}</div>}
        {/* Chat stays mounted so what was typed and the open run are kept while other screens show. */}
        <div hidden={route.view !== 'chat'}><Chat key={thread.turn} conversation={thread.conversation} /></div>
        {route.view === 'settings' && <Settings />}
        {route.view === 'work' && <WorkHome />}
        {route.view === 'project' && <ProjectPage key={route.project} projectId={route.project} />}
        {route.view === 'build' && <TeamPage key={route.project} projectId={route.project} />}
        {route.view === 'run' && <RunPage key={route.goal} projectId={route.project} goalId={route.goal} />}
      </main>
    </div>
  </AppContext.Provider>;
}
function WorkHome() {
  const words = useWords(common);
  return <><h1>Work</h1><div className="mute">{words.pickProject}</div></>;
}
