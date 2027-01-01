// Docker Sandboxes and Ollama: what is there, and one confirmed button for the rest (docs/specs/setup.md).
// The settings page shows both; the model screen uses the same button for Ollama.
import {useEffect, useState} from 'react';
import type {SetupAction, SetupProgram, SetupProgramId, SetupView} from '../../shared/app-api.js';
import {ApiFailure} from '../core/client.js';
import {useApp, useLoad, useWords} from '../core/context.js';
import type {StatusKind} from '../core/format.js';
import {common} from '../i18n/common.js';
import {Button, EditRow, Failed, Form, Modal, Status} from '../ui/index.js';
import {words} from './words.js';

const NAMES: Record<SetupProgramId, string> = {sandboxes: 'Docker Sandboxes', ollama: 'Ollama'};
// What is shown before the consent. Sizes are those of the release files (sbx 0.57.0, Ollama 0.40.26).
const FACTS: Record<SetupProgramId, {maker: string; page: string; size: {windows: string; mac: string};
  links: {name: 'terms' | 'license' | 'privacy'; url: string}[]}> = {
  sandboxes: {maker: 'Docker Inc.', page: 'https://docs.docker.com/sandboxes-cli/install/', size: {windows: '130 MB', mac: '170 MB'}, links: [
    {name: 'terms', url: 'https://www.docker.com/legal/docker-subscription-service-agreement/'},
    {name: 'license', url: 'https://github.com/docker/sbx-releases/blob/HEAD/LICENSE'},
    {name: 'privacy', url: 'https://www.docker.com/legal/privacy/'}]},
  ollama: {maker: 'Ollama', page: 'https://ollama.com/download', size: {windows: '2.1 GB', mac: '250 MB'}, links: [
    {name: 'license', url: 'https://github.com/ollama/ollama/blob/HEAD/LICENSE'}]},
};
const WINGET_PAGE = 'https://apps.microsoft.com/detail/9nblggh4nns1';
const KINDS: Record<SetupProgram['state'], StatusKind> =
  {ready: 'ok', off: 'wait', signin: 'wait', missing: 'wait', unsupported: 'idle', unknown: 'idle'};
/** What "prepare" has something to do for. */
const actionable = (p: SetupProgram) => p.state === 'missing' || p.state === 'signin' || p.state === 'off' && p.problem !== 'virtualization';

const Outside = ({url, children}: {url: string; children: string}) => <a href={url} target="_blank" rel="noopener noreferrer">{children}</a>;

export function useSetup() {
  const {api} = useApp();
  const list = useLoad('setup', () => api.call('GET /api/workplace/setup'));
  const [error, setError] = useState<unknown>();
  const working = !!list.data?.job;
  // Installed by hand from the official page: looked for now and then.
  const byHand = !!list.data?.programs.some(p => p.state === 'missing' && (p.problem === 'page' || p.problem === 'winget' || p.problem === 'timeout' || p.problem === 'underway'));
  useEffect(() => {
    if (!working && !byHand) return;
    const timer = setInterval(() => void list.reload(), working ? 1500 : 10_000);
    return () => clearInterval(timer);
  }, [working, byHand]);
  useEffect(() => {
    const back = () => {if (document.visibilityState === 'visible') void list.reload();};
    addEventListener('focus', back);
    return () => removeEventListener('focus', back);
  }, []);
  async function send(request: SetupAction) {
    setError(undefined);
    try {await api.call('POST /api/workplace/setup', {request});}
    catch (caught) {setError(caught);}
    await list.reload();
  }
  /** A server that cannot set up programs, as in a browser test of another screen. */
  const absent = list.error instanceof ApiFailure && list.error.status === 404;
  return {view: list.data, error: error ?? (absent ? undefined : list.error), absent, reload: list.reload, send};
}
type Setup = ReturnType<typeof useSetup>;

/** The one step that is going on. How far it is, is not known, so no bar. */
export function SetupProgress({setup}: {setup: Setup}) {
  const t = useWords(words), {job, signIn} = setup.view!;
  if (!job) return null;
  const name = NAMES[job.program];
  const text = job.step === 'signin' ? t.signingIn : job.step === 'install' ? t.installing(name) : job.step === 'start' ? t.starting(name)
    : job.step === 'policy' ? t.settingPolicy(name) : t.checking(name);
  return <div className="su-progress" data-job={job.step}>
    <div className="grow">
      <div role="status">{text}</div>
      {signIn?.code && <div>{t.code} <b className="su-code">{signIn.code}</b></div>}
      {signIn?.url && <div className="sm"><Outside url={signIn.url}>{t.openSignIn}</Outside></div>}
    </div>
    <Button kind="sec" onClick={() => void setup.send({action: 'cancel'})}>{t.stop}</Button>
  </div>;
}

export function SetupProblemText({view, program}: {view: SetupView; program: SetupProgram}) {
  const t = useWords(words), {state, problem} = program;
  if (view.job) return null;
  const text = state === 'unsupported' ? (program.id === 'ollama' ? t.unsupportedOllama : t.unsupportedSandboxes)
    : problem === 'virtualization' ? (view.os === 'windows' ? t.virtualizationWindows : t.virtualization)
    : problem === 'signin' ? t.signinFailed
    : problem ? t[problem]
    : state === 'unknown' ? t.unread : undefined;
  if (!text) return null;
  const page = state === 'missing' && ['page', 'winget', 'failed', 'network', 'notfound'].includes(problem ?? '');
  return <div className="sm su-problem" role="status">{text}
    {page && <> <Outside url={FACTS[program.id].page}>{t.officialPage}</Outside></>}
    {problem === 'winget' && <> <Outside url={WINGET_PAGE}>{t.getWinget}</Outside></>}
  </div>;
}

/** Nothing is installed or started before its button. */
export function SetupConfirm({setup, target, onClose}: {setup: Setup; target: 'all' | SetupProgramId; onClose(): void}) {
  const t = useWords(words), view = setup.view!;
  const programs = view.programs.filter(p => actionable(p) && (target === 'all' || p.id === target));
  const toInstall = programs.filter(p => p.state === 'missing' && p.installer !== 'page');
  const pages = programs.filter(p => p.state === 'missing' && p.installer === 'page');
  const action = toInstall.length ? t.install : pages.length ? t.openPage : t.proceed;
  async function run() {
    // While the click is still being handled, so that a browser lets the page open.
    for (const p of pages) window.open(FACTS[p.id].page, '_blank', 'noopener,noreferrer');
    await setup.send({action: 'prepare', target, confirmed: true});
  }
  return <Modal title={t.confirmTitle} onClose={onClose}><Form submit={run} onDone={onClose} onCancel={onClose} label={action}>
    <ul className="su-list">
      {programs.map(p => {
        const facts = FACTS[p.id], size = view.os === 'mac' ? facts.size.mac : facts.size.windows;
        return <li key={p.id} data-confirm={p.id}>
          <b>{NAMES[p.id]}</b>
          {p.state !== 'missing' ? <div className="mute sm">{t.turnOn}</div> : <>
            <div className="mute sm">{t.maker(facts.maker)} · {t.size(size)}</div>
            <div className="sm su-links">{facts.links.map(l => <Outside key={l.name} url={l.url}>{t[l.name]}</Outside>)}</div>
            {p.installer === 'page' && <div className="sm">{t.byPage}</div>}
            {p.problem === 'winget' && <div className="sm"><Outside url={WINGET_PAGE}>{t.getWinget}</Outside></div>}
          </>}
        </li>;
      })}
    </ul>
    {programs.some(p => p.id === 'sandboxes') && <p className="mute sm">{t.dockerSignIn}</p>}
    {toInstall.length > 0 && <><p className="mute sm">{t.mayAsk}</p><p className="sm">{t.agree}</p></>}
  </Form></Modal>;
}

export function SetupSettings() {
  const t = useWords(words), shared = useWords(common), setup = useSetup(), {view} = setup;
  const [asking, setAsking] = useState<'all' | SetupProgramId>();
  if (setup.absent) return null;
  const todo = view?.programs.filter(actionable) ?? [];
  return <div className="st-group" data-setup>
    <h2>{t.title}</h2>
    {setup.error !== undefined && <Failed error={setup.error} retry={() => void setup.reload()} />}
    {!view && setup.error === undefined && <div className="mute sm" role="status">{shared.loading}</div>}
    {view && <div className="st-card">
      {view.programs.map(p => <div key={p.id} className="st-row wrap" data-program={p.id}>
        <div className="grow st-text">
          <div>{NAMES[p.id]}</div>
          <div className="mute sm">{t[p.id]}</div>
          <SetupProblemText view={view} program={p} />
        </div>
        <Status kind={KINDS[p.state]}>{t[p.state]}</Status>
      </div>)}
      {view.job && <div className="st-row"><SetupProgress setup={setup} /></div>}
      {!view.job && view.programs.some(p => p.state !== 'ready' && p.state !== 'unsupported') && <div className="st-row wrap">
        {todo.length > 0 && <Button kind="pri" onClick={() => setAsking('all')}>{t.prepareAll}</Button>}
        <Button kind="sec" onClick={() => void setup.reload()}>{t.checkAgain}</Button>
      </div>}
      <EditRow label={t.details} action={shared.view}>
        {view.programs.map(p => <div key={p.id} className="su-detail" data-detail={p.id}>
          <span className="grow">{NAMES[p.id]} <span className="mute sm">{p.version ? t.version(p.version) : t[p.state]}</span></span>
          <span className="sm"><Outside url={FACTS[p.id].page}>{t.officialPage}</Outside></span>
          {!view.job && actionable(p) && <Button kind="sec" onClick={() => setAsking(p.id)}>{t.prepareOne(NAMES[p.id])}</Button>}
        </div>)}
      </EditRow>
    </div>}
    {asking && view && <SetupConfirm setup={setup} target={asking} onClose={() => setAsking(undefined)} />}
  </div>;
}

/** The model screen's "install Ollama". page: what it did before, for a server that cannot install. */
export function OllamaSetup({done, page}: {done(): void; page: {label: string; url: string}}) {
  const t = useWords(words), setup = useSetup(), {view} = setup;
  const [asking, setAsking] = useState(false);
  const program = view?.programs.find(p => p.id === 'ollama'), working = view?.job?.program === 'ollama';
  // The model screen reads again once the program is there, installed here or by hand. Not while it is still being
  // started: the screen would take this away with the step in it.
  useEffect(() => {if (program && program.state !== 'missing' && !working) done();}, [program?.state, working]);
  return <>
    {setup.error !== undefined && <Failed error={setup.error} />}
    {!view && !setup.absent && setup.error === undefined && <Button kind="pri" disabled>{t.installOllama}</Button>}
    {view?.job && <SetupProgress setup={setup} />}
    {view && program && !working && <SetupProblemText view={view} program={program} />}
    {(setup.absent || setup.error !== undefined && !view) &&
      <Button kind="pri" onClick={() => window.open(page.url, '_blank', 'noopener,noreferrer')}>{page.label}</Button>}
    {program && actionable(program) && !view!.job && <Button kind="pri" onClick={() => setAsking(true)}>{t.installOllama}</Button>}
    {asking && view && <SetupConfirm setup={setup} target="ollama" onClose={() => setAsking(false)} />}
  </>;
}
