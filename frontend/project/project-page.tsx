// Placeholder. F9 replaces the body; the file name and props stay.
import {useWords} from '../core/context.js';
import {common} from '../i18n/common.js';

export function ProjectPage({projectId}: {projectId: string}) {
  return <section className="mute" data-screen="project" data-project={projectId}>{useWords(common).soon}</section>;
}
