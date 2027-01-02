// What joins the command boxes on screen to the panel at the right, and the remembered choice to keep it open.
import {useSyncExternalStore} from 'react';
import {readPref, writePref} from '../core/prefs.js';
import type {Command} from './commands.js';

export type Source = {
  /** The width this screen's content needs. With less than that beside the panel, the panel folds. */
  room: number;
  list: readonly Command[];
  /** Does what choosing it in the menu does. */
  choose(command: Command): void;
};

/** Read at the time of a click, so that it is always the latest. */
const sources = new Map<object, () => Source>();
let focused: object | undefined, seen = '', kept = readPref('commands-panel') !== 'closed';
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {listeners.add(listener); return () => {listeners.delete(listener);};};
const notify = () => {for (const listener of listeners) listener();};
/** The box typed in last, else the first on screen. A choice goes to it as it is when clicked, not as last drawn. */
const current = (): Source | undefined => {
  const read = (focused && sources.get(focused)) || sources.values().next().value;
  return read && {...read(), choose: command => read().choose(command)};
};

/** Called after a box has drawn: the panel is drawn again only when what it shows has changed. */
export function announce() {
  const source = current(), next = source ? `${source.room} ${source.list.map(command => command.id).join()}` : '';
  if (next === seen) return;
  seen = next;
  notify();
}
export function addSource(key: object, read: () => Source) {
  sources.set(key, read);
  announce();
  return () => {sources.delete(key); if (focused === key) focused = undefined; announce();};
}
export function focusSource(key: object) {focused = key; announce();}
export function useSource() {
  useSyncExternalStore(subscribe, () => seen);
  return current();
}

export const useKept = () => useSyncExternalStore(subscribe, () => kept);
export function keep(open: boolean) {
  kept = open;
  writePref('commands-panel', open ? 'open' : 'closed');
  notify();
}
