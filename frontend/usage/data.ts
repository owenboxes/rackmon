// One reading of the limits for every screen that shows them, so that no two of them can say different numbers.
// It is read once a minute while somebody shows it, and only while the window can be seen.
import {useSyncExternalStore} from 'react';
import type {UsageLimitsView} from '../../shared/app-api.js';
import type {Client} from '../core/client.js';

const EVERY = 60_000;
/** now is when this state was made: ages and passed reset times are counted from it. */
export type Usage = {read?: {view: UsageLimitsView; at: number}; error?: unknown; now: number};

function create(api: Client) {
  let state: Usage = {now: Date.now()}, asked = -Infinity, pending: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const listeners = new Set<() => void>();
  const publish = (next: Omit<Usage, 'now'>) => {state = {...next, now: Date.now()}; for (const listener of listeners) listener();};
  const reload = () => pending ??= (async () => {
    asked = Date.now();
    try {
      const view = await api.call('GET /api/workplace/usage-limits');
      publish({read: {view, at: Date.now()}});
    } catch (error) {publish({read: state.read, error});}
    finally {pending = undefined;}
  })();
  const visible = () => document.visibilityState === 'visible';
  const tick = () => {if (visible()) void reload();};
  const seen = () => {
    if (!visible()) return;
    if (Date.now() - asked >= EVERY) void reload(); else publish({read: state.read, error: state.error});
  };
  return {reload, snapshot: () => state, subscribe(listener: () => void) {
    listeners.add(listener);
    if (listeners.size === 1) {
      timer = setInterval(tick, EVERY);
      document.addEventListener('visibilitychange', seen);
      seen();
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size) return;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', seen);
    };
  }};
}
// Kept between mounts, so that opening or shutting the list does not show everything as unknown for a moment.
const stores = new WeakMap<Client, ReturnType<typeof create>>();

export function useUsage(api: Client) {
  let store = stores.get(api);
  if (!store) stores.set(api, store = create(api));
  return {...useSyncExternalStore(store.subscribe, store.snapshot), reload: store.reload};
}
