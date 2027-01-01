/** Playbooks as the page reads and changes them (PAN-8214). The server decides what the reader may see, start and decide. */
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { PlaybookList, PlaybookPreview, PlaybookRun, PlaybookRuns } from '@overdeck/contracts';

import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';
import { SUMMARY_MS } from './log-data';
import { POLITE, request, TagsError } from './tags-data';

const PLAYBOOKS = '/api/playbooks';
export const PLAYBOOKS_KEY = 'playbooks';

const post = async <T>(path: string, body: unknown = {}): Promise<T> =>
  request<T>(`${PLAYBOOKS}${path}`, { method: 'POST', credentials: 'include', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify(body) });

export const isPrivate = (error: unknown): boolean => error instanceof TagsError && (error.status === 401 || error.status === 403);
export const isOpen = ({ state }: PlaybookRun): boolean => state === 'running' || state === 'waiting';

/** The delegation log waits for the runs, but not longer than for its numbers. */
async function readRuns(issueId: string | null): Promise<PlaybookRuns> {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(), SUMMARY_MS);
  try {
    return await request<PlaybookRuns>(`${PLAYBOOKS}/runs?${new URLSearchParams(issueId === null ? { limit: '100' } : { issueId, limit: '20' })}`, { signal: late.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** The newest runs, of one issue or of all. A reader without access is not asked again. */
export const useRuns = (issueId: string | null, live: boolean, enabled = true) => useQuery({
  ...POLITE, queryKey: [PLAYBOOKS_KEY, 'runs', issueId], queryFn: () => readRuns(issueId), enabled,
  refetchInterval: ({ state: { data, error } }) => (isPrivate(error) ? false : data?.runs.some(isOpen) ? 5_000 : live ? 15_000 : false),
});

export const usePlaybooks = (project: string) => useQuery({
  ...POLITE, queryKey: [PLAYBOOKS_KEY, 'list', project], queryFn: () => request<PlaybookList>(`${PLAYBOOKS}${project ? `?projectKey=${encodeURIComponent(project)}` : ''}`), refetchInterval: 30_000,
});

/** A playbook that is there, or a text that is not saved, such as one from a template. */
export type PreviewOf = { readonly playbook: string } | { readonly text: string };

/** Who would get each step now. It is a POST because a text can be long, and it starts nothing. */
export const usePreview = (of: PreviewOf, project: string) => useQuery({
  ...POLITE, queryKey: [PLAYBOOKS_KEY, 'preview', project, of], queryFn: () => post<PlaybookPreview>('/preview', { ...of, ...(project ? { projectKey: project } : {}) }),
  // Who can take a step changes, so an old look is never shown again.
  gcTime: 0,
});

export const startRun = (body: { playbook: string; revision: number | null; issueId: string; inputs: Record<string, unknown> }) => post<{ run: PlaybookRun; isNew: boolean; message: string }>('/runs', body);

export type RunAction = { readonly kind: 'decide'; readonly digest: string; readonly approve: boolean } | { readonly kind: 'retry' | 'cancel' };

export async function changeRun(id: string, { kind, ...body }: RunAction): Promise<void> {
  try {
    await post(`/runs/${encodeURIComponent(id)}/${kind}`, body);
  } catch (error) {
    throw kind === 'decide' && isPrivate(error) ? new Error('Only the person who runs this Overdeck can decide this, in their own sign-in.') : error;
  }
}

export const runHref = (id: string): string => `/agents?view=playbooks&run=${encodeURIComponent(id)}`;

interface PlaybooksAt { project: string; run: string | null }
const readAt = (): PlaybooksAt => {
  const params = new URLSearchParams(window.location.search);
  return { project: params.get('playbooksOf') ?? '', run: params.get('run') };
};

/** Whose playbooks are shown and which run is open, both in the URL. */
export function usePlaybooksAt(): [PlaybooksAt, (patch: Partial<PlaybooksAt>) => void] {
  const [at, setAt] = useState(readAt);
  useEffect(() => {
    const onPopState = () => setAt(readAt());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  return [at, (patch) => {
    const next = { ...at, ...patch };
    const url = new URL(window.location.href);
    for (const [name, value] of [['playbooksOf', next.project], ['run', next.run]] as const) {
      if (value) url.searchParams.set(name, value);
      else url.searchParams.delete(name);
    }
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    setAt(next);
  }];
}
