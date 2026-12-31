// What the desktop app gives the page (desktop/preload.ts): the folder dialog and the title bar's colours. A browser or a phone has none.
import type {Theme} from './prefs.js';

export type FolderBridge = {pickFolder(options?: {start?: string}): Promise<string | null>};
export type DesktopBridge = FolderBridge & {setTheme?(theme: Theme): Promise<void>};
const given = () => (globalThis as {agentWorldDesktop?: DesktopBridge}).agentWorldDesktop;
export const inDesktop = () => !!given();
export function folderBridge(): FolderBridge | undefined {
  const bridge = given();
  return typeof bridge?.pickFolder === 'function' ? bridge : undefined;
}
/** The window keeps the choice and paints its own buttons with it; a refusal only leaves the old colours. */
export function tellTheme(theme: Theme) {
  try {void given()?.setTheme?.(theme)?.catch(() => {});} catch {}
}
