import {useState} from 'react';
import {useApp} from '../core/context.js';
import {startTeamView, writePref, type TeamView} from '../core/prefs.js';

export function useTeamView() {
  const [view, setView] = useState<TeamView>(startTeamView);
  return [view, (next: TeamView) => {writePref('team-view', next); setView(next);}] as const;
}
export function ViewSwitch({view, setView}: {view: TeamView; setView(view: TeamView): void}) {
  const {lang} = useApp();
  return <div className="tm-view" role="group" aria-label={lang === 'ko' ? '보기' : 'View'}>
    {(['rack', 'graph'] as const).map(value => <button type="button" key={value} aria-pressed={view === value}
      onClick={() => setView(value)}>{lang === 'ko' ? value === 'rack' ? '렉' : '그래프' : value === 'rack' ? 'Rack' : 'Graph'}</button>)}
  </div>;
}
