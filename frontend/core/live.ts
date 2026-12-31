// Live updates: app events (ids and statuses only) and the workplace socket that carries chat.
import {APP_EVENT, type AppEvent, type WorkplaceMessage} from '../../shared/app-api.js';
import type {RuntimeSnapshot} from '../../shared/workplace.js';
import type {Client} from './client.js';

/** null means the stream came back and events may have been missed: read everything again. */
export function watchEvents(listen: (event: AppEvent | null) => void): () => void {
  let source: EventSource, timer: ReturnType<typeof setTimeout>, lost = false;
  const open = () => {
    source = new EventSource('/api/events');
    source.addEventListener(APP_EVENT, message => {
      try {listen(JSON.parse((message as MessageEvent<string>).data) as AppEvent);} catch {}
    });
    source.onopen = () => {if (lost) listen(null); lost = false;};
    source.onerror = () => {
      lost = true;
      if (source.readyState === EventSource.CLOSED) timer = setTimeout(open, 3000);
    };
  };
  open();
  return () => {clearTimeout(timer); source.close();};
}

export const socketUrl = (path: string) => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`;

export function watchWorkplace(client: Client, listen: (snapshot: RuntimeSnapshot) => void, connected: (up: boolean) => void): () => void {
  let socket: WebSocket | undefined, timer: ReturnType<typeof setTimeout>, wait = 500, closed = false;
  const again = () => {
    if (closed) return;
    connected(false);
    client.forget();
    timer = setTimeout(open, wait);
    wait = Math.min(wait * 2, 5000);
  };
  async function open() {
    try {
      const token = await client.token();
      if (closed) return;
      socket = new WebSocket(socketUrl('/api/workplace/events'), ['agent-world', token]);
      socket.onopen = () => {wait = 500; connected(true);};
      socket.onmessage = message => {
        try {
          const value = JSON.parse(String(message.data)) as WorkplaceMessage;
          if (value.type === 'snapshot') listen(value.snapshot);
        } catch {}
      };
      socket.onclose = again;
    } catch {again();}
  }
  void open();
  return () => {closed = true; clearTimeout(timer); socket?.close();};
}
