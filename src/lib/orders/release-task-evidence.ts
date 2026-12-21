/**
 * PAN-6944: the evidence read behind the task release gates (`pan task next|claim|done`, `pan done`).
 *
 * For every open plan item with release prerequisites, it reads the receipt the consumer pinned
 * for that item and plan revision, then checks each triple live with `readReleaseEvidence`,
 * passing the pinned evidence so a moved tag is refused. Only a live `satisfied` answer counts:
 * the pipeline journal is writable by the work agent, so a pin alone is never authority. When the
 * caller asks (`pan task claim`), an item whose triples all hold gets its receipt pinned before
 * control passes to the worker. A plan with no release prerequisites reads nothing.
 *
 * Failure behavior: an unreadable journal or a failed pin throws, so the caller fails closed;
 * `waiting`, `refused` and `error` answers become `unmet` entries carrying the reader's reason.
 */
import type { ReleasePrereq } from '@overdeck/contracts';

import { readWorkspacePlanSync } from '../xbrief/io.js';
import { planDigest } from '../xbrief/plan-digest.js';
import {
  formatDoneReleaseRefusal,
  isOpenItem,
  NO_RELEASE_EVIDENCE,
  waitingItems,
  type TaskReleaseEvidence,
  type UnmetRelease,
} from '../xbrief/release-waits.js';
import type { XBriefDocument, XBriefItem } from '../xbrief/types.js';
import { releasePrereqKey } from './eligibility.js';
import {
  pinnedEvidenceFor,
  pinReleaseReceipt,
  readPinnedReceipt,
  readReleaseEvidence,
  type ReleaseEvidence,
  type ReleaseReceiptKey,
} from './release-prereqs.js';

export interface TaskReleaseDeps {
  read: typeof readReleaseEvidence;
  readPinned: typeof readPinnedReceipt;
  pin: typeof pinReleaseReceipt;
}

const defaultDeps: TaskReleaseDeps = { read: readReleaseEvidence, readPinned: readPinnedReceipt, pin: pinReleaseReceipt };

/**
 * The plan revision a receipt is keyed by: the plan digest with item progress removed, so
 * claiming or finishing a task does not change it but a re-plan does.
 */
export function taskReleaseRevision(doc: XBriefDocument): string {
  const copy = structuredClone(doc);
  for (const item of copy.plan.items) {
    delete (item as Partial<XBriefItem>).status;
    delete item.completed;
    for (const sub of [...(item.items ?? []), ...(item.subItems ?? [])]) {
      delete (sub as { status?: unknown }).status;
      delete sub.completed;
    }
  }
  return planDigest(copy);
}

/** The receipt key of one plan item (Appendix B): its id, the plan revision and its prerequisites. */
export function taskReceiptKey(doc: XBriefDocument, item: XBriefItem): ReleaseReceiptKey {
  return { itemId: item.id, revision: taskReleaseRevision(doc), prereqs: item.releasePrereqs ?? [] };
}

/**
 * Verified release evidence for the open items of `doc` that have release prerequisites
 * (only `itemIds` when given). With `pin`, an item whose triples all hold and that has no
 * receipt yet gets one pinned; an existing receipt is never rewritten (it may carry the
 * delivery marker the release reconciliation reads). `workspacePath` is the consumer home
 * the caller already resolved, so receipts are read and pinned in that worktree's journal.
 */
export async function resolveTaskReleaseEvidence(
  issueId: string,
  doc: XBriefDocument,
  options: { itemIds?: readonly string[]; pin?: boolean; workspacePath?: string } = {},
  deps: TaskReleaseDeps = defaultDeps,
): Promise<TaskReleaseEvidence> {
  const only = options.itemIds ? new Set(options.itemIds) : null;
  const items = doc.plan.items.filter((item) => isOpenItem(item)
    && (item.releasePrereqs?.length ?? 0) > 0 && (!only || only.has(item.id)));
  if (items.length === 0) return NO_RELEASE_EVIDENCE;

  const consumer = issueId.toUpperCase();
  const home = options.workspacePath;
  const receiptDeps = home ? { workspacePath: () => home } : undefined;
  const satisfied = new Map<string, ReleasePrereq>();
  const unmet: UnmetRelease[] = [];
  for (const item of items) {
    const key = taskReceiptKey(doc, item);
    const receipt = deps.readPinned(consumer, key, receiptDeps);
    const results = await Promise.all(key.prereqs.map(async (prereq) => ({
      prereq,
      result: await deps.read(prereq, { pinned: pinnedEvidenceFor(receipt, prereq) }),
    })));
    const verified: ReleaseEvidence[] = [];
    for (const { prereq, result } of results) {
      if (result.state === 'satisfied') verified.push(result.evidence);
      else unmet.push({ itemId: item.id, prereq, reason: result.reason });
    }
    for (const evidence of verified) satisfied.set(releasePrereqKey(evidence), evidence);
    if (options.pin && !receipt && verified.length === key.prereqs.length) {
      deps.pin(consumer, { version: 1, issue: consumer, itemId: item.id, revision: key.revision, evidence: verified }, {}, receiptDeps);
    }
  }
  // A triple that one item could not verify (for example a tag that moved after its pin) never
  // counts as evidence for another item.
  for (const entry of unmet) satisfied.delete(releasePrereqKey(entry.prereq));
  return {
    evidence: [...satisfied.values()].map(({ project, issue, tag }) => ({ project, issue, tag })),
    unmet,
  };
}

/**
 * The `pan done` refusal while any open item of the workspace plan waits on a release directly
 * or through its `blocks` chain, or null when none does. A missing or unreadable plan is left to
 * the done preflight, which reports it; a plan without release prerequisites reads nothing.
 */
export async function doneReleaseRefusal(
  issueId: string,
  workspacePath: string,
  deps: TaskReleaseDeps & { readPlan?: (workspacePath: string) => XBriefDocument | null } = defaultDeps,
): Promise<string | null> {
  let doc: XBriefDocument | null;
  try {
    doc = (deps.readPlan ?? readWorkspacePlanSync)(workspacePath);
  } catch {
    return null;
  }
  if (!doc) return null;
  let releases: TaskReleaseEvidence;
  try {
    releases = await resolveTaskReleaseEvidence(issueId, doc, { workspacePath }, deps);
  } catch (error) {
    return `${issueId} cannot be submitted: its release waits could not be checked (${(error as Error).message}). Nothing was written.`;
  }
  const waiting = waitingItems(doc.plan, releases);
  return waiting.length > 0 ? formatDoneReleaseRefusal(issueId, waiting) : null;
}
