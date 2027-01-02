// What the desktop app gives the page (desktop/preload.ts): the folder dialog, the title bar's colours and app updates. A browser or a phone has none.
import type {UpdateState} from '../../desktop/updates.js';
import type {Theme} from './prefs.js';

export type ManualUpdateReason = 'location' | 'permission';
export type AppUpdateState = UpdateState & {manual?: ManualUpdateReason};
export type FolderBridge = {pickFolder(options?: {start?: string}): Promise<string | null>};
export type UpdateBridge = {
  updateState(automatic?: boolean): Promise<AppUpdateState>;
  checkUpdate(): Promise<AppUpdateState>;
  downloadUpdate(): Promise<AppUpdateState>;
  installUpdate(): Promise<AppUpdateState>;
};
export type DesktopBridge = FolderBridge & Partial<UpdateBridge> & {setTheme?(theme: Theme): Promise<void>};
const given = () => (globalThis as {agentWorldDesktop?: DesktopBridge}).agentWorldDesktop;
export const inDesktop = () => !!given();
export function folderBridge(): FolderBridge | undefined {
  const bridge = given();
  return typeof bridge?.pickFolder === 'function' ? bridge : undefined;
}
export function updateBridge(): UpdateBridge | undefined {
  const bridge = given();
  return typeof bridge?.updateState === 'function' ? bridge as UpdateBridge : undefined;
}
/** The window keeps the choice and paints its own buttons with it; a refusal only leaves the old colours. */
export function tellTheme(theme: Theme) {
  try {void given()?.setTheme?.(theme)?.catch(() => {});} catch {}
}
