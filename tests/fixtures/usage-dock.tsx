// Mounts UsageDock by itself, inside the app's frame as app.tsx draws it. Used by frontend-usage-browser.test.ts.
// The whole app with the dock is in frontend-usage-app-browser.test.ts.
import {createRoot} from 'react-dom/client';
import {createClient} from '../../frontend/core/client.js';
import {AppContext, type App} from '../../frontend/core/context.js';
import {applyLook} from '../../frontend/core/prefs.js';
import type {Auth} from '../../frontend/core/auth.js';
import {Glyph} from '../../frontend/usage/glyph.js';
import {UsageDock} from '../../frontend/usage/usage-dock.js';
import type {ProviderId, ProviderInfo} from '../../shared/workplace.js';

type Setup = {lang: 'ko' | 'en'; theme: 'dark' | 'light'; signedOut: ProviderId[]; places: ('list' | 'bar')[]; sheet?: boolean; providers: ProviderInfo[]};
const setup = (window as unknown as {setup: Setup}).setup, api = createClient();
const auth = {status: Object.fromEntries(setup.signedOut.map(id => [id, 'loggedOut']))} as unknown as Auth;
applyLook(setup.lang, setup.theme);
const phone = matchMedia('(max-width: 779px), (max-height: 500px)').matches;
// What holds the dock must not hear what happens in the card.
const heard: string[] = [];
(window as unknown as {heard: string[]}).heard = heard;

// Name, 5-hour left, weekly left, number of accounts and which one is in use (none: -1).
const STATES = [['good', 72, 60, 3, 0], ['low', 18, 45, 1, 0], ['nearly empty', 4, 20, 5, 2], ['empty', 0, 0, 2, -1],
  ['unknown', null, null, 0, -1], ['signed out', null, null, 3, 1], ['stopped', 40, 60, 7, 0]] as const;
// No logo ships with the app. A made-up shape in the sheet only shows that a logo given to the icon is drawn.
const shape = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><circle cx="1" cy="1" r="1" fill="#c60"/><rect x=".6" y=".6" width=".8" height=".8" fill="#06c"/></svg>');
const Sheet = () => <div className="usage-card"><table><tbody>{([28, 30, 34] as const).map(size => ['claude-code', 'codex', 'antigravity', 'sample-logo'].map(ai =>
  <tr key={ai + size}><th>{size}</th>{STATES.map(([name, five, week, count, used]) => <td key={name} style={{padding: '6px 14px', textAlign: 'center'}}>
    <Glyph id={ai} name={ai} logo={ai === 'sample-logo' ? {size: 19, x: 10.5, y: 9, top: 9, height: 19, light: shape, dark: shape} : undefined}
      five={five} week={week} accounts={Array.from({length: count}, (_, i) => ({inUse: i === used}))} off={name === 'signed out'} blocked={name === 'stopped'} size={size} /><small>{name}</small></td>)}</tr>))}</tbody></table></div>;

createRoot(document.getElementById('root')!).render(<AppContext.Provider value={{api, lang: setup.lang, auth, snapshot: {providers: setup.providers}} as unknown as App}>
  {setup.sheet ? <Sheet /> : <div className="aw" onClick={event => {if ((event.target as Element).closest('.usage-card')) heard.push('click');}}
    onKeyDown={event => heard.push(event.key)}>
    {(!phone || setup.places.includes('bar')) && <header className="aw-title"><span className="aw-crumb"><b>작업 화면</b></span>
      {setup.places.includes('bar') && <UsageDock place="bar" />}</header>}
    <nav className="side"><div className="aw-list"><button type="button">+ 새 프로젝트</button></div>
      {setup.places.includes('list') && <UsageDock place="list" />}<button type="button" className="end">설정</button></nav>
    <main className="main"><p>작업 화면</p></main>
  </div>}
</AppContext.Provider>);
