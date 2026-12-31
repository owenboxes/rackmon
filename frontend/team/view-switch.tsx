import {useState} from 'react';
import {useWords} from '../core/context.js';
import {words} from './words.js';
import {startTeamView, writePref, type TeamView} from '../core/prefs.js';

export function useTeamView() {
  const [view, setView] = useState<TeamView>(startTeamView);
  return [view, (next: TeamView) => {writePref('team-view', next); setView(next);}] as const;
}
export function ViewSwitch({view, setView}: {view: TeamView; setView(view: TeamView): void}) {
  const t = useWords(words);
  return <div className="tm-view" role="group" aria-label={t.view}>
    {(['rack', 'graph'] as const).map(value => <button type="button" key={value} aria-pressed={view === value}
      onClick={() => setView(value)}>{value === 'rack' ? t.rack : t.graphView}</button>)}
  </div>;
}
