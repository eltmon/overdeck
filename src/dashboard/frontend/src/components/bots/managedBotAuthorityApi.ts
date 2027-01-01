/**
 * PAN-8187 WI-3: the Bots page's client for who may ask a managed bot, and for the steps that wait for the operator.
 *
 * PAN-8200: a decision counts only for what the person sees now. It is never kept to be sent later: without a connection nothing is sent, and
 * one without an answer is given up. After a phone wakes up, nothing can be decided until the steps were read again (`useMayDecide`).
 */
import { useQuery } from '@tanstack/react-query';
import { create } from 'zustand';
import type { ManagedBotAuthorityOverview, ManagedBotEffect, ManagedBotGrant, ManagedBotJobRight, ManagedBotPrincipal } from '@overdeck/contracts';

import { deriveConnectionPhase, isWriteBlockedPhase, probeServerHealth, useConnectionState } from '../../lib/connectionState';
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

/** What was read before this moment is too old to decide about. */
const useReadSince = create<{ since: number }>(() => ({ since: 0 }));
const underWay = new Set<AbortController>();

/** A decision that is still under way is given up too: what became of it is read with the steps. */
export function readDecisionsAgain(): void {
  for (const controller of underWay) controller.abort();
  useReadSince.setState({ since: Date.now() });
}

/** Whether the steps on the screen are those that wait now. */
export function useMayDecide({ isError, dataUpdatedAt }: { isError: boolean; dataUpdatedAt: number }): boolean {
  const since = useReadSince((state) => state.since);
  return !isError && dataUpdatedAt >= since;
}

async function send<T>(path: string, body: Record<string, unknown>, key: string, signal?: AbortSignal): Promise<AuthorityAnswer<T>> {
  try {
    const response = await fetch(path, { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify(body), ...(signal ? { signal } : {}) });
    const answer = (await response.json().catch(() => null)) as (Record<string, unknown> & Partial<AuthorityFailure>) | null;
    if (response.ok && answer?.[key]) return { ok: true, value: answer[key] as T };
    return { ok: false, failure: { code: answer?.code ?? 'request-failed', error: answer?.error ?? `Request failed (${response.status})`, ...(answer?.effect ? { effect: answer.effect } : {}) } };
  } catch {
    return { ok: false, failure: { code: 'unreachable', error: UNREACHABLE } };
  }
}

type DecidedEffect = Pick<ManagedBotEffect, 'id' | 'status' | 'code'>;
export const NOT_SENT = 'Overdeck does not answer now, so nothing was decided. Nothing is sent later: decide again when it is back.';
/** An approved step runs before the answer comes, so this is longer than the steps take. */
const DECISION_MS = 120_000;

/** The page learns late that Overdeck is back, so one that seems to be away is asked. */
async function isAway(): Promise<boolean> {
  if (navigator.onLine === false) return true;
  const phase = deriveConnectionPhase(useConnectionState.getState());
  return isWriteBlockedPhase(phase) && !(phase === 'unreachable' && await probeServerHealth());
}

/** The digest says which exact step was on the screen. */
export async function decideEffect(effect: ManagedBotEffect, decision: 'approve' | 'deny'): Promise<AuthorityAnswer<DecidedEffect>> {
  if (await isAway()) return { ok: false, failure: { code: 'not-sent', error: NOT_SENT } };
  const controller = new AbortController();
  const giveUp = () => controller.abort();
  const timer = setTimeout(giveUp, DECISION_MS);
  underWay.add(controller);
  // The phone app looks for a way to the computer before it sends. Without a network that search would outlast what the person meant.
  window.addEventListener('offline', giveUp);
  const answer = await send<DecidedEffect>(`/api/managed-bots/effects/${effect.id}/decide`, { decision, digest: effect.digest }, 'effect', controller.signal);
  clearTimeout(timer);
  underWay.delete(controller);
  window.removeEventListener('offline', giveUp);
  return answer;
}

export const revokeGrant = (grant: ManagedBotGrant) => send<ManagedBotGrant>(`/api/managed-bots/grants/${grant.id}/revoke`, {}, 'grant');

export const addGrant = (botId: string, principal: ManagedBotPrincipal, rights: ManagedBotJobRight[], projects: string[] | null, expiresInHours: number | null) =>
  send<ManagedBotGrant>(`/api/managed-bots/${botId}/grants`, { principal, rights, projects, expiresInHours }, 'grant');
