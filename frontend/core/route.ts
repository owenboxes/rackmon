// The address lives in location.hash, so reload and back work. Ids hold colons, so they are encoded.
export type Route = {view: 'chat'; conversation?: string} | {view: 'work'} | {view: 'models'} | {view: 'settings'}
  | {view: 'project'; project: string} | {view: 'build'; project: string} | {view: 'run'; project: string; goal: string};

export function parseRoute(hash: string): Route {
  let parts: string[];
  try {parts = hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);} catch {return {view: 'chat'};}
  const [view, first, second] = parts;
  if (view === 'work' || view === 'models' || view === 'settings') return {view};
  if ((view === 'project' || view === 'build') && first) return {view, project: first};
  if (view === 'run' && first && second) return {view, project: first, goal: second};
  return view === 'chat' && first ? {view, conversation: first} : {view: 'chat'};
}
export function routeHash(route: Route): string {
  const rest = route.view === 'chat' ? [route.conversation] : route.view === 'run' ? [route.project, route.goal]
    : route.view === 'project' || route.view === 'build' ? [route.project] : [];
  return '#' + [route.view, ...rest.filter(part => part !== undefined).map(part => encodeURIComponent(part!))].join('/');
}
