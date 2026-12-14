/**
 * The dashboard client of team notes, the Team inbox and team presence (PAN-6521 R1-R7).
 *
 * Types mirror the server bodies of `src/dashboard/server/services/factory-social.ts`. Every request sends
 * `credentials: 'include'` (a teammate's `/team` page authenticates with its cookie), and every POST carries the
 * dashboard mutation headers (JSON content type and the CSRF token). A failed request throws a
 * `TeamSocialRequestError` with the HTTP status (0 for a network failure), the server's `code`, and its `error`
 * sentence when it answered with one.
 *
 * `useSharedProjectKeys()` answers which projects are shared with a team (from `GET /api/team/me`); every surface
 * that adds a Team entry point checks it, so a host with no shared project sees nothing new (NFR-1).
 * `usePresenceHeartbeat()` keeps the caller counted as here while a Team panel is open (D-10).
 *
 * Notes are plain text written by people. Render them as text, never as Markdown or HTML.
 */
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';

export const PRESENCE_HEARTBEAT_MS = 20_000;
export const NOTE_MAX_CHARS = 4000;

export type PrincipalView = { kind: 'member'; userId: string; login: string } | { kind: 'operator'; login: string | null };

export interface NoteView {
  id: string;
  author: PrincipalView;
  body: string;
  mentions: Array<{ key: string; login: string }>;
  createdAt: string;
}

export interface SubscriptionView {
  following: boolean;
  pinned: boolean;
  snoozedUntil: string | null;
}

export interface TaskNotesBody {
  projectKey: string;
  issueId: string;
  title: string | null;
  principal: PrincipalView;
  canPost: boolean;
  notes: NoteView[];
  subscription: SubscriptionView;
  viewers: Array<{ principal: PrincipalView; lastSeenAt: string }>;
  presenceOptIn: boolean;
}

export type InboxRow =
  | {
      id: string;
      noteId: string;
      reason: 'mention' | 'follow';
      createdAt: string;
      readAt: string | null;
      hidden: false;
      projectKey: string;
      issueId: string;
      title: string | null;
      author: PrincipalView;
      preview: string;
    }
  | { id: string; reason: 'mention' | 'follow'; createdAt: string; readAt: string | null; hidden: true };

export interface InboxBody {
  principal: PrincipalView;
  presenceOptIn: boolean;
  unread: number;
  notifications: InboxRow[];
  pinned: Array<{ projectKey: string; issueId: string; title: string | null; pinnedAt: string }>;
  snoozed: Array<{ projectKey: string; issueId: string; until: string }>;
}

export interface PresencePeer {
  principal: PrincipalView;
  issueIds: string[];
  lastSeenAt: string;
}

export interface PresenceBody {
  published: boolean;
  reason?: 'opted-out';
  peers: PresencePeer[];
}

/** A failed team-social request. `status` is 0 for a network failure; `sentence` is the server's own sentence. */
export class TeamSocialRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    readonly sentence: string | null,
  ) {
    super(sentence ?? (status === 0 ? 'The host is unreachable.' : `HTTP ${status}`));
  }
}

export function isDeniedError(error: unknown): boolean {
  return error instanceof TeamSocialRequestError && (error.status === 401 || error.status === 403);
}

export function isNotSharedError(error: unknown): boolean {
  return error instanceof TeamSocialRequestError && error.status === 404;
}

/** The server's sentence for a failure, else "The host is unreachable." */
export function failureSentence(error: unknown): string {
  return error instanceof TeamSocialRequestError && error.sentence ? error.sentence : 'The host is unreachable.';
}

/** The display login of a principal: `@login`, the host's login, or "the host". */
export function loginOf(principal: PrincipalView): string {
  return principal.login ?? 'the host';
}

export const teamSocialKeys = {
  me: ['team-social', 'me'] as const,
  notes: (projectKey: string, issueId: string) => ['team-social', 'notes', projectKey, issueId.toUpperCase()] as const,
  inbox: (projectKey: string | null) => ['team-social', 'inbox', projectKey] as const,
};

function projectPath(projectKey: string): string {
  return `/api/team/projects/${encodeURIComponent(projectKey)}`;
}

function issuePath(projectKey: string, issueId: string): string {
  return `${projectPath(projectKey)}/issues/${encodeURIComponent(issueId)}`;
}

async function requestJson<T>(path: string, init?: { method: 'POST'; body: unknown }): Promise<T> {
  let response: Response;
  try {
    response = init
      ? await fetch(path, { method: 'POST', credentials: 'include', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify(init.body) })
      : await fetch(path, { credentials: 'include' });
  } catch {
    throw new TeamSocialRequestError(0, null, null);
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    const error = typeof body?.error === 'string' ? body.error : null;
    const code = typeof body?.code === 'string' ? body.code : error && !error.includes(' ') ? error : null;
    throw new TeamSocialRequestError(response.status, code, error && error.includes(' ') ? error : null);
  }
  return (body ?? {}) as T;
}

/** An answer that is not the expected shape (for example from an older host): shown as a failure, never rendered. */
function notUnderstood(): TeamSocialRequestError {
  return new TeamSocialRequestError(502, 'bad-answer', 'The host answer was not understood.');
}

export async function fetchInbox(projectKey: string | null): Promise<InboxBody> {
  const body = await requestJson<InboxBody>(projectKey ? `/api/team/inbox?project=${encodeURIComponent(projectKey)}` : '/api/team/inbox');
  if (!Array.isArray(body.notifications) || !Array.isArray(body.pinned)) throw notUnderstood();
  return body;
}

export function postInboxRead(body: { ids: string[] } | { all: true; projectKey?: string }): Promise<{ unread: number }> {
  return requestJson('/api/team/inbox/read', { method: 'POST', body });
}

export function postPreferences(presenceOptIn: boolean): Promise<{ presenceOptIn: boolean }> {
  return requestJson('/api/team/preferences', { method: 'POST', body: { presenceOptIn } });
}

export async function fetchTaskNotes(projectKey: string, issueId: string): Promise<TaskNotesBody> {
  const body = await requestJson<TaskNotesBody>(`${issuePath(projectKey, issueId)}/notes`);
  if (!Array.isArray(body.notes) || typeof body.subscription !== 'object' || body.subscription === null || !Array.isArray(body.viewers)) throw notUnderstood();
  return body;
}

export function postTaskNote(projectKey: string, issueId: string, body: { clientNoteId: string; body: string }): Promise<{ note: NoteView; notified: number; duplicate: boolean }> {
  return requestJson(`${issuePath(projectKey, issueId)}/notes`, { method: 'POST', body });
}

export function postSubscription(projectKey: string, issueId: string, body: { follow?: boolean; pin?: boolean; snoozeUntil?: string | null }): Promise<{ subscription: SubscriptionView }> {
  return requestJson(`${issuePath(projectKey, issueId)}/subscription`, { method: 'POST', body });
}

export function postPresence(projectKey: string, body: { state: 'here' | 'gone'; issueId: string | null }): Promise<PresenceBody> {
  return requestJson(`${projectPath(projectKey)}/presence`, { method: 'POST', body });
}

async function fetchSharedProjectKeys(): Promise<string[]> {
  const body = await requestJson<{ projects?: Array<{ projectKey?: unknown }> }>('/api/team/me');
  return (body.projects ?? []).flatMap((project) => (typeof project.projectKey === 'string' ? [project.projectKey] : []));
}

/**
 * The projects shared with a team, from `GET /api/team/me`; empty while loading and on any error. With `enabled`
 * false it asks nothing and answers the cached set (or an empty one).
 */
export function useSharedProjectKeys(enabled = true): ReadonlySet<string> {
  return useSharedProjects(enabled).keys;
}

/** `useSharedProjectKeys` plus whether the first answer is still on its way (false once it settles, or when not enabled). */
export function useSharedProjects(enabled = true): { keys: ReadonlySet<string>; loading: boolean } {
  const me = useQuery({ queryKey: teamSocialKeys.me, queryFn: fetchSharedProjectKeys, staleTime: 60_000, retry: false, enabled });
  return { keys: new Set(me.data ?? []), loading: enabled && me.isPending };
}

/**
 * D-10: sends `here` at mount and every PRESENCE_HEARTBEAT_MS while the page is visible, and `gone` on unmount.
 * Returns the latest peers the host answered with ([] until the first answer, and when the caller has not opted in).
 */
export function usePresenceHeartbeat(projectKey: string | null, issueId: string | null): PresencePeer[] {
  const [peers, setPeers] = useState<PresencePeer[]>([]);
  useEffect(() => {
    if (projectKey === null) return undefined;
    let live = true;
    const beat = () => {
      postPresence(projectKey, { state: 'here', issueId }).then(
        (body) => {
          if (live) setPeers(Array.isArray(body.peers) ? body.peers : []);
        },
        () => undefined,
      );
    };
    beat();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') beat();
    }, PRESENCE_HEARTBEAT_MS);
    return () => {
      live = false;
      clearInterval(timer);
      void postPresence(projectKey, { state: 'gone', issueId }).catch(() => undefined);
    };
  }, [projectKey, issueId]);
  return peers;
}
