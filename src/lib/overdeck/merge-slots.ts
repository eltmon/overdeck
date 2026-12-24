/**
 * PAN-6944: merge slots for an issue that spans registered projects.
 *
 * An ordinary merge holds one slot: its project's processing row in
 * `merge_queue`, keyed by the lowercased issue prefix. A spanning issue merges
 * into every member project, so it must hold every member's slot at once. It
 * reserves them all in one SQLite transaction, in sorted order, or none: when
 * any slot is busy it holds nothing and waits in its home project's queue.
 *
 * - Held slots live in `merge_slot_reservations` (one row per slot), so an
 *   ordinary merge of a member project sees the holder through `getCurrentMerge`.
 * - Waits are in memory: which home queues to walk again when a slot clears.
 *   A restart loses them, and `resumeQueuedMerges` walks every idle queue then.
 * - Every held slot is released together when the merge exits, and startup
 *   deletes reservations that no active merge run owns.
 */
import { getIssuePrefix } from '../projects.js';
import { hasRegisteredMembers, resolveIssueMembers } from '../workspace-manager/issue-members.js';
import { getOverdeckDatabase } from './infra.js';
import { enqueueMerge, markMergeProcessing } from './merge.js';

/** Home queue keys to walk again when a slot key clears. */
const slotWaiters = new Map<string, Set<string>>();

/**
 * The merge-queue keys a spanning issue must hold, sorted, home included; null
 * for an ordinary issue. A member's key is the one its own ordinary merges
 * queue under (its lowercased issue prefix), so a reservation and an ordinary
 * merge of that project contend for the same slot. A broken membership record
 * throws, before any slot is touched.
 */
export function spanningMergeSlotKeys(issueId: string, homeQueueKey: string): string[] | null {
  if (!hasRegisteredMembers(issueId)) return null;
  const keys = new Set([homeQueueKey]);
  for (const member of resolveIssueMembers(issueId) ?? []) {
    keys.add((getIssuePrefix(member.config) ?? member.key).toLowerCase());
  }
  return [...keys].sort();
}

/** The issue holding `slotKey` other than `issueId`, or null when the slot is free to it. */
function slotHolder(slotKey: string, issueId: string): string | null {
  const db = getOverdeckDatabase();
  const processing = db.prepare(
    `SELECT issue_id FROM merge_queue WHERE project_key = ? AND status = 'processing' AND issue_id <> ? ORDER BY position ASC LIMIT 1`,
  ).get(slotKey, issueId) as { issue_id: string } | undefined;
  if (processing) return processing.issue_id;
  const reserved = db.prepare(
    `SELECT issue_id FROM merge_slot_reservations WHERE project_key = ? AND issue_id <> ?`,
  ).get(slotKey, issueId) as { issue_id: string } | undefined;
  return reserved?.issue_id ?? null;
}

/**
 * Reserve every slot in `slotKeys` for the issue in one immediate transaction.
 * When all are free, writes one reservation per slot and marks the issue
 * processing in its home queue; `blockedBy` is null. When any is busy, writes
 * nothing, remembers that the home queue waits on each busy slot, and returns
 * the first holder in sorted slot order.
 */
export function reserveMergeSlots(issueId: string, homeQueueKey: string, slotKeys: readonly string[]): { blockedBy: string | null } {
  const id = issueId.toUpperCase();
  const keys = [...new Set([homeQueueKey, ...slotKeys])].sort();
  const db = getOverdeckDatabase();
  const busy = db.transaction(() => {
    const holders = keys.map((key) => ({ key, holder: slotHolder(key, id) })).filter((slot) => slot.holder !== null);
    if (holders.length > 0) return holders;
    db.prepare(`DELETE FROM merge_slot_reservations WHERE issue_id = ?`).run(id);
    const insert = db.prepare(`INSERT INTO merge_slot_reservations (project_key, issue_id, created_at) VALUES (?, ?, ?)`);
    const now = Date.now();
    for (const key of keys) insert.run(key, id, now);
    enqueueMerge(homeQueueKey, id);
    markMergeProcessing(homeQueueKey, id);
    return holders;
  }, 'immediate')();
  for (const { key } of busy) {
    const homes = slotWaiters.get(key) ?? new Set<string>();
    homes.add(homeQueueKey);
    slotWaiters.set(key, homes);
  }
  return { blockedBy: busy[0]?.holder ?? null };
}

/** Release every slot the issue holds, together. Returns the released slot keys, sorted. */
export function releaseMergeSlots(issueId: string): string[] {
  const id = issueId.toUpperCase();
  const db = getOverdeckDatabase();
  return db.transaction(() => {
    const keys = (db.prepare(`SELECT project_key FROM merge_slot_reservations WHERE issue_id = ? ORDER BY project_key ASC`)
      .all(id) as Array<{ project_key: string }>).map((row) => row.project_key);
    db.prepare(`DELETE FROM merge_slot_reservations WHERE issue_id = ?`).run(id);
    return keys;
  }, 'immediate')();
}

/** The home queues waiting on `slotKey`, forgotten as they are returned so each wait is walked once. */
export function takeMergeSlotWaiters(slotKey: string): string[] {
  const homes = slotWaiters.get(slotKey);
  slotWaiters.delete(slotKey);
  return homes ? [...homes].sort() : [];
}

/**
 * Startup recovery: delete every reservation whose issue has no active merge
 * run. A run lives in the process that started it, so after a restart none is
 * active and every reservation left behind is abandoned. Returns the number of
 * reservations deleted.
 */
export function recoverMergeSlotReservations(isActive: (issueId: string) => boolean): number {
  const db = getOverdeckDatabase();
  const owners = (db.prepare(`SELECT DISTINCT issue_id FROM merge_slot_reservations`).all() as Array<{ issue_id: string }>)
    .map((row) => row.issue_id)
    .filter((issueId) => !isActive(issueId));
  const remove = db.prepare(`DELETE FROM merge_slot_reservations WHERE issue_id = ?`);
  return db.transaction(() => owners.reduce((count, issueId) => count + remove.run(issueId).changes, 0), 'immediate')();
}

/** Test seam: forget every in-memory wait. */
export function resetMergeSlotWaitersForTests(): void {
  slotWaiters.clear();
}
