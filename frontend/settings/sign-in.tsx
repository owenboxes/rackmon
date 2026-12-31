// Signing in to one AI. Claude and Codex open a browser; Antigravity asks in a small terminal.
import {useEffect, useRef, useState} from 'react';
import type {AuthTerminalInput, AuthTerminalMessage} from '../../shared/app-api.js';
import type {ProviderId} from '../../shared/workplace.js';
import {AI_NAMES} from '../core/auth.js';
import {errorText} from '../core/client.js';
import {useApp, useWords} from '../core/context.js';
import {socketUrl} from '../core/live.js';
import {Button, Modal} from '../ui/index.js';
import {common} from '../i18n/common.js';
import {words} from './words.js';

// Terminal colour and cursor codes. The output stays on this screen only: it is never stored or logged.
const CODES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b.|\r/g;

export function SignIn({provider}: {provider: ProviderId}) {
  const {api, auth, lang} = useApp(), t = useWords(words);
  const [busy, setBusy] = useState(false), [note, setNote] = useState<string | null>(null), [terminal, setTerminal] = useState(false);
  async function signIn() {
    setBusy(true);
    setNote(null);
    try {
      const answer = await api.call('POST /api/workplace/auth/login', {request: {provider}});
      if (!answer.ok) setNote(answer.error === 'busy' ? t.busy : t.notSignedIn);
      else if (answer.action === 'terminal') setTerminal(true);
      else {
        auth.set(provider, answer.status);
        if (answer.status !== 'authenticated') setNote(t.notSignedIn);
      }
    } catch (error) {setNote(errorText(error, lang));}
    setBusy(false);
  }
  return <>
    <Button kind="sec" disabled={busy} onClick={() => void signIn()}>{t.signIn}</Button>
    {busy && <span className="mute sm" role="status">{t.signingIn}</span>}
    {note && <span className="err sm" role="alert">{note}</span>}
    {terminal && <LoginTerminal name={AI_NAMES[provider]} onClose={() => {setTerminal(false); void auth.check(provider);}} />}
  </>;
}

function LoginTerminal({name, onClose}: {name: string; onClose(): void}) {
  const {api} = useApp(), t = useWords(words), shared = useWords(common);
  const [output, setOutput] = useState(''), [line, setLine] = useState(''), [ended, setEnded] = useState(false);
  const socket = useRef<WebSocket>(null), screen = useRef<HTMLPreElement>(null);
  useEffect(() => {
    let closed = false;
    void api.token().then(token => {
      if (closed) return;
      const next = new WebSocket(socketUrl('/api/workplace/auth/terminal'), ['agent-world', token]);
      socket.current = next;
      next.onmessage = event => {
        const message = JSON.parse(String(event.data)) as AuthTerminalMessage;
        if (message.type === 'output') setOutput(old => (old + message.data).slice(-8000));
        else if (message.type === 'exit') setEnded(true);
        else setOutput(old => old + '\n' + message.message);
      };
      next.onclose = () => setEnded(true);
    }, () => setEnded(true));
    return () => {closed = true; socket.current?.close();};
  }, []);
  useEffect(() => {screen.current!.scrollTop = screen.current!.scrollHeight;}, [output]);
  const press = (data: string) => {
    const message: AuthTerminalInput = {type: 'input', data};
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify(message));
  };
  return <Modal title={t.terminal(name)} onClose={onClose}>
    <pre ref={screen} className="screen" tabIndex={0}>{output.replace(CODES, '')}</pre>
    {ended ? <div role="status" className="mute sm">{t.ended}</div> :
      <form className="bar" onSubmit={event => {event.preventDefault(); press(line + '\r'); setLine('');}}>
        <input className="grow" autoFocus aria-label={t.input} autoComplete="off" value={line} onChange={event => setLine(event.target.value)} />
        <button type="submit" className="sec">{t.enter}</button>
        <Button kind="sec" onClick={() => press('\x1b[A')}>{t.up}</Button>
        <Button kind="sec" onClick={() => press('\x1b[B')}>{t.down}</Button>
      </form>}
    <div className="bar"><span className="sp" /><Button onClick={onClose}>{shared.close}</Button></div>
  </Modal>;
}
