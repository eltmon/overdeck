/**
 * "To approve" in the page (PAN-7881): messages of other people that wait for the owner before any
 * model reads them. One query serves the desktop button and the phone tab; `NeedsYouSync` fills it
 * while the event stream is live. The rules are the server's (`services/approval-gate.ts`).
 *
 * What the owner has typed or chosen for an entry lives in a store and not in the card, so a panel
 * that closes, or a phone tab that changes, loses nothing.
 */
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { create } from 'zustand';
import { AUTOMATIC_SECONDS, type MessageService, type ToApproveDecided, type ToApproveEntry, type ToApproveFeed } from '@overdeck/contracts';

import { fetchWithTimeout } from './apiFetch';
import { useNeedsYouPolling } from './needsYouPush';
import { TO_APPROVE_QUERY_KEY } from './watchedFeedKeys';
import { dashboardMutationJsonHeaders } from './wsTransport';

export type { ToApproveDecided, ToApproveEntry, ToApproveFeed } from '@overdeck/contracts';

export const EMPTY_TO_APPROVE: ToApproveFeed = { entries: [], decided: [], othersCanWrite: false, noticeSeen: true };

export const SERVICE_LABELS: Record<MessageService, string> = {
  slack: 'Slack', 'google-chat': 'Google Chat', linear: 'Linear', github: 'GitHub', jira: 'Jira', rally: 'Rally',
  telegram: 'Telegram', discord: 'Discord', feishu: 'Feishu', lark: 'Lark', imessage: 'Messages',
  'shared-session': 'Shared session', team: 'Team', machine: 'Linked machine', app: 'Connected app',
};

/** The one-time notice for people who already let others write (FR-12). */
export const TO_APPROVE_NOTICE =
  'New: messages of other people in Slack, Google Chat, Linear, GitHub, Jira and Rally wait for you. Until now, people you allowed '
  + 'could start work directly. Now nothing starts before you approve it.';

/** The setting under Settings → Anywhere → Automatic approval (PAN-8465). */
export const SHOW_FIRST_LABEL = 'Show me Overdeck’s messages before they go out';

/** The line over the list. A machine from before PAN-8465 says nothing about the setting, and holds them all. */
export function toApproveIntro({ showFirst }: ToApproveFeed): string {
  const what = showFirst === false ? 'answers that you asked to see first' : 'what Overdeck wants to send';
  return `Messages of other people, and ${what}. No model reads a message before you approve it or its countdown ends.`;
}

export async function fetchToApprove(signal?: AbortSignal): Promise<ToApproveFeed> {
  const res = await fetchWithTimeout('/api/to-approve', { signal });
  // Only the owner may read it, and an older machine does not have it: both have nothing to show.
  if (res.status === 403 || res.status === 404) return EMPTY_TO_APPROVE;
  if (!res.ok) throw new Error(`to-approve fetch failed: ${res.status}`);
  const body = await res.json() as Partial<ToApproveFeed> | null;
  if (!Array.isArray(body?.entries) || !Array.isArray(body.decided)) throw new Error('to-approve fetch: malformed body');
  return body as ToApproveFeed;
}

/** `loaded` is false until the list was read once. */
export function useToApprove() {
  const polling = useNeedsYouPolling();
  const query = useQuery({ queryKey: TO_APPROVE_QUERY_KEY, queryFn: ({ signal }) => fetchToApprove(signal), ...polling, retry: false });
  return { feed: query.data ?? EMPTY_TO_APPROVE, loaded: query.data !== undefined, query };
}

/** D-18: the button and the tab exist while something waits, or while somebody else can write. */
export function showsToApprove(feed: ToApproveFeed): boolean {
  return feed.entries.length > 0 || feed.othersCanWrite;
}

export function writerOf(entry: Pick<ToApproveEntry | ToApproveDecided, 'writerId' | 'writerName'>): string {
  return entry.writerName ?? entry.writerId;
}

/** What the service calls the place of a message. */
export const roomOf = ({ service }: Pick<ToApproveEntry, 'service'>): string => (service === 'slack' ? 'channel' : 'space');

/** The page's own shortcuts must not act on typing; Escape and Tab belong to the panel around it. */
export function keepKeys(event: { key: string; stopPropagation(): void }): void {
  if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation();
}

/** What the owner typed or chose for one entry; a missing field is as it came. */
export interface ToApproveDraft {
  /** The edited text; null while the owner does not edit. */
  readonly text?: string | null;
  /** The revision whose text the owner began to edit. */
  readonly editedFrom?: number;
  readonly projectKey?: string;
  readonly answerFirst?: boolean;
  /** The answer to the writer; null while the owner is not declining. */
  readonly decline?: string | null;
  readonly selected?: boolean;
}

interface DraftStore {
  drafts: Record<string, ToApproveDraft>;
  change(id: string, change: ToApproveDraft): void;
  drop(id: string): void;
}

export const useToApproveDrafts = create<DraftStore>((set) => ({
  drafts: {},
  change: (id, change) => set(({ drafts }) => ({ drafts: { ...drafts, [id]: { ...drafts[id], ...change } } })),
  drop: (id) => set(({ drafts }) => {
    const { [id]: _dropped, ...rest } = drafts;
    return { drafts: rest };
  }),
}));

export type Decision = { readonly ok: true; readonly nothingStarted: string | null } | { readonly ok: false; readonly problem: string };

/** The machine asks the service who may write and what the message is now, then starts the work. */
const DECISION_TIMEOUT_MS = 60_000;
/** The machine gives the files of an answer 120 s and its text 30 s. */
const FILES_TIMEOUT_MS = 170_000;

async function post(path: string, body: Record<string, unknown>, timeoutMs = DECISION_TIMEOUT_MS): Promise<Decision> {
  try {
    const res = await fetchWithTimeout(`/api/to-approve/${path}`, {
      method: 'POST',
      headers: await dashboardMutationJsonHeaders(),
      body: JSON.stringify(body),
      timeoutMs,
    });
    const answer = await res.json().catch(() => null) as { error?: unknown; nothingStarted?: unknown } | null;
    if (res.ok) return { ok: true, nothingStarted: typeof answer?.nothingStarted === 'string' ? answer.nothingStarted : null };
    return { ok: false, problem: typeof answer?.error === 'string' ? answer.error : `The dashboard answered HTTP ${res.status}, so nothing was sent.` };
  } catch {
    return { ok: false, problem: 'The dashboard did not answer, so it is not known whether this was sent. Look at the list again: a message that was sent is under Decided.' };
  }
}

/** One file of a message that waits. `type` is its checked kind; the route names only the kind of a picture. */
export async function fetchToApproveFile(id: string, n: number, type: string, signal?: AbortSignal): Promise<Blob> {
  const res = await fetchWithTimeout(`/api/to-approve/${encodeURIComponent(id)}/files/${n}`, { signal, timeoutMs: 60_000 });
  if (!res.ok) throw new Error(`to-approve file fetch failed: ${res.status}`);
  return new Blob([await res.arrayBuffer()], { type });
}

/** How many files go to the place with an answer; 0 for a message of somebody else. */
export function filesToSend({ kind, attachments }: ToApproveEntry): number {
  return kind === 'answer' && attachments?.state === 'ready' ? attachments.kept.length : 0;
}

/**
 * Approves the text as it is on the page now, with the revision that the owner read, and the files that the card shows.
 * `withoutFiles` sends an answer without them. `linksShown`: the card said which files go out as a download link (PAN-8329).
 */
export function approveEntry(entry: ToApproveEntry, draft: ToApproveDraft = {}, withoutFiles = false): Promise<Decision> {
  const { id, revision, text, attachments, automatic } = entry;
  const edited = draft.text ?? text;
  const kept = attachments?.state === 'ready' ? attachments.kept : null;
  const files = withoutFiles ? { withoutFiles: true } : kept === null ? {} : { withFiles: true, ...(kept.some(({ link }) => link !== undefined) ? { linksShown: true } : {}) };
  // While it counts, the card shows the choice that the machine stored.
  const answerFirst = automatic?.countdown ? undefined : draft.answerFirst;
  return post(`${encodeURIComponent(id)}/approve`, {
    revision,
    ...(edited === text ? {} : { text: edited }),
    ...(draft.projectKey ? { projectKey: draft.projectKey } : {}),
    ...(answerFirst === undefined ? {} : { answerFirst }),
    ...files,
  }, !withoutFiles && filesToSend(entry) > 0 ? FILES_TIMEOUT_MS : undefined);
}

export function declineEntry({ id, revision }: ToApproveEntry, reason: string): Promise<Decision> {
  return post(`${encodeURIComponent(id)}/decline`, { revision, ...(reason.trim() ? { reason: reason.trim() } : {}) });
}

/** The seconds that the owner typed, or null when a countdown cannot have them. */
export function automaticSecondsOf(typed: string): number | null {
  const seconds = /^\d+$/.test(typed.trim()) ? Number(typed) : NaN;
  return seconds >= AUTOMATIC_SECONDS.min && seconds <= AUTOMATIC_SECONDS.max ? seconds : null;
}

/** Lets the messages of this writer go on by themselves (PAN-8246), or those for this person out (PAN-8410). This one goes on with the choice that the card shows. */
export function switchOnAutomatic({ id }: ToApproveEntry, seconds: number, answerFirst?: boolean): Promise<Decision> {
  return post(`${encodeURIComponent(id)}/automatic`, { seconds, ...(answerFirst === undefined ? {} : { answerFirst }) });
}

/** Stops the countdown of this message only. */
export function holdEntry({ id, revision }: ToApproveEntry): Promise<Decision> {
  return post(`${encodeURIComponent(id)}/hold`, { revision });
}

/** Stores the choice while the message counts, because at zero nobody asks the page. */
export function storeAnswerFirst({ id, revision }: ToApproveEntry, answerFirst: boolean): Promise<Decision> {
  return post(`${encodeURIComponent(id)}/answer-first`, { revision, answerFirst });
}

export type PeopleChange =
  | { readonly id: string; readonly seconds: number } | { readonly id: string; readonly remove: true } | { readonly paused: boolean }
  | { readonly showFirst: boolean } | { readonly asker: string; readonly mayStartWork: boolean };

/** Changes or removes the rule for one person of either direction, pauses all of them, saves the setting, or lets a person ask for work (PAN-8477). */
export function changePeople(change: PeopleChange): Promise<Decision> {
  return post('people', { ...change });
}

export async function markNoticeSeen(client: QueryClient): Promise<void> {
  if ((await post('notice-seen', {})).ok) {
    client.setQueryData<ToApproveFeed>(TO_APPROVE_QUERY_KEY, (feed) => feed && { ...feed, noticeSeen: true });
  }
}
