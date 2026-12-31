// The saved personal chats, read again whenever the open chats change.
import {useEffect} from 'react';
import type {ConversationItem} from '../../shared/conversations.js';
import type {RuntimeSnapshot} from '../../shared/workplace.js';
import type {Client} from '../core/client.js';
import {useLoad} from '../core/context.js';

export type Conversations = {items: ConversationItem[] | undefined; error: unknown; reload(): Promise<void>};
export function useConversations(api: Client, snapshot: RuntimeSnapshot | null): Conversations {
  const {data, error, reload} = useLoad('conversations', async () => (await api.call('GET /api/workplace/conversations')).items
    .filter(item => item.kind === 'personal' && item.projectId === null));
  const open = snapshot?.desks.map(d => `${d.conversationId ?? ''}:${d.chat?.state ?? ''}:${d.chat?.busy ?? ''}`).join() ?? '';
  useEffect(() => {void reload();}, [open, reload]);
  return {items: data, error, reload};
}
