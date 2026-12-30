/**
 * What the epic page shows, worked out from `GET /api/epics/:key` and the
 * epic's conversations (PAN-7139). Pure. The server decides each ticket's
 * state; this file groups the rows and picks "Open next". A found pull request
 * is in none of it: it counts only after the operator confirms it. The word of
 * a ticket that Overdeck has a state for wins over the server's (PAN-8028).
 */
import type {
  EpicAttachedPullRequest, EpicFoundPullRequest, EpicListedPullRequest, EpicReadResponse, EpicSummary, EpicTicket, EpicTicketStateName, EpicWait,
} from '@overdeck/contracts';

import type { EpicConversation } from '../issue-detail/useIssueConversations';
import { EPIC_TRACKER_NAMES, prForge } from './epicText';

export type EpicGroupId = 'you' | 'blocked' | 'progress' | 'unknown' | 'merged' | 'todo' | 'finished';

interface WorkEntry {
  /** The ticket's key, or the short name of a loose pull request. */
  id: string;
  state: EpicTicketStateName;
  stateText: string;
  pullRequests: EpicListedPullRequest[];
}
export type EpicTicketEntry = WorkEntry & { type: 'ticket'; ticket: EpicTicket };
export type EpicLooseEntry = WorkEntry & { type: 'loose'; attached: EpicAttachedPullRequest };
export type EpicWorkEntry = EpicTicketEntry | EpicLooseEntry;
export type EpicEntry = EpicWorkEntry | { type: 'conversation'; id: string; conversation: EpicConversation };

/** The word of a ticket that Overdeck has a state for, else undefined. */
export type EpicWordOf = (ticketKey: string) => string | undefined;

/** One pull request, whatever its address looks like: a stored address is lower case, a listed one is not. */
export const prKey = (url: string) => url.replace(/\/+$/, '').toLowerCase();

/** `web #12`, or `api !7` on GitLab. */
export function shortPr({ url, repository, number }: { url: string; repository: string; number: number }): string {
  return `${repository.split('/').at(-1)} ${prForge(url) === 'GitLab' ? '!' : '#'}${number}`;
}

export const epicTickets = (epic: Pick<EpicReadResponse, 'children'>): EpicTicket[] => (epic.children === 'unsupported' ? [] : epic.children);

/** The tickets in the tracker's order, then the loose pull requests. */
export function epicEntries(epic: EpicReadResponse, wordOf?: EpicWordOf): EpicWorkEntry[] {
  return [
    ...epicTickets(epic).map((ticket): EpicTicketEntry => ({
      type: 'ticket', id: ticket.key, state: ticket.state, stateText: (ticket.replaced ? undefined : wordOf?.(ticket.key)) ?? ticket.stateText, pullRequests: ticket.pullRequests, ticket,
    })),
    ...epic.attached.map((attached): EpicLooseEntry => ({
      type: 'loose', id: shortPr(attached.pullRequest), state: attached.state, stateText: attached.stateText, pullRequests: [attached.pullRequest], attached,
    })),
  ];
}

const GROUPS: ReadonlyArray<{ id: EpicGroupId; label: string; state: EpicTicketStateName }> = [
  { id: 'you', label: 'Waiting for you', state: 'needs-you' },
  { id: 'blocked', label: 'Blocked', state: 'blocked' },
  { id: 'progress', label: 'In progress', state: 'in-progress' },
  { id: 'unknown', label: 'Status unknown', state: 'unknown' },
  { id: 'merged', label: 'Merged, not finished', state: 'merged-not-finished' },
  { id: 'todo', label: 'Not started', state: 'not-started' },
  { id: 'finished', label: 'Finished', state: 'finished' },
];

export interface EpicGroup { id: EpicGroupId; label: string; entries: EpicEntry[] }

/** The groups that have a row. A conversation is a row while it waits for the operator. */
export function epicGroups(epic: EpicReadResponse, conversations: readonly EpicConversation[], wordOf?: EpicWordOf): EpicGroup[] {
  const work = epicEntries(epic, wordOf);
  const asking = conversations.filter((conversation) => conversation.asks !== null)
    .map((conversation): EpicEntry => ({ type: 'conversation', id: conversation.name, conversation }));
  return GROUPS.map(({ id, label, state }): EpicGroup => ({
    id, label, entries: [...work.filter((entry) => entry.state === state), ...(id === 'you' ? asking : [])],
  })).filter((group) => group.entries.length > 0);
}

const openPullRequests = (entry: EpicWorkEntry) => entry.pullRequests.filter((pr) => pr.state === 'open');
const openWaits = (entry: EpicWorkEntry): EpicWait[] => openPullRequests(entry).flatMap((pr) => pr.waits).filter((wait) => !wait.done);

/** The rows with an open pull request that still waits for this one. */
export function waitersOf(url: string, entries: readonly EpicWorkEntry[]): EpicWorkEntry[] {
  return entries.filter((entry) => openWaits(entry).some((wait) => prKey(wait.pullRequest.url) === prKey(url)));
}

export interface EpicNextItem {
  kind: 'merge' | 'answer' | 'fix' | 'ticket' | 'finished' | 'work-finished' | 'blocked' | 'found' | 'nothing';
  title: string;
  text: string;
  action: { label: string; href: string } | { label: string; conversation: EpicConversation } | { label: string; ticket: EpicTicket } | null;
}

function listed(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  const shown = names.length > 3 ? names.slice(0, 2) : names.slice(0, -1);
  const last = names.length > 3 ? `${names.length - 2} more` : names.at(-1);
  return `${shown.join(', ')} and ${last}`;
}

/** The ready pull request that most rows wait for; the list's order breaks a tie. */
function mergeNext(entries: readonly EpicWorkEntry[]): EpicNextItem | null {
  const ready = entries
    .filter(({ state }) => state !== 'blocked' && state !== 'finished')
    .flatMap((entry) => openPullRequests(entry)
      .filter((pr) => pr.ready && pr.waits.every((wait) => wait.done))
      .map((pr) => ({ entry, pr, waiters: waitersOf(pr.url, entries) })))
    .sort((a, b) => b.waiters.length - a.waiters.length)[0];
  if (!ready) return null;
  const { entry, pr, waiters } = ready;
  const text = [
    entry.type === 'ticket' ? `${entry.id} ·` : null,
    pr.review === 'approved' ? 'Approved, and every check passes.' : 'Overdeck\'s merge gate approved it, and every check passes.',
    waiters.length > 0 ? `${listed(waiters.map((waiter) => waiter.id))} ${waiters.length > 1 ? 'wait' : 'waits'} for it.` : null,
  ].filter(Boolean).join(' ');
  return { kind: 'merge', title: `Merge ${shortPr(pr)}`, text, action: { label: `Merge on ${prForge(pr.url)}`, href: pr.url } };
}

/** Failing checks anywhere come before requested changes. */
function fixNext(entries: readonly EpicWorkEntry[]): EpicNextItem | null {
  const open = entries.filter((entry) => entry.state === 'needs-you').flatMap((entry) => openPullRequests(entry).map((pr) => ({ entry, pr })));
  const failing = open.find(({ pr }) => pr.checks === 'failing');
  const next = failing ?? open.find(({ pr }) => pr.review === 'changes-requested');
  if (!next) return null;
  const { entry, pr } = next;
  return {
    kind: 'fix',
    title: failing ? `Fix the checks of ${shortPr(pr)}` : `Change ${shortPr(pr)} as its review asks`,
    text: [entry.type === 'ticket' ? entry.id : null, pr.title].filter(Boolean).join(' · '),
    action: { label: 'Open pull request', href: pr.url },
  };
}

function quietText(epic: EpicReadResponse, entries: readonly EpicWorkEntry[]): string {
  const first = (state: EpicTicketStateName) => entries.find((entry) => entry.state === state);
  const progress = first('in-progress');
  if (progress) return `${progress.id}: ${progress.stateText}.`;
  const merged = first('merged-not-finished');
  if (merged) return `${merged.id} moves next, when someone finishes it in ${EPIC_TRACKER_NAMES[epic.tracker]}.`;
  const todo = first('not-started');
  if (todo) return `${todo.id} has not started yet.`;
  const unknown = first('unknown');
  if (unknown) return `${unknown.id}: ${unknown.stateText}.`;
  return entries.length > 0 ? 'No open work is left.' : 'There is no work here yet.';
}

/** The one thing to open next; the first rule that matches wins (PRD D-5). */
export function epicNext(epic: EpicReadResponse, conversations: readonly EpicConversation[], wordOf?: EpicWordOf): EpicNextItem {
  const entries = epicEntries(epic, wordOf);
  const tracker = EPIC_TRACKER_NAMES[epic.tracker];

  const merge = mergeNext(entries);
  if (merge) return merge;

  const asking = conversations.find((conversation) => conversation.asks !== null);
  if (asking) {
    const question = asking.pendingAskUserQuestion?.questions[0]?.question;
    return {
      kind: 'answer',
      title: `Answer "${asking.title ?? asking.name}"`,
      text: question ? `It asks: "${question}"` : `${asking.asks}.`,
      action: { label: 'Open conversation', conversation: asking },
    };
  }

  const fix = fixNext(entries);
  if (fix) return fix;

  const needsYou = entries.find((entry): entry is EpicTicketEntry => entry.type === 'ticket' && entry.state === 'needs-you');
  if (needsYou) {
    return { kind: 'ticket', title: `${needsYou.id}: ${needsYou.stateText}`, text: needsYou.ticket.title, action: { label: 'Open ticket', ticket: needsYou.ticket } };
  }

  const status = epic.trackerStatus ?? 'open';
  if (epic.finished) return { kind: 'finished', title: 'This epic is finished', text: `${epic.key} is ${status} in ${tracker}.`, action: null };
  if (epic.needed.total > 0 && epic.needed.byState.finished === epic.needed.total) {
    return {
      kind: 'work-finished',
      title: 'All needed work is finished',
      text: `${epic.key} is still ${status} in ${tracker}. When you close it there, it moves to Finished here. Overdeck doesn't change it.`,
      action: epic.url ? { label: `Open in ${tracker}`, href: epic.url } : null,
    };
  }

  const blocked = entries.find((entry) => entry.state === 'blocked');
  const wait = blocked && openWaits(blocked)[0];
  if (blocked && wait) {
    return { kind: 'blocked', title: 'Nothing needs you now', text: `${blocked.id} moves next, when ${shortPr(wait.pullRequest)} is ${wait.until}.`, action: null };
  }
  if (epic.foundCount > 0) {
    const text = epic.foundCount === 1
      ? '1 found pull request does not count until you confirm it.'
      : `${epic.foundCount} found pull requests do not count until you confirm them.`;
    return { kind: 'found', title: 'No confirmed pull request needs you', text, action: null };
  }
  return { kind: 'nothing', title: 'Nothing needs you now', text: quietText(epic, entries), action: null };
}

export type EpicSegment = 'finished' | 'merged' | 'open';

/** One segment per needed ticket, finished ones first. */
export function epicProgress({ needed, tracker }: Pick<EpicReadResponse, 'needed' | 'tracker'>): { segments: EpicSegment[]; text: string } {
  const { total, byState: { finished, 'merged-not-finished': merged } } = needed;
  if (total === 0) return { segments: [], text: 'No ticket is needed here.' };
  const segments = Array.from({ length: total }, (_, index): EpicSegment => (index < finished ? 'finished' : index < finished + merged ? 'merged' : 'open'));
  const more = merged > 0 ? ` ${merged} more ${merged === 1 ? 'is' : 'are'} merged but not finished in ${EPIC_TRACKER_NAMES[tracker]}.` : '';
  return { segments, text: `${finished} of ${total} needed ${total === 1 ? 'ticket' : 'tickets'} finished.${more}` };
}

export interface EpicFind { id: string; ticket: EpicTicket; pr: EpicFoundPullRequest }

/** Every pair of a ticket and a found pull request that has no answer yet. */
export function epicFinds(epic: Pick<EpicReadResponse, 'children'>): EpicFind[] {
  return epicTickets(epic).flatMap((ticket) => ticket.found.map((pr) => ({ id: `${ticket.key} ${prKey(pr.url)}`, ticket, pr })));
}

/** `from` would wait for `to`: does `to` already wait for `from`, also through others? Done waits count, as on the server. */
export function closesLoop(from: string, to: string, entries: readonly EpicWorkEntry[]): boolean {
  const waits = entries.flatMap((entry) => entry.pullRequests.flatMap((pr) => pr.waits));
  const seen = new Set([prKey(to)]);
  for (const reached of seen) {
    if (reached === prKey(from)) return true;
    for (const wait of waits) if (prKey(wait.waitingUrl) === reached) seen.add(prKey(wait.pullRequest.url));
  }
  return false;
}

/** A wait as another page shows it, with the epic where it can be changed. */
export type EpicKeyedWait = EpicWait & { epicKey: string };

/** What these pull requests wait for in the kept epics, each once. */
export function waitsOfPullRequests(epics: readonly EpicSummary[], urls: readonly string[]): EpicKeyedWait[] {
  const wanted = new Set(urls.map(prKey));
  const waits = new Map<string, EpicKeyedWait>();
  for (const { key: epicKey, waits: own } of epics) {
    for (const wait of own) {
      const id = `${prKey(wait.waitingUrl)} ${prKey(wait.pullRequest.url)} ${wait.until}`;
      if (wanted.has(prKey(wait.waitingUrl)) && !waits.has(id)) waits.set(id, { ...wait, epicKey });
    }
  }
  return [...waits.values()];
}
