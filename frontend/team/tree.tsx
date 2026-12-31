// The top coordinator over a row of teams, joined with CSS lines. Wide graphs scroll inside their own box.
import type {ReactNode} from 'react';

export function Tree({label, top, teams}: {label: string; top: ReactNode; teams: {key: string; node: ReactNode}[]}) {
  return <div className="tm-scroll" role="group" aria-label={label}><div className="tm-tree">
    {top}
    {teams.length > 0 && <><div className="tm-stem" /><div className="tm-teams">
      {teams.map(team => <div key={team.key} className="tm-col">{team.node}</div>)}
    </div></>}
  </div></div>;
}
