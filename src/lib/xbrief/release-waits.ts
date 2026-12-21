/**
 * PAN-6944: task release waits — the pure half of the gate that stops `pan task claim`,
 * `pan task done` and `pan done` while a task's release prerequisites lack verified evidence.
 *
 * This module only decides from evidence it is given; it reads nothing. The evidence read
 * (live tag check plus the pinned receipt) lives in `src/lib/orders/release-task-evidence.ts`,
 * so `claim-check.ts` can import this file without pulling in the forge, merge sets or the journal.
 * A task that waits is never marked failed or completed: every refusal here writes nothing.
 */
import type { ReleasePrereq } from '@overdeck/contracts';

import { releasePrereqKey } from '../orders/eligibility.js';
import { subItemsOf, type XBriefItem, type XBriefPlan } from './types.js';

/** One release prerequisite of one item that has no verified evidence, with the reader's reason. */
export interface UnmetRelease {
  itemId: string;
  prereq: ReleasePrereq;
  reason: string;
}

/**
 * The release evidence a task command acts on. `evidence` lists the triples verified for every
 * item that needs them (the third argument of `getDispatchableItems`); `unmet` lists each item's
 * triples that are not verified.
 */
export interface TaskReleaseEvidence {
  evidence: ReleasePrereq[];
  unmet: UnmetRelease[];
}

export const NO_RELEASE_EVIDENCE: TaskReleaseEvidence = { evidence: [], unmet: [] };

const TERMINAL = new Set(['completed', 'cancelled']);

/** True when the item still has work left (not completed and not cancelled). */
export function isOpenItem(item: Pick<XBriefItem, 'status'>): boolean {
  return !TERMINAL.has(item.status);
}

/**
 * The item whose release prerequisites govern a task id: the item itself, or for a child id
 * (`bump.ac1`, or a bare child id under its parent) the parent item. Same first-dot rule as
 * `repoForTaskId`. Null when no item has this id.
 */
export function releaseItemForTaskId(plan: Pick<XBriefPlan, 'items'>, taskId: string): XBriefItem | null {
  const direct = plan.items.find((item) => item.id === taskId);
  if (direct) return direct;
  const dot = taskId.indexOf('.');
  if (dot === -1) return null;
  const parent = plan.items.find((item) => item.id === taskId.slice(0, dot));
  if (!parent) return null;
  const childId = taskId.slice(dot + 1);
  return subItemsOf(parent).some((sub) => sub.id === taskId || sub.id === childId) ? parent : null;
}

/** The default operator-facing wait text for one triple. */
export function releaseWaitText(prereq: ReleasePrereq): string {
  return `Waiting for ${prereq.project} tag ${prereq.tag}`;
}

/**
 * The first release prerequisite of `item` without verified evidence, or null when every one is
 * verified, it has none, or the item is already completed or cancelled. A triple some item
 * reported unmet never counts as verified here.
 */
export function unmetReleaseFor(item: XBriefItem, releases: TaskReleaseEvidence): UnmetRelease | null {
  if (!isOpenItem(item)) return null;
  const verified = new Set(releases.evidence.map(releasePrereqKey));
  for (const prereq of item.releasePrereqs ?? []) {
    const key = releasePrereqKey(prereq);
    const reported = releases.unmet.find((unmet) => unmet.itemId === item.id && releasePrereqKey(unmet.prereq) === key);
    if (reported) return reported;
    if (!verified.has(key)) return { itemId: item.id, prereq, reason: releaseWaitText(prereq) };
  }
  return null;
}

/** An open item that cannot finish yet because it, or an item it waits on through `blocks` edges, waits on a release. */
export interface WaitingItem {
  itemId: string;
  /** The item whose release is missing; equal to `itemId` for a direct wait. */
  waitsOn: UnmetRelease;
}

/**
 * Every open item that waits on a release directly, or transitively through `blocks` edges
 * (`from` blocks `to`) of open items. A completed or cancelled item breaks the chain.
 * Direct waits come first, in plan order; dependents follow in discovery order.
 */
export function waitingItems(plan: Pick<XBriefPlan, 'items' | 'edges'>, releases: TaskReleaseEvidence): WaitingItem[] {
  const open = new Map(plan.items.filter(isOpenItem).map((item) => [item.id, item]));
  const out = new Map<string, WaitingItem>();
  for (const item of open.values()) {
    const unmet = unmetReleaseFor(item, releases);
    if (unmet) out.set(item.id, { itemId: item.id, waitsOn: unmet });
  }
  const queue = [...out.values()];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const edge of plan.edges ?? []) {
      if (edge.type !== 'blocks' || edge.from !== current.itemId || !open.has(edge.to) || out.has(edge.to)) continue;
      const next = { itemId: edge.to, waitsOn: current.waitsOn };
      out.set(edge.to, next);
      queue.push(next);
    }
  }
  return [...out.values()];
}

function waitLine(unmet: UnmetRelease): string {
  const text = releaseWaitText(unmet.prereq);
  return unmet.reason === text ? text : `${text} (${unmet.reason})`;
}

/** Thrown when `pan task claim` or `pan task done` names a task whose release is not verified. Nothing was written. */
export class ReleaseWaitRefused extends Error {
  constructor(
    readonly taskId: string,
    readonly unmet: UnmetRelease,
    action: 'claim' | 'done' = 'claim',
  ) {
    const verb = action === 'claim' ? 'cannot be claimed yet' : 'cannot be marked done yet';
    super(
      `${taskId} ${verb}: ${waitLine(unmet)}. ${unmet.itemId} waits until ${unmet.prereq.issue} is merged and `
      + `${unmet.prereq.project} publishes tag ${unmet.prereq.tag} on a commit that contains it. `
      + `Nothing was written and ${unmet.itemId} stays pending. Run "pan task next" to pick a task that is not waiting.`,
    );
    this.name = 'ReleaseWaitRefused';
  }
}

/** The refusal for a task id whose governing item lacks verified release evidence, or null. */
export function releaseWaitForTask(
  items: readonly XBriefItem[],
  taskId: string,
  releases: TaskReleaseEvidence,
  action: 'claim' | 'done' = 'claim',
): ReleaseWaitRefused | null {
  const item = releaseItemForTaskId({ items: [...items] }, taskId);
  const unmet = item ? unmetReleaseFor(item, releases) : null;
  return unmet ? new ReleaseWaitRefused(taskId, unmet, action) : null;
}

/** The `pan done` refusal naming every waiting item and the tag it waits for. */
export function formatDoneReleaseRefusal(issueId: string, waiting: readonly WaitingItem[]): string {
  return [
    `${issueId} cannot be submitted: ${waiting.length} item${waiting.length === 1 ? '' : 's'} still wait${waiting.length === 1 ? 's' : ''} on a release.`,
    ...waiting.map(({ itemId, waitsOn }) => (waitsOn.itemId === itemId
      ? `  - ${itemId}: ${waitLine(waitsOn)}`
      : `  - ${itemId} (after ${waitsOn.itemId}): ${waitLine(waitsOn)}`)),
    'Nothing was written. Finish these items once the release is verified, then run pan done again.',
  ].join('\n');
}
