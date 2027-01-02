/**
 * The delegation log as the page reads and changes it (PAN-8211). One filter goes to the page of rows,
 * the numbers and the export, so all three always show the same delegations. The filter is in the URL.
 */
import { useEffect, useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { DelegationCancelAnswer, DelegationLogDetail, DelegationLogOutcome, DelegationLogPage, DelegationLogRecord, DelegationLogSummary } from '@overdeck/contracts';

import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';

const LOG = '/api/agent-directory/log';
export const DELEGATION_LOG_KEY = 'delegation-log';
export const LOG_DAYS = ['1', '7', '30', 'all'] as const;
export type LogDays = (typeof LOG_DAYS)[number];

export interface LogFilter {
  days: LogDays;
  project: string;
  caller: string;
}

export class LogError extends Error {
  constructor(readonly status: number) {
    super(`The delegation log answered ${status}`);
  }
}

/** `path` with the filter, for a request or a link. */
export function logUrl(path: string, { days, project, caller }: LogFilter, cursor?: string): string {
  const query = new URLSearchParams();
  if (days !== 'all') query.set('windowHours', String(Number(days) * 24));
  if (project) query.set('projectKey', project);
  if (caller) query.set('callerId', caller);
  if (cursor) query.set('cursor', cursor);
  return `${LOG}${path}${query.size > 0 ? `?${query}` : ''}`;
}

/** The rows wait for the numbers, but not longer than this. */
export const SUMMARY_MS = 10_000;

async function read<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new LogError(response.status);
  return response.json() as Promise<T>;
}

async function readSummary(filter: LogFilter): Promise<DelegationLogSummary> {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(), SUMMARY_MS);
  try {
    return await read<DelegationLogSummary>(logUrl('/summary', filter), late.signal);
  } finally {
    clearTimeout(timer);
  }
}

// Without a connection a request fails at once and says so, and the next interval asks again.
const POLITE = { retry: false, networkMode: 'always', refetchIntervalInBackground: false } as const;

// Without a kept answer (`gcTime: 0`), a filter that is chosen again shows what is true now, not what it showed before.
export function useLogRows(filter: LogFilter) {
  return useInfiniteQuery({
    ...POLITE,
    queryKey: [DELEGATION_LOG_KEY, 'rows', filter],
    queryFn: ({ pageParam }) => read<DelegationLogPage>(logUrl('', filter, pageParam)),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: ({ nextCursor }) => nextCursor ?? undefined,
    refetchInterval: 5_000,
    gcTime: 0,
  });
}

export function useLogSummary(filter: LogFilter) {
  return useQuery({
    ...POLITE,
    queryKey: [DELEGATION_LOG_KEY, 'summary', filter],
    queryFn: () => readSummary(filter),
    refetchInterval: 15_000,
    gcTime: 0,
  });
}

/** One delegation with what the list leaves out: the whole task, the exception and the review route. */
export function useLogDetail(id: string | null) {
  return useQuery({ ...POLITE, queryKey: [DELEGATION_LOG_KEY, 'detail', id], queryFn: () => read<DelegationLogDetail>(`${LOG}/${encodeURIComponent(id!)}`), enabled: id !== null });
}

const NEWEST_MS = 15_000;

/** The newest delegation of a caller or of a worker (PAN-8208); null when there is none. A reader without access is not asked again. */
export function useNewestDelegation(of: { callerId: string } | { workerId: string }, follow: boolean) {
  return useQuery({
    ...POLITE,
    queryKey: [DELEGATION_LOG_KEY, 'newest', of],
    queryFn: async () => (await read<DelegationLogPage>(`${LOG}?${new URLSearchParams({ ...of, limit: '1' })}`)).records[0] ?? null,
    refetchInterval: ({ state: { error } }) => (follow && !(error instanceof LogError && (error.status === 401 || error.status === 403)) ? NEWEST_MS : false),
  });
}

const WAITING_MS = 5_000;

/**
 * What a caller asked for and nobody has started yet (PAN-8212), oldest first. It is asked for again while something is not started, and
 * when the newest delegation of this caller changes; so somebody who never waits costs one request for each delegation.
 */
export function useWaitingDelegations(callerId: string, follow: boolean) {
  const { data: newest } = useNewestDelegation({ callerId }, follow);
  const key = [DELEGATION_LOG_KEY, 'waiting', callerId];
  return useQuery({
    ...POLITE,
    queryKey: [...key, newest?.id, newest?.revision],
    queryFn: async () => (await read<DelegationLogPage>(`${LOG}?${new URLSearchParams({ callerId, state: 'queued', limit: '20' })}`)).records.toReversed(),
    enabled: newest != null,
    refetchInterval: ({ state: { data } }) => (data?.length ? WAITING_MS : false),
    // The jobs of another caller are never shown in between.
    placeholderData: (previous: DelegationLogRecord[] | undefined, query) => (query?.queryKey[2] === callerId ? previous : undefined),
  });
}

/** Allows one refused job. Throws an error with words for the person. */
export async function allowDelegation(id: string, reason: string): Promise<void> {
  const response = await fetch(`${LOG}/${encodeURIComponent(id)}/allow`, {
    method: 'POST', credentials: 'include', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify({ reason }),
  }).catch(() => { throw new Error('This did not reach Overdeck. Nothing was allowed.'); });
  if (response.ok) return;
  const { error } = await response.json().catch(() => ({})) as { error?: string };
  throw new Error(response.status === 403 ? 'Only the person who runs this Overdeck can allow this, in their own sign-in.' : error ?? 'Nothing was allowed. Try again.');
}

/** Cancels what the operator saw. The server decides; a refusal says how the delegation is now. */
export async function cancelDelegation({ id, revision }: DelegationLogRecord): Promise<DelegationCancelAnswer> {
  const response = await fetch(`${LOG}/${encodeURIComponent(id)}/cancel`, {
    method: 'POST', credentials: 'include', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify({ revision }),
  });
  if (!response.ok && response.status !== 409) throw new LogError(response.status);
  return response.json() as Promise<DelegationCancelAnswer>;
}

/** Stops the worker of a running delegation with the stop route it has anyway. */
/** False when the work had ended before. */
export async function stopDelegatedWorker({ route, workerId }: DelegationLogRecord): Promise<boolean> {
  const response = await fetch(`/api/${route === 'machine' ? 'fleet/' : ''}workers/${encodeURIComponent(workerId!)}/stop`, {
    method: 'POST', credentials: 'include', headers: await dashboardMutationJsonHeaders(), body: '{}',
  });
  if (!response.ok) throw new LogError(response.status);
  return (await response.json() as { stopped?: boolean }).stopped !== false;
}

export const OUTCOME_TEXT: Record<DelegationLogOutcome, string> = {
  completed: 'Done',
  refused: 'Refused by Overdeck',
  rejected: 'Refused by the target',
  failed: 'Failed',
  'timed-out': 'Out of time',
  lost: 'Lost',
  'not-delivered': 'Not sent',
  'unknown-delivery': 'Not known whether it arrived',
  canceled: 'Canceled',
  stopped: 'Stopped',
  'needs-input': 'Needs an answer',
  'needs-sign-in': 'Needs your sign-in',
  'waits-for-owner': 'Waits for the owner there',
};
const RED: ReadonlySet<DelegationLogOutcome> = new Set(['failed', 'timed-out', 'lost', 'not-delivered', 'unknown-delivery']);

export function stateOf({ state, queue, outcome }: DelegationLogRecord): { text: string; tone: string } {
  if (state === 'queued') return { text: queue === null ? 'Starting' : `Waiting, number ${queue.position} in line`, tone: 'text-state-waiting' };
  if (outcome === null) return { text: 'Running', tone: 'text-state-live' };
  if (RED.has(outcome)) return { text: OUTCOME_TEXT[outcome], tone: 'text-state-stuck' };
  if (outcome === 'needs-input' || outcome === 'needs-sign-in') return { text: OUTCOME_TEXT[outcome], tone: 'text-state-needs-you' };
  if (outcome === 'waits-for-owner') return { text: OUTCOME_TEXT[outcome], tone: 'text-state-waiting' };
  return { text: OUTCOME_TEXT[outcome], tone: outcome === 'completed' ? 'text-state-done' : 'text-muted-foreground' };
}

function readFilter(): LogFilter {
  const params = new URLSearchParams(window.location.search);
  const days = params.get('days') as LogDays;
  return { days: LOG_DAYS.includes(days) ? days : '7', project: params.get('logProject') ?? '', caller: params.get('askedBy') ?? '' };
}

const openedInUrl = (): string | null => new URLSearchParams(window.location.search).get('delegation');

/** The delegation that a link opens (`delegation=` in the URL), and how to close it. */
export function useOpenedDelegation(): [string | null, () => void] {
  const [id, setId] = useState(openedInUrl);
  useEffect(() => {
    const onPopState = () => setId(openedInUrl());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  return [id, () => {
    const url = new URL(window.location.href);
    url.searchParams.delete('delegation');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    setId(null);
  }];
}

export function useLogFilter(): [LogFilter, (patch: Partial<LogFilter>) => void] {
  const [filter, setFilter] = useState(readFilter);
  useEffect(() => {
    const onPopState = () => setFilter(readFilter());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  return [filter, (patch) => {
    const next = { ...filter, ...patch };
    const url = new URL(window.location.href);
    for (const [name, value] of [['days', next.days === '7' ? '' : next.days], ['logProject', next.project], ['askedBy', next.caller]] as const) {
      if (value) url.searchParams.set(name, value);
      else url.searchParams.delete(name);
    }
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    setFilter(next);
  }];
}
