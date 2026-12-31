// Placeholder. F10 replaces the body; the file name and props stay.
import {useWords} from '../core/context.js';
import {common} from '../i18n/common.js';

export function RunPage({projectId, goalId}: {projectId: string; goalId: string}) {
  return <section className="mute" data-screen="run" data-project={projectId} data-goal={goalId}>{useWords(common).soon}</section>;
}
