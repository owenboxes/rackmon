import type {Org} from '../shared/org.mjs';
// Node 22.12 runs the CLI directly. Keep one implementation in its import-safe module.
// @ts-expect-error The plain JS entry point has no declaration file.
import * as store from '../scripts/org.mjs';

export const readOrg: (file: string) => Promise<{org: Org | null; revision: string | null}> = store.readOrg;
export const saveOrg: (file: string, org: unknown, expectedRevision: string | null) => Promise<void> = store.saveOrg;
