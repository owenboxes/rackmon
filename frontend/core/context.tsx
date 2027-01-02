// What every screen shares: the client, language, address, the live snapshot and sign-in states.
import {createContext, useCallback, useContext, useEffect, useRef, useState} from 'react';
import type {AppEvent, ProjectInfo} from '../../shared/app-api.js';
import type {RuntimeSnapshot} from '../../shared/workplace.js';
import type {Lang} from '../i18n/dict.js';
import type {Auth} from './auth.js';
import type {Client} from './client.js';
import type {Theme} from './prefs.js';
import type {Route} from './route.js';
import type {Conversations} from '../chat/data.js';

export type Projects = {items: ProjectInfo[] | undefined; error: unknown; reload(): Promise<void>};
export type App = {
  api: Client; lang: Lang; setLang(lang: Lang): void; theme: Theme; setTheme(theme: Theme): void;
  route: Route; navigate(route: Route, replace?: boolean): void;
  /** The Work screen visited last. */
  lastWork: Route;
  snapshot: RuntimeSnapshot | null; auth: Auth; chats: Conversations; projects: Projects;
  /** Opens the search over projects, works and chats. */
  openSearch(): void;
  /** null: events may have been missed. */
  subscribe(listener: (event: AppEvent | null) => void): () => void;
  newChat(): void;
  /** The open new chat got its saved conversation. */
  adoptChat(conversation: string): void;
};
export const AppContext = createContext<App | null>(null);
export const useApp = () => useContext(AppContext)!;
export const useWords = <T,>(words: Record<Lang, T>): T => words[useApp().lang];

/** Reads again on reload; an older answer never overwrites a newer one. Kept data stays while reading again. */
export function useLoad<T>(key: string, load: () => Promise<T>) {
  const [state, setState] = useState<{key: string; data?: T; error?: unknown}>({key});
  const latest = useRef({key, load, turn: 0});
  latest.current.key = key;
  latest.current.load = load;
  const reload = useCallback(async () => {
    const turn = ++latest.current.turn, at = latest.current.key;
    try {
      const data = await latest.current.load();
      if (turn === latest.current.turn) setState({key: at, data});
    } catch (error) {
      if (turn === latest.current.turn) setState(old => ({key: at, data: old.key === at ? old.data : undefined, error}));
    }
  }, []);
  useEffect(() => {void reload();}, [key, reload]);
  const current = state.key === key ? state : {key};
  return {data: current.data, error: current.error, loading: current.data === undefined && !current.error, reload};
}
/** useLoad that also reads again after a matching app event. */
export function useResource<T>(key: string, load: () => Promise<T>, wants?: (event: AppEvent) => boolean) {
  const {subscribe} = useApp(), resource = useLoad(key, load), filter = useRef(wants);
  filter.current = wants;
  const {reload} = resource;
  useEffect(() => subscribe(event => {if (!event || filter.current?.(event)) void reload();}), [subscribe, reload]);
  return resource;
}
