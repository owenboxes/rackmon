// Past chats in the left list: open, rename, delete.
import {useEffect, useState} from 'react';
import type {ConversationItem} from '../../shared/conversations.js';
import {ApiFailure} from '../core/client.js';
import {useApp, useWords} from '../core/context.js';
import {stopChat} from './logic.js';
import {common} from '../i18n/common.js';
import {Button, Confirm, Empty, Failed, InlineName, RowMenu} from '../ui/index.js';
import {words} from './words.js';

const PAGE = 30;
// First lines already read, so titles do not blink when the list comes back.
const known: Record<string, string> = {};
const asked = new Set<string>();
export function ChatList() {
  const {api, chats, route, navigate, newChat, snapshot} = useApp(), shared = useWords(common), t = useWords(words);
  const [count, setCount] = useState(PAGE), [topics, setTopics] = useState<Record<string, string>>(known);
  const [renaming, setRenaming] = useState<string | null>(null), [removingId, setRemoving] = useState<string | null>(null);
  // Looked up each time, so a retry uses the list as it is now.
  const removing = chats.items?.find(item => item.id === removingId);
  const shown = chats.items?.slice(0, count) ?? [];
  const current = route.view === 'chat' ? route.conversation : undefined;
  useEffect(() => {
    void (async () => {
      for (const item of shown) {
        const key = `${item.id}:${item.lastUsedAt}`;
        if (item.customName !== null || asked.has(key)) continue;
        asked.add(key);
        try {
          const {topic} = await api.call('GET /api/workplace/conversations/:conversation/topic', {params: {conversation: item.id}});
          if (topic) {known[item.id] = topic; setTopics({...known});}
        } catch {asked.delete(key);}
      }
    })();
  }, [chats.items, count]);
  const title = (item: ConversationItem) => item.customName ?? topics[item.id] ?? t.untitled;

  // A refused change usually means the list is old, so it is read again either way.
  async function rename(item: ConversationItem, value: string) {
    try {
      await api.call('POST /api/workplace/conversations/:conversation/name', {params: {conversation: item.id},
        request: {customName: value.trim() || null, expectedCustomName: item.customName}});
    } finally {await chats.reload();}
  }
  async function remove(item: ConversationItem) {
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
    <Button onClick={newChat}>{shared.newChat}</Button>
    <h4>{shared.recent}</h4>
    {chats.error !== undefined && <Failed error={chats.error} retry={() => void chats.reload()} />}
    {chats.items?.length === 0 && <Empty>{shared.noChats}</Empty>}
    {shown.map(item => renaming === item.id
      ? <InlineName key={item.id} label={t.rename} value={title(item)} save={value => rename(item, value)} onClose={() => setRenaming(null)} />
      : <RowMenu key={item.id} name={title(item)} current={current === item.id} open={() => navigate({view: 'chat', conversation: item.id})}
          actions={[{label: shared.rename, run: () => setRenaming(item.id)}, {label: shared.remove, run: () => setRemoving(item.id)}]} />)}
    {(chats.items?.length ?? 0) > count && <Button onClick={() => setCount(count + PAGE)}>{shared.more}</Button>}
    {removing && <Confirm title={t.deleteTitle} body={busy ? t.busyDelete : t.deleteBody(title(removing))} action={shared.remove}
      run={() => remove(removing)} onClose={() => setRemoving(null)} />}
  </>;
}
