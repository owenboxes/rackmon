import type {Agent, Effort} from './model-settings.mjs';

export type Row = Record<string, unknown>;
export type Usage = Record<'input' | 'cached' | 'cacheWrite' | 'cacheWrite1h' | 'output', number | null>;
type Cost = {usd: number | null; usdSource: 'cli' | 'price-table' | 'unknown' | 'local'};
export type RunRecord = Usage & Cost & {
  id: string; task: string | null; tenant: string | null; team: string | null; performedBy: string | null;
  agent: Agent | null; model: string | null; effort: Effort | null;
  step: 'implementation' | 'check' | 'review' | null;
  startedAt: string | null; seconds: number | null; toolCalls: number | null;
  result: 'pass' | 'fail' | 'stopped' | 'unknown'; firstPass: boolean | null; rework: number | null;
  tag: string | null; quality: 'complete' | 'partial'; lessons: string[] | null;
};

export function row(value: unknown): Row;
export function positive(value: unknown): value is number;
export function count(value: unknown): value is number;
export function timestamp(value: unknown): value is string;
export const tags: readonly string[];
export function emptyUsage(): Usage;
export const unknownCost: Readonly<Cost>;

export function validateRun(value: unknown): asserts value is RunRecord;
export function normalizeUsage(agent: Agent, records: Row[], previous?: Row): Usage;
export function totalTokens(usage: Omit<Usage, 'cacheWrite1h'> & {cacheWrite1h?: number | null}): number | null;
export function priceUsage(model: string | null, usage: Usage & {startedAt?: string | null},
  startedAt?: string | null, singleCall?: boolean): Cost & {quality?: 'partial'};
export function priceCalls(agent: Agent, model: string | null, records: Row[], startedAt: string, previous?: Row):
  Cost & {quality?: 'partial'};
export function appendUnique(file: string, records: RunRecord[]): Promise<number>;
export function appendRun(file: string, record: RunRecord): Promise<number>;
