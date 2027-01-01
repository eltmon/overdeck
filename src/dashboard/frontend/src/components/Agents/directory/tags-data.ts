/**
 * Who is good for what, as the page reads and changes it (PAN-8207). The server decides what the viewer may
 * see and change. The filter is in the URL, and it is the rule that `pan agents list` and `list_agents` use.
 */
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { DelegationLimitChange, DelegationTarget, DelegationTargetsResponse, FleetPolicyView, RegistryPreview, RegistryView, TargetChange } from '@overdeck/contracts';

import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';

const DIRECTORY = '/api/agent-directory';
export const TARGETS_KEY = 'agent-targets';

/** `message` is a sentence for the reader; the server never puts what the viewer may not see in it. */
export class TagsError extends Error {
  constructor(readonly status: number, readonly code: string | null, message: string) {
    super(message);
  }
}

export async function request<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    throw new TagsError(0, null, 'Overdeck could not be reached. Try again.');
  }
  const body = await response.json().catch(() => null) as (T & { code?: string; error?: string }) | null;
  if (response.ok && body !== null) return body;
  throw new TagsError(response.status, body?.code ?? null, body?.error ?? 'Overdeck could not do this. Try again.');
}

export const call = <T>(path: string, init?: RequestInit): Promise<T> => request<T>(`${DIRECTORY}${path}`, init);

export const change = async <T>(method: 'POST' | 'DELETE', path: string, body: unknown = {}): Promise<T> =>
  call<T>(path, { method, credentials: 'include', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify(body) });

// Without a connection a request fails at once and says so, and the next interval asks again.
export const POLITE = { retry: false, networkMode: 'always', refetchIntervalInBackground: false } as const;

export const useTargets = () => useQuery({ ...POLITE, queryKey: [TARGETS_KEY, 'list'], queryFn: () => call<DelegationTargetsResponse>('/targets'), refetchInterval: 30_000 });

export const useTargetHistory = (id: string, revision: number) => useQuery({
  ...POLITE, queryKey: [TARGETS_KEY, 'history', id, revision], queryFn: () => call<{ changes: TargetChange[] }>(`/targets/history?id=${encodeURIComponent(id)}`),
});

export const useLimitHistory = (id: string, revision: number) => useQuery({
  ...POLITE, queryKey: [TARGETS_KEY, 'limit-history', id, revision], queryFn: () => call<{ changes: DelegationLimitChange[] }>(`/targets/limit/history?id=${encodeURIComponent(id)}`),
});

export const useRegistry = () => useQuery({ ...POLITE, queryKey: [TARGETS_KEY, 'registry'], queryFn: () => call<{ registry: RegistryView | null }>('/registry'), refetchInterval: 60_000 });

/** The policy of a project, or of the operator. It has the key of the targets, so an edit of a tag reads it again too. */
export const usePolicy = (project: string) => useQuery({
  ...POLITE, queryKey: [TARGETS_KEY, 'policy', project], queryFn: () => call<FleetPolicyView>(`/policy${project ? `?projectKey=${encodeURIComponent(project)}` : ''}`), refetchInterval: 30_000,
});

export const editTarget = (body: { id: string; revision: number; tags: string[]; description: string }) => change<{ revision: number }>('POST', '/targets/edit', body);
/** `limit: null` is the standard of its kind. */
export const setLimit = (body: { id: string; revision: number; limit: number | null; waitMinutes: number }) => change<{ revision: number }>('POST', '/targets/limit', body);
export const previewRegistry = (url: string) => change<RegistryPreview>('POST', '/registry/preview', { url });
export const importRegistry = ({ url, digest, version }: RegistryPreview) => change<{ registry: RegistryView }>('POST', '/registry/import', { url, digest, version });
export const refreshRegistry = () => change<{ registry: RegistryView }>('POST', '/registry/refresh');
export const removeRegistry = () => change<{ registry: null }>('DELETE', '/registry');

/** What the operator said about a target. The rest comes from a registry, a profile or a card. */
export function ownValues({ tags, description, descriptionOrigin }: DelegationTarget): { tags: string; description: string } {
  return {
    tags: tags.filter(({ origins }) => origins.includes('operator')).map(({ tag }) => tag).join(', '),
    description: descriptionOrigin === 'operator' ? description ?? '' : '',
  };
}

export const splitTags = (text: string): string[] => text.split(/[,\n]/).map((tag) => tag.trim()).filter((tag) => tag !== '');

/** One change in words: `added gpu; took away docker; description: “Renders films.”` */
export function changeText({ before, after }: Pick<TargetChange, 'before' | 'after'>): string {
  const added = after.tags.filter((tag) => !before.tags.includes(tag));
  const gone = before.tags.filter((tag) => !after.tags.includes(tag));
  return [
    ...(added.length > 0 ? [`added ${added.join(', ')}`] : []),
    ...(gone.length > 0 ? [`took away ${gone.join(', ')}`] : []),
    ...(before.description === after.description ? [] : [after.description === null ? 'took the description away' : `description: “${after.description}”`]),
  ].join('; ');
}

export interface TargetView { capability: string; computer: string; available: boolean }

function readView(): TargetView {
  const params = new URLSearchParams(window.location.search);
  return { capability: params.get('capability') ?? '', computer: params.get('computer') ?? '', available: params.get('available') === '1' };
}

export function useTargetView(): [TargetView, (patch: Partial<TargetView>) => void] {
  const [view, setView] = useState(readView);
  useEffect(() => {
    const onPopState = () => setView(readView());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  return [view, (patch) => {
    const next = { ...view, ...patch };
    const url = new URL(window.location.href);
    for (const [name, value] of [['capability', next.capability], ['computer', next.computer], ['available', next.available ? '1' : '']] as const) {
      if (value) url.searchParams.set(name, value);
      else url.searchParams.delete(name);
    }
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    setView(next);
  }];
}
