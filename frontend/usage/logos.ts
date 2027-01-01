// The logos in the middle of the usage icons, read from the user's own PC (backend/logos.ts). None ships with the app.
// Asked once per page. An AI without a picture that loads and shows something keeps its letter.
import {useSyncExternalStore} from 'react';
import type {Client} from '../core/client.js';

/** light and dark are data: addresses. x, y and size say where the square picture stands, in the icon's 40 units;
 * top and height are those of what is seen of it, which is where the colour of the week is cut. */
export type Logo = {x: number; y: number; size: number; top: number; height: number; light: string; dark: string};
// The longer side of what is seen and the middle it stands at: the same for every AI, clear of the ring and the dots.
export const SEEN = 19, MIDDLE = 18.5;
const SIDE = 256;

// Tried before it is shown: a picture that does not load never takes the letter's place.
const load = (address: unknown) => new Promise<HTMLImageElement | null>(done => {
  if (typeof address !== 'string' || !address.startsWith('data:image/svg+xml;base64,')) return done(null);
  const image = new Image();
  image.onload = () => done(image);
  image.onerror = () => done(null);
  image.src = address;
});

// A file may have any amount of empty space around its mark. The picture is drawn once into a square, as <image>
// draws it, and placed so that the box of what is not transparent has the size above, in the middle. null when
// there is nothing to see or it cannot be read. The empty rest may reach under the ring.
function place(image: HTMLImageElement): Pick<Logo, 'x' | 'y' | 'size' | 'top' | 'height'> | null {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = SIDE;
    const context = canvas.getContext('2d', {willReadFrequently: true})!;
    const width = image.naturalWidth || 1, height = image.naturalHeight || 1, fit = SIDE / Math.max(width, height);
    context.drawImage(image, (SIDE - width * fit) / 2, (SIDE - height * fit) / 2, width * fit, height * fit);
    const {data} = context.getImageData(0, 0, SIDE, SIDE);
    let left = SIDE, top = SIDE, right = 0, bottom = 0;
    // Alpha of 8 or less is not seen.
    for (let y = 0; y < SIDE; y++) for (let x = 0; x < SIDE; x++) if (data[(y * SIDE + x) * 4 + 3]! > 8) {
      left = Math.min(left, x); right = Math.max(right, x + 1); top = Math.min(top, y); bottom = y + 1;
    }
    if (!right) return null;
    const size = SEEN * SIDE / Math.max(right - left, bottom - top);
    const tall = (bottom - top) / SIDE * size;
    return {size, x: 20 - (left + right) / 2 / SIDE * size, y: MIDDLE - (top + bottom) / 2 / SIDE * size, top: MIDDLE - tall / 2, height: tall};
  } catch {return null;}
}

async function read(api: Client): Promise<ReadonlyMap<string, Logo>> {
  const logos = new Map<string, Logo>();
  try {
    const response = await fetch('/api/workplace/usage-logos', {headers: {'x-agent-world-token': await api.token()}});
    if (!response.ok) return logos;
    const found = (await response.json() as {logos: Partial<Record<string, {light?: string; dark?: string}>>}).logos;
    await Promise.all(Object.entries(found).map(async ([id, {light, dark} = {}]) => {
      // The light picture is measured; the dark one stands in the same place.
      const image = await load(light), at = image && place(image);
      if (at) logos.set(id, {...at, light: light!, dark: await load(dark) ? dark! : light!});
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
