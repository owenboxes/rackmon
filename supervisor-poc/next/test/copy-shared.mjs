// shared/model-settings.mjs imports default-models.mjs, so a temporary project needs both.
import fs from 'node:fs';
import path from 'node:path';

export const MODEL_SETTINGS_FILES = ['shared/model-settings.mjs', 'shared/default-models.mjs'];

export function copyModelSettings(project) {
  fs.mkdirSync(path.join(project, 'shared'), {recursive: true});
  for (const file of MODEL_SETTINGS_FILES) fs.copyFileSync(new URL('../../../' + file, import.meta.url), path.join(project, file));
}
