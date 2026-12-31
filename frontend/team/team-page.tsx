// Placeholder. F10 replaces the body; the file name and props stay.
import {useWords} from '../core/context.js';
import {common} from '../i18n/common.js';

export function TeamPage({projectId}: {projectId: string}) {
  return <section className="mute" data-screen="team" data-project={projectId}>{useWords(common).soon}</section>;
}
