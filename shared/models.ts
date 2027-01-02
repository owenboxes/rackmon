// Local open models: the contract between the model screen and the server (docs/specs/more-agents.md 2.2, 2.3).
// Browser-safe: types only.
type Text = {ko: string; en: string};
export type ModelUse = 'chat' | 'summary' | 'coding';
/** good: all in graphics memory. fair: a little in normal memory. slow: much of it. hard: does not fit. */
export type Fit = 'good' | 'fair' | 'slow' | 'hard' | 'unknown';
/** One entry of the list shipped with the app. Unknown facts are null and shown as "자료 없음", never guessed. */
export interface CatalogModel {
  id: string; use: ModelUse; maker: string; summary: Text; vision: boolean;
  /** announced: the maker's date or month. registered: only the Hugging Face registration day is known. */
  released: {date: string; basis: 'announced' | 'registered'};
  parameters: Text; korean: Text | null; tools: boolean | null; context: number; bytes: number;
  license: {name: string; note: Text | null};
  /** by: who measured. Scores are never summed or used for ranking. */
  scores: {test: string; label: Text; value: string; by: string}[];
  downloads: {count: number; readAt: string} | null; likes: {count: number; readAt: string} | null;
  huggingFace: string; sources: string[]; checkedAt: string;
  /** Our own test on the app's coding tasks (FEASIBILITY E-35). null: not tested by us. */
  coding: {passed: number; runs: number} | null;
}
export type DownloadView = {state: 'running' | 'stopped' | 'failed'; done: number; total: number | null;
  secondsLeft: number | null; reason: string | null};
export type Measured = {at: string; tokensPerSecond: number; gpuPercent: number | null; context: number; tools: {passed: number; of: number}};
export interface ModelRow {
  id: string; server: 'ollama' | 'lmstudio'; info: CatalogModel | null;
  /** What the server says about a downloaded model; it wins over info. */
  installed: {bytes: number; vision: boolean; tools: boolean; context: number | null} | null;
  fit: Fit; needBytes: number | null; usedBy: {project: string; team: string}[];
  download: DownloadView | null; testing: boolean; testError: string | null; measured: Measured | null;
}
export interface ModelsView {
  pc: {gpu: {name: string; total: number; free: number; shared?: true; cores?: number} | null; memory: number; diskFree: number | null};
  servers: {id: 'ollama' | 'lmstudio'; state: 'ready' | 'stopped' | 'missing'; version: string | null}[];
  /** model null: nothing fits this PC for that use. */
  recommended: {use: ModelUse; model: string | null; why: Text}[];
  models: ModelRow[];
}
