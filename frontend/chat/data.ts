// The saved personal chats, read again whenever the open chats change. Chats with a model on this PC are kept
// apart (their own files) and join the same list here.
import {useEffect, useMemo} from 'react';
import type {ConversationItem, LocalChatItem} from '../../shared/conversations.js';
import type {RuntimeSnapshot} from '../../shared/workplace.js';
import type {Client} from '../core/client.js';
import {useLoad} from '../core/context.js';

export type ChatListItem = ConversationItem | LocalChatItem;
export type Conversations = {items: ChatListItem[] | undefined; error: unknown; reload(): Promise<void>};
export function useConversations(api: Client, snapshot: RuntimeSnapshot | null): Conversations {
  const saved = useLoad('conversations', async () => (await api.call('GET /api/workplace/conversations')).items
    .filter(item => item.kind === 'personal' && item.projectId === null));
  const local = useLoad('local-chats', async () => (await api.call('GET /api/local-chats')).chats);
  const open = snapshot?.desks.map(d => `${d.conversationId ?? ''}:${d.chat?.state ?? ''}:${d.chat?.busy ?? ''}`).join() ?? '';
  useEffect(() => {void saved.reload();}, [open, saved.reload]);
  // Newest first; the sort keeps the server's order of chats never used.
  const items = useMemo(() => saved.data && (local.data || local.error !== undefined)
    ? [...saved.data, ...local.data ?? []].sort((a, b) => (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? '')) : undefined,
  [saved.data, local.data, local.error]);
  const reload = useMemo(() => async () => {await Promise.all([saved.reload(), local.reload()]);}, [saved.reload, local.reload]);
  return {items, error: saved.error ?? local.error, reload};
}
