// Language, appearance, accounts and their usage limits. Nothing about Work.
import {useEffect, useState} from 'react';
import type {AccountLimit, AccountWindow} from '../../shared/app-api.js';
import type {ProviderId} from '../../shared/workplace.js';
import {AI_NAMES} from '../core/auth.js';
import {ApiFailure} from '../core/client.js';
import {useApp, useWords} from '../core/context.js';
import type {Theme} from '../core/prefs.js';
import type {Lang} from '../i18n/dict.js';
import {Button, Confirm, EditRow, Failed, Select, Status} from '../ui/index.js';
import {common} from '../i18n/common.js';
import {useUsage} from '../usage/data.js';
import {clockText, left, readTime} from '../usage/logic.js';
import {useAccount, useEntries} from '../usage/usage-dock.js';
import {words as usageWords} from '../usage/words.js';
import {SignIn} from './sign-in.js';
import {words} from './words.js';
import {UpdateSettings} from './updates.js';
import {AgentUpdateSettings} from './agent-updates.js';
import {SetupSettings} from '../setup/setup.js';

export function Settings() {
  const {api, lang, setLang, theme, setTheme, snapshot, auth} = useApp(), t = useWords(words), shared = useWords(common);
  // The same reading and the same words as the usage icons, so both always say the same numbers.
  const usage = useUsage(api), entries = useEntries(usage), describe = useAccount(usage.now), u = useWords(usageWords);
  useEffect(() => {void usage.reload();}, []);
  const [leaving, setLeaving] = useState<ProviderId | null>(null), [guide, setGuide] = useState(false);
  async function signOut(provider: ProviderId) {
    const answer = await api.call('POST /api/workplace/auth/logout', {request: {provider}});
    if (!answer.ok) throw new ApiFailure(t.busy, undefined, 409);
    if (answer.action === 'guide') setGuide(true);
    else auth.set(provider, answer.status);
  }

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

    <SetupSettings />

    <div className="st-group">
      <h2>{t.accounts}</h2>
      <div className="st-card">
        {snapshot?.providers.map(p => {
          const status = p.available ? auth.status[p.id] ?? 'checking' : 'unavailable';
          return <div key={p.id} className="st-row wrap" data-ai={p.id}>
            <span className="grow">{AI_NAMES[p.id]}</span>
            <Status kind={status === 'authenticated' ? 'ok' : status === 'loggedOut' ? 'wait' : 'idle'}>{t[status]}</Status>
            {(status === 'loggedOut' || status === 'unknown') && <SignIn provider={p.id} />}
            {status === 'authenticated' && <Button kind="sec" onClick={() => setLeaving(p.id)}>{t.signOut}</Button>}
            {status === 'unknown' && <Button onClick={() => void auth.check(p.id)}>{t.check}</Button>}
          </div>;
        })}
      </div>
      {guide && <div role="status" className="note sm">{t.signOutGuide}</div>}
    </div>

    <div className="st-group">
      <div className="bar"><h2 className="grow">{t.limits}</h2><Button kind="sec" onClick={() => void usage.reload()}>{t.refresh}</Button></div>
      {usage.error !== undefined && <Failed error={usage.error} retry={() => void usage.reload()} />}
      {!usage.read && usage.error === undefined && <div className="mute sm">{shared.loading}</div>}
      {usage.read && <div className="st-card st-limits">
        {entries.flatMap(ai => (ai.accounts.length ? ai.accounts : [undefined]).flatMap(account => {
          const d = describe(ai, account), key = `${ai.id}:${account?.number ?? 1}`;
          const name = ai.accounts.length > 1 ? `${ai.name} · ${d.account}` : ai.name;
          if (d.off || !account?.limits.length) return [<div key={key} className="st-row" data-limit={key}>
            <span className="grow">{name}</span><span className="mute sm">{d.off ? u.signedOut : u.unknownUsage}</span></div>];
          return account.limits.map(limit => {
            const at = readTime(limit), label = [name, d.group(limit)].filter(Boolean).join(' · ');
            return <div key={key + d.group(limit)} data-limit={key}><EditRow label={label} action={shared.view}
              summary={[d.amounts(limit), d.blocked, at !== null && usage.now - at >= 600_000 ? d.ago(at) : ''].filter(Boolean).join(' · ')}>
              <Windows limit={limit} now={usage.now} />
              <div className="mute sm">{at === null ? u.never : d.ago(at)}</div>
            </EditRow></div>;
          });
        }))}
      </div>}
    </div>
    <AgentUpdateSettings />
    <UpdateSettings />
    {leaving && <Confirm title={t.signOutTitle(AI_NAMES[leaving])} body={t.signOutBody} action={t.signOut}
      run={() => signOut(leaving)} onClose={() => setLeaving(null)} />}
  </section>;
}
function Windows({limit, now}: {limit: AccountLimit; now: number}) {
  const {lang} = useApp(), u = useWords(usageWords);
  const window = (name: string, value: AccountWindow) => {
    const percent = left(value, now);
    if (percent === null) return <div className="mute sm">{u.unknownWindow(name)}</div>;
    const resets = value && 'usedPercent' in value ? value.resetsAt : null;
    return <div className="sm">
      <div>{u.percent(name, percent)}{resets && <span className="mute"> · {u.reset(name, clockText(resets, now, lang))}</span>}</div>
      <div className="prog" role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
        <i style={{width: `${percent}%`}} /></div>
    </div>;
  };
  return <>{window(u.fivehour, limit.fivehour)}{window(u.weekly, limit.weekly)}</>;
}
