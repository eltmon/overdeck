/**
 * What the operator stored for one epic, laid over the epic read (PAN-7138):
 * whether it is kept, its attached pull requests, its waits, and the marks of
 * its tickets. Answers about found pull requests belong to the ticket, not to
 * the epic; the reader reads those itself.
 */
import type { EpicAttachedPullRequest, EpicPullRequest, EpicTicket, EpicWait } from '@overdeck/contracts';

import { isReadyToMerge, loosePullRequestState } from '../../../lib/epics/epic-state.js';
import { parsePullRequestRefText, pullRequestRefOf } from '../../../lib/epics/pull-request-ref.js';
import type { StoredEpicItem, StoredSnapshot } from '../../../lib/overdeck/epic-items.js';
import { textNamesTicket } from '../../../lib/tickets/ticket-key.js';
import { pullRequestFromStored, pullRequestUrlKey } from './epic-pull-requests.js';
import { describeWait, type DeployProofs } from './epic-waits.js';

export interface EpicAttachment {
  id: number;
  ref: string;
  author: string | null;
  pullRequest: EpicPullRequest & { stale?: true };
}

export interface EpicOverlay {
  kept: { id: number } | null;
  /** The marks of a ticket, by its stored key. */
  marksOf(subject: string): Pick<EpicTicket, 'optional' | 'replaced'>;
  attachments: EpicAttachment[];
  /** The attached pull requests whose title or branch names the ticket. */
  attachedTo(subject: string): EpicAttachment[];
  waits: StoredEpicItem[];
}

/** One PR, whatever its address looks like: its ref, when it has one. */
export const pullRequestId = (url: string): string => pullRequestRefOf(url) ?? pullRequestUrlKey(url);

export function loadEpicOverlay(epicKey: string, listItems: (epicKey: string) => StoredEpicItem[]): EpicOverlay {
  const items = listItems(epicKey);
  const ofKind = (kind: StoredEpicItem['kind']) => items.filter((item) => item.kind === kind);
  const kept = ofKind('kept')[0];
  const optional = new Map(ofKind('optional').map((item) => [item.subject, { id: item.id }]));
  const replaced = new Map(ofKind('replaced').map((item) => [item.subject, { id: item.id, by: item.target! }]));
  const attachments = ofKind('pull-request').map((item): EpicAttachment => ({
    id: item.id,
    ref: item.subject,
    author: item.snapshot?.author ?? null,
    pullRequest: pullRequestFromStored(parsePullRequestRefText(item.subject)!, item.snapshot),
  }));
  return {
    kept: kept ? { id: kept.id } : null,
    marksOf: (subject) => ({ optional: optional.get(subject) ?? null, replaced: replaced.get(subject) ?? null }),
    attachments,
    attachedTo: (subject) => attachments.filter(({ pullRequest: { title, headRef } }) =>
      [title, headRef].some((text) => text !== null && textNamesTicket(text, subject))),
    waits: ofKind('wait'),
  };
}

/** Every wait of the epic, by the ref of the pull request that waits. */
export function waitsBySubject(
  overlay: Pick<EpicOverlay, 'waits'>,
  proofs: DeployProofs,
  ticketOf: (ref: string, snapshot: StoredSnapshot | null) => string | null,
): Map<string, EpicWait[]> {
  const waits = new Map<string, EpicWait[]>();
  for (const item of overlay.waits) waits.set(item.subject, [...(waits.get(item.subject) ?? []), describeWait(item, proofs, ticketOf)]);
  return waits;
}

/** The attached pull requests that count for none of the tickets, each with its own state. */
export function looseAttachments(
  overlay: Pick<EpicOverlay, 'attachments'>,
  waits: ReadonlyMap<string, EpicWait[]>,
  countedBy: ReadonlyMap<string, string>,
): EpicAttachedPullRequest[] {
  return overlay.attachments.filter(({ ref }) => !countedBy.has(ref)).map(({ id, ref, author, pullRequest }) => {
    const own = waits.get(ref) ?? [];
    const { state, text } = loosePullRequestState({ ...pullRequest, waiting: own.some((wait) => !wait.done) });
    return { id, author, pullRequest: { ...pullRequest, itemId: id, waits: own, ...(isReadyToMerge(pullRequest, false) ? { ready: true as const } : {}) }, state, stateText: text };
  });
}
