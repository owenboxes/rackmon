// The one function the desktop app gives the page (desktop/preload.ts). A browser or a phone has none.
export type FolderBridge = {pickFolder(options?: {start?: string}): Promise<string | null>};
export function folderBridge(): FolderBridge | undefined {
  const bridge = (globalThis as {agentWorldDesktop?: FolderBridge}).agentWorldDesktop;
  return typeof bridge?.pickFolder === 'function' ? bridge : undefined;
}
