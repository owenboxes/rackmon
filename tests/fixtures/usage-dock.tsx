// Mounts UsageDock by itself, inside the app's frame as app.tsx draws it. Used by frontend-usage-browser.test.ts.
// The whole app with the dock is in frontend-usage-app-browser.test.ts.
import {createRoot} from 'react-dom/client';
import {createClient} from '../../frontend/core/client.js';
import {AppContext, type App} from '../../frontend/core/context.js';
import {applyLook} from '../../frontend/core/prefs.js';
import type {Auth} from '../../frontend/core/auth.js';
import {Glyph} from '../../frontend/usage/glyph.js';
import {LOGOS} from '../../frontend/usage/logos.js';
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

const STATES = [['good', 72, 60], ['low', 18, 45], ['nearly empty', 4, 20], ['empty', 0, 0], ['unknown', null, null], ['signed out', null, null],
  ['stopped', 40, 60]] as const;
// No logo ships with the app. A made-up square in the sheet only shows that an entry of the table would be drawn.
const square = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1" fill="gray"/></svg>');
if (setup.sheet) LOGOS['sample-logo'] = {size: 14, light: square, dark: square};
const Sheet = () => <div className="usage-card"><table><tbody>{([28, 30, 34] as const).map(size => ['claude-code', 'codex', 'antigravity', 'sample-logo'].map(ai =>
  <tr key={ai + size}><th>{size}</th>{STATES.map(([name, five, week]) => <td key={name} style={{padding: '6px 14px', textAlign: 'center'}}>
    <Glyph id={ai} name={ai} five={five} week={week} off={name === 'signed out'} blocked={name === 'stopped'} size={size} /><small>{name}</small></td>)}</tr>))}</tbody></table></div>;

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
