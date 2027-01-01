// Past chats in the left list: open, rename, delete.
import {useEffect, useState} from 'react';
import {ApiFailure} from '../core/client.js';
import {useApp, useWords} from '../core/context.js';
import type {ChatListItem} from './data.js';
import {stopChat, waitingChats} from './logic.js';
import {common, goalWords} from '../i18n/common.js';
import {Icon} from '../ui/icons.js';
import {Button, Confirm, Empty, Failed, InlineName, RowMenu} from '../ui/index.js';
import {SearchButton} from '../ui/search.js';
import {words} from './words.js';

const PAGE = 30;
// First lines already read, so titles do not blink when the list comes back.
const known: Record<string, string> = {};
const asked = new Set<string>();
/** The first lines of the chats without a name of their own, for the list and the search. */
export function useTopics(items: ChatListItem[] | undefined, count: number) {
  const {api} = useApp(), [topics, setTopics] = useState<Record<string, string>>(known);
  useEffect(() => {
    void (async () => {
      for (const item of items?.slice(0, count) ?? []) {
        const key = `${item.id}:${item.lastUsedAt}`;
        if (item.kind === 'local' || item.customName !== null || asked.has(key)) continue;
        asked.add(key);
        try {
          const {topic} = await api.call('GET /api/workplace/conversations/:conversation/topic', {params: {conversation: item.id}});
          if (topic) {known[item.id] = topic; setTopics({...known});}
        } catch {asked.delete(key);}
      }
    })();
  }, [items, count]);
  // What another reader of the same lines already has shows at once.
  const local = items?.flatMap(item => item.kind === 'local' && item.title ? [[item.id, item.title]] : []) ?? [];
  return {...topics, ...known, ...Object.fromEntries(local) as Record<string, string>};
}
export function ChatList() {
  const {api, chats, route, navigate, newChat, snapshot} = useApp(), shared = useWords(common), t = useWords(words);
  const needsYou = useWords(goalWords)['needs-user'], waiting = new Set(waitingChats(snapshot).map(d => d.conversationId));
  const [count, setCount] = useState(PAGE), topics = useTopics(chats.items, count);
  const [renaming, setRenaming] = useState<string | null>(null), [removingId, setRemoving] = useState<string | null>(null);
  // Looked up each time, so a retry uses the list as it is now.
  const removing = chats.items?.find(item => item.id === removingId);
  const shown = chats.items?.slice(0, count) ?? [];
  const current = route.view === 'chat' ? route.conversation : undefined;
  const title = (item: ChatListItem) => item.kind === 'local' && item.unreadable ? t.unreadableChat
    : item.customName ?? topics[item.id] ?? t.untitled;

  // A refused change usually means the list is old, so it is read again either way.
  async function rename(item: ChatListItem, value: string) {
    try {
      if (item.kind === 'local') await api.call('POST /api/local-chats/:id/name', {params: {id: item.id}, request: {customName: value.trim() || null}});
      else await api.call('POST /api/workplace/conversations/:conversation/name', {params: {conversation: item.id},
        request: {customName: value.trim() || null, expectedCustomName: item.customName}});
    } finally {await chats.reload();}
  }
  async function remove(item: ChatListItem) {
    if (item.kind === 'local') {
      // The server refuses while it answers.
      try {
        await api.call('POST /api/local-chats/:id/delete', {params: {id: item.id}, request: {}});
        if (current === item.id) newChat();
      } finally {await chats.reload();}
      return;
    }
    // The server refuses to delete a chat that is open, so an idle one is closed first.
    const desk = snapshot?.desks.find(d => d.conversationId === item.id && d.chat?.state === 'running');
    if (desk?.chat?.busy) throw new ApiFailure(t.busyDelete, undefined, 409);
    if (desk) await stopChat(api, desk);
    try {
      await api.call('POST /api/workplace/conversations/:conversation/delete', {params: {conversation: item.id},
        request: {expectedState: item.stateKey}});
      if (current === item.id) newChat();
    } finally {await chats.reload();}
  }
  const busy = !!removing && !!snapshot?.desks.some(d => d.conversationId === removing.id && d.chat?.busy);

  return <>
    <Button aria-label={shared.newChat} onClick={newChat}><Icon name="plus" /><span className="aw-label">{shared.newChat.replace('+ ', '')}</span></Button>
    <SearchButton />
    <h4>{shared.recent}</h4>
    {chats.error !== undefined && <Failed error={chats.error} retry={() => void chats.reload()} />}
    {chats.items?.length === 0 && <Empty>{shared.noChats}</Empty>}
    {shown.map(item => renaming === item.id
      ? <InlineName key={item.id} label={t.rename} value={title(item)} save={value => rename(item, value)} onClose={() => setRenaming(null)} />
      : <RowMenu key={item.id} name={title(item)} icon={<Icon name="chat" />} current={current === item.id} waiting={waiting.has(item.id) ? needsYou : undefined} open={() => navigate({view: 'chat', conversation: item.id})}
          actions={[...item.kind === 'local' && item.unreadable ? [] : [{label: shared.rename, run: () => setRenaming(item.id)}],
            {label: shared.remove, run: () => setRemoving(item.id)}]} />)}
    {(chats.items?.length ?? 0) > count && <Button onClick={() => setCount(count + PAGE)}>{shared.more}</Button>}
    {removing && <Confirm title={t.deleteTitle} body={busy ? t.busyDelete : t.deleteBody(title(removing))} action={shared.remove}
      run={() => remove(removing)} onClose={() => setRemoving(null)} />}
  </>;
}
