// Language, appearance, accounts and their usage limits. Nothing about Work.
import {useState} from 'react';
import type {UsageSource, UsageWindow} from '../../shared/app-api.js';
import type {ProviderId} from '../../shared/workplace.js';
import {AI_NAMES} from '../core/auth.js';
import {ApiFailure} from '../core/client.js';
import {useApp, useLoad, useWords} from '../core/context.js';
import type {Theme} from '../core/prefs.js';
import type {Lang} from '../i18n/dict.js';
import {Button, Confirm, EditRow, Failed, Select, Status, Time} from '../ui/index.js';
import {common} from '../i18n/common.js';
import {SignIn} from './sign-in.js';
import {words} from './words.js';
import {UpdateSettings} from './updates.js';

export function Settings() {
  const {api, lang, setLang, theme, setTheme, snapshot, auth} = useApp(), t = useWords(words), shared = useWords(common);
  const limits = useLoad('limits', () => api.call('GET /api/workplace/usage-limits'));
  const [leaving, setLeaving] = useState<ProviderId | null>(null), [guide, setGuide] = useState(false);
  async function signOut(provider: ProviderId) {
    const answer = await api.call('POST /api/workplace/auth/logout', {request: {provider}});
    if (!answer.ok) throw new ApiFailure(t.busy, undefined, 409);
    if (answer.action === 'guide') setGuide(true);
    else auth.set(provider, answer.status);
  }
  const sources: [string, UsageSource | undefined][] = [['Claude', limits.data?.claude], ['Codex', limits.data?.codex],
    [t.agyGemini, limits.data?.['agy-gemini']], [t.agyOther, limits.data?.['agy-3p']]];

  return <section className="st-page" data-screen="settings">
    <div className="st-head">
      <h1>{t.title}</h1>
      <p className="mute">{t.intro}</p>
    </div>

    <div className="st-group">
      <div className="st-card">
        <div className="st-row"><span className="grow">{t.language}</span><div className="pick">
          <Select label={t.language} value={lang} onChange={value => setLang(value as Lang)}
            options={[{value: 'ko', label: '한국어'}, {value: 'en', label: 'English'}]} /></div></div>
        <div className="st-row"><span className="grow">{t.appearance}</span><div className="pick">
          <Select label={t.appearance} value={theme} onChange={value => setTheme(value as Theme)}
            options={[{value: 'system', label: t.system}, {value: 'dark', label: t.dark}, {value: 'light', label: t.light}]} /></div></div>
      </div>
    </div>

    <div className="st-group">
      <h2>{t.accounts}</h2>
      <div className="st-card">
        {snapshot?.providers.map(p => {
          const status = p.available ? auth.status[p.id] ?? 'checking' : 'unavailable';
          return <div key={p.id} className="st-row wrap" data-ai={p.id}>
            <span className="grow">{AI_NAMES[p.id]}</span>
            <Status kind={status === 'authenticated' ? 'done' : status === 'loggedOut' ? 'wait' : 'idle'}>{t[status]}</Status>
            {(status === 'loggedOut' || status === 'unknown') && <SignIn provider={p.id} />}
            {status === 'authenticated' && <Button kind="sec" onClick={() => setLeaving(p.id)}>{t.signOut}</Button>}
            {status === 'unknown' && <Button onClick={() => void auth.check(p.id)}>{t.check}</Button>}
          </div>;
        })}
      </div>
      {guide && <div role="status" className="note sm">{t.signOutGuide}</div>}
    </div>

    <div className="st-group">
      <div className="bar"><h2 className="grow">{t.limits}</h2><Button kind="sec" onClick={() => void limits.reload()}>{t.refresh}</Button></div>
      {limits.error !== undefined && <Failed error={limits.error} retry={() => void limits.reload()} />}
      {limits.loading && <div className="mute sm">{shared.loading}</div>}
      {limits.data && <div className="st-card st-limits">
        {sources.map(([name, source]) => source && <EditRow key={name} label={name} action={shared.view}
          summary={`${t.fivehour} ${brief(source.fivehour, t)} · ${t.weekly} ${brief(source.weekly, t)}`}>
          <Window label={t.fivehour} value={source.fivehour} />
          <Window label={t.weekly} value={source.weekly} />
        </EditRow>)}
      </div>}
    </div>
    <UpdateSettings />
    {leaving && <Confirm title={t.signOutTitle(AI_NAMES[leaving])} body={t.signOutBody} action={t.signOut}
      run={() => signOut(leaving)} onClose={() => setLeaving(null)} />}
  </section>;
}
type Words = (typeof words)['ko'];
const brief = (value: UsageWindow | null, t: Words) =>
  !value ? t.noReading : 'usedPercent' in value ? `${Math.round(value.usedPercent)}%` : value.stale ? t.stale : t.noReading;

function Window({label, value}: {label: string; value: UsageWindow | null}) {
  const t = useWords(words);
  if (!value || !('usedPercent' in value)) return <div className="mute sm">{label}: {brief(value, t)}</div>;
  const percent = Math.min(100, Math.max(0, Math.round(value.usedPercent)));
  return <div className="sm">
    <div>{label}: {t.used(percent)} <span className="mute">· {t.resets} <Time at={value.resetsAt} /></span></div>
    <div className="prog" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
      <i style={{width: `${percent}%`}} /></div>
  </div>;
}
