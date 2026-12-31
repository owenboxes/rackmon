// Every project's works, read with the routes there are: for the Work home and the search.
import {useApp, useResource} from '../core/context.js';
import type {Work} from '../core/works.js';

export function useWorks() {
  const {api, projects} = useApp(), ids = projects.items?.map(p => p.id) ?? [];
  return useResource('works:' + ids.join(), async () => {
    const read = await Promise.allSettled(ids.map(id => api.call('GET /api/projects/:id/goals', {params: {id}})));
    // A project that cannot be read is named, never shown as having nothing.
    return {works: read.flatMap((r, i): Work[] => r.status === 'fulfilled' ? r.value.goals.map(goal => ({project: ids[i]!, goal})) : []),
      failed: ids.filter((_, i) => read[i]!.status === 'rejected')};
  }, event => event.type === 'goal' || event.type === 'org');
}
