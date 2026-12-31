// The logos in the middle of the usage icons, read from the user's own PC (backend/logos.ts). None ships with the app.
// Asked once per page. An AI without a picture that loads shows its letter.
import {useSyncExternalStore} from 'react';
import type {ProviderId} from '../../shared/workplace.js';
import type {Client} from '../core/client.js';

/** light and dark are data: addresses, size is in the icon's 40 units. */
export type Logo = {size: number; light: string; dark: string};
// A file may have empty space of its own around the mark; these keep it clear of the ring and the dots.
const SIZES: [ProviderId, number][] = [['claude-code', 15], ['codex', 19], ['antigravity', 15]];

// Tried before it is shown: a picture that does not load never takes the letter's place.
const loads = (address: unknown) => new Promise<boolean>(done => {
  if (typeof address !== 'string' || !address.startsWith('data:image/svg+xml;base64,')) return done(false);
  const image = new Image();
  image.onload = () => done(true);
  image.onerror = () => done(false);
  image.src = address;
});

async function read(api: Client): Promise<ReadonlyMap<string, Logo>> {
  const logos = new Map<string, Logo>();
  try {
    const response = await fetch('/api/workplace/usage-logos', {headers: {'x-agent-world-token': await api.token()}});
    if (!response.ok) return logos;
    const found = (await response.json() as {logos: Partial<Record<string, {light?: string; dark?: string}>>}).logos;
    await Promise.all(SIZES.map(async ([id, size]) => {
      const {light, dark} = found[id] ?? {};
      if (await loads(light)) logos.set(id, {size, light: light!, dark: await loads(dark) ? dark! : light!});
    }));
  } catch { /* Letters. */ }
  return logos;
}

function create(api: Client) {
  let logos: ReadonlyMap<string, Logo> = new Map(), asked = false;
  const listeners = new Set<() => void>();
  return {snapshot: () => logos, subscribe(listener: () => void) {
    listeners.add(listener);
    if (!asked) {
      asked = true;
      void read(api).then(found => {logos = found; for (const tell of listeners) tell();});
    }
    return () => {listeners.delete(listener);};
  }};
}
// Kept between mounts, so that opening or shutting the list neither asks again nor shows letters for a moment.
const stores = new WeakMap<Client, ReturnType<typeof create>>();

export function useLogos(api: Client): ReadonlyMap<string, Logo> {
  let store = stores.get(api);
  if (!store) stores.set(api, store = create(api));
  return useSyncExternalStore(store.subscribe, store.snapshot);
}
