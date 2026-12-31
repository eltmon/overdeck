/** PAN-8187 WI-3: the Bots page's client for who may ask a managed bot, and for the steps that wait for the operator. */
import { useQuery } from '@tanstack/react-query';
import type { ManagedBotAuthorityOverview, ManagedBotEffect, ManagedBotGrant, ManagedBotJobRight, ManagedBotPrincipal } from '@overdeck/contracts';

import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import { UNREACHABLE } from './managedBotsApi';

export const MANAGED_BOT_AUTHORITY_QUERY_KEY = ['managed-bot-authority'] as const;

export interface AuthorityFailure {
  code: string;
  error: string;
  /** What became of the step, when it could not be decided any more. */
  effect?: Pick<ManagedBotEffect, 'id' | 'status' | 'code'>;
}
export type AuthorityAnswer<T> = { ok: true; value: T } | { ok: false; failure: AuthorityFailure };

/** Null for a viewer who may not see it; nothing is shown then. */
async function loadAuthority(): Promise<ManagedBotAuthorityOverview | null> {
  const response = await fetch('/api/managed-bots/authority').catch(() => null);
  if (!response) throw new Error(UNREACHABLE);
  if (response.status === 403) return null;
  const body = (await response.json().catch(() => null)) as (ManagedBotAuthorityOverview & { error?: string }) | null;
  if (!response.ok || !Array.isArray(body?.waiting)) throw new Error(body?.error ?? `Request failed (${response.status})`);
  return body;
}

/** `load: false` reads what the section on the same page has loaded, and asks for nothing itself. */
export function useManagedBotAuthority({ load = true }: { load?: boolean } = {}) {
  // `networkMode`: as the list of bots, a browser without a network must say that it cannot reach Overdeck.
  return useQuery({ queryKey: MANAGED_BOT_AUTHORITY_QUERY_KEY, queryFn: loadAuthority, enabled: load, refetchInterval: 5000, retry: false, networkMode: 'always' });
}

async function send<T>(path: string, body: Record<string, unknown>, key: string): Promise<AuthorityAnswer<T>> {
  try {
    const response = await fetch(path, { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify(body) });
    const answer = (await response.json().catch(() => null)) as (Record<string, unknown> & Partial<AuthorityFailure>) | null;
    if (response.ok && answer?.[key]) return { ok: true, value: answer[key] as T };
    return { ok: false, failure: { code: answer?.code ?? 'request-failed', error: answer?.error ?? `Request failed (${response.status})`, ...(answer?.effect ? { effect: answer.effect } : {}) } };
  } catch {
    return { ok: false, failure: { code: 'unreachable', error: UNREACHABLE } };
  }
}

/** The digest says which exact step was on the screen. */
export const decideEffect = (effect: ManagedBotEffect, decision: 'approve' | 'deny') =>
  send<Pick<ManagedBotEffect, 'id' | 'status' | 'code'>>(`/api/managed-bots/effects/${effect.id}/decide`, { decision, digest: effect.digest }, 'effect');

export const revokeGrant = (grant: ManagedBotGrant) => send<ManagedBotGrant>(`/api/managed-bots/grants/${grant.id}/revoke`, {}, 'grant');

export const addGrant = (botId: string, principal: ManagedBotPrincipal, rights: ManagedBotJobRight[], projects: string[] | null, expiresInHours: number | null) =>
  send<ManagedBotGrant>(`/api/managed-bots/${botId}/grants`, { principal, rights, projects, expiresInHours }, 'grant');
