// Sign-in state of each AI, shared by the chat input and the settings screen.
import {useCallback, useEffect, useRef, useState} from 'react';
import type {AuthStatus} from '../../shared/onboarding.js';
import type {ProviderId, ProviderInfo} from '../../shared/workplace.js';
import type {Client} from './client.js';

export const AI_NAMES: Record<ProviderId, string> = {'claude-code': 'Claude', codex: 'Codex', antigravity: 'Antigravity'};
export type Auth = {status: Partial<Record<ProviderId, AuthStatus | 'checking'>>; check(id: ProviderId): Promise<void>;
  set(id: ProviderId, status: AuthStatus): void};

export function useAuth(api: Client, providers: ProviderInfo[] | undefined): Auth {
  const [status, setStatus] = useState<Auth['status']>({}), asked = useRef(new Set<ProviderId>());
  const set = useCallback((id: ProviderId, value: AuthStatus | 'checking') => setStatus(old => ({...old, [id]: value})), []);
  const check = useCallback(async (id: ProviderId) => {
    set(id, 'checking');
    try {
      for (let attempt = 0; ; attempt++) {
        const answer = await api.call('POST /api/workplace/auth/status', {request: {provider: id}});
        // Just after a sign-in window closes its process may still be ending.
        if (!answer.ok && answer.error === 'busy' && attempt < 5) {await new Promise(done => setTimeout(done, 700)); continue;}
        return set(id, answer.ok ? answer.status : 'unknown');
      }
    } catch {set(id, 'unknown');}
  }, [api, set]);
  useEffect(() => {
    for (const provider of providers ?? []) if (provider.available && !asked.current.has(provider.id)) {
      asked.current.add(provider.id);
      void check(provider.id);
    }
  }, [providers, check]);
  return {status, check, set};
}
