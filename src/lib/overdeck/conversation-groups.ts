/**
 * The threads of the conversation list: a root row and its display children
 * (lanes, critics, handoff, fork and `/clear` successors). Only the root of a
 * thread is settled. Mirrors groupByDisplayRoot in the Command Deck (D27).
 */
import type { LegacyConversation } from './conversations.js';

const MAX_PARENT_HOPS = 64;

interface GroupableRow {
  id: number;
  parentConversationId: number | null;
  criticOfConversationId: number | null;
}

/** D27 display parent among `ids`, else null (mirrors CommandDeck/conversation-tree.ts displayParentId). */
export function displayParentIdOf(row: GroupableRow, ids: ReadonlySet<number>): number | null {
  const builderId = row.criticOfConversationId;
  if (builderId !== null && builderId !== row.id && ids.has(builderId)) return builderId;
  const parentId = row.parentConversationId;
  if (parentId !== null && parentId !== row.id && ids.has(parentId)) return parentId;
  return null;
}

/** The display root row for `row` among `byId` (mirrors groupByDisplayRoot's root walk). A cycle or a chain longer than 64 makes the row its own root. */
export function displayRootOf<T extends GroupableRow>(row: T, byId: ReadonlyMap<number, T>): T {
  const ids = new Set(byId.keys());
  const seen = new Set<number>([row.id]);
  let current = row;
  for (let hops = 0; hops < MAX_PARENT_HOPS; hops++) {
    const parentId = displayParentIdOf(current, ids);
    if (parentId === null) return current;
    if (seen.has(parentId)) return row;
    seen.add(parentId);
    current = byId.get(parentId)!;
  }
  return row;
}

/** Root id → members (root first). A parent chain longer than 64 or a cycle makes the row its own root. */
export function groupByDisplayRoot<T extends GroupableRow>(rows: readonly T[]): Map<number, T[]> {
  const byId = new Map<number, T>();
  for (const row of rows) if (!byId.has(row.id)) byId.set(row.id, row);

  const groups = new Map<number, T[]>();
  for (const row of byId.values()) {
    const root = displayRootOf(row, byId);
    const members = groups.get(root.id) ?? [];
    if (root.id === row.id) members.unshift(row);
    else members.push(row);
    groups.set(root.id, members);
  }
  return groups;
}

/** The members of one group (root first) whose pull requests are the thread's own: the root and its successors, not lanes, critics or what follows them. */
export function ownMembersOf<T extends GroupableRow & { laneKey: string | null }>(members: readonly T[]): T[] {
  const ids = new Set(members.map((member) => member.id));
  const own = new Set([members[0]!.id]);
  // Members come in any order, so go on until a round adds nobody.
  for (let before = 0; before < own.size;) {
    before = own.size;
    for (const member of members) {
      const parentId = displayParentIdOf(member, ids);
      if (!member.laneKey && member.criticOfConversationId === null && parentId !== null && own.has(parentId)) own.add(member.id);
    }
  }
  return members.filter((member) => own.has(member.id));
}

/** PAN-5611 D1: the display root's name for `name` among `rows`, or `name` when it is not listed. */
export function displayRootNameOf(name: string, rows: readonly LegacyConversation[]): string {
  const byId = new Map<number, LegacyConversation>();
  for (const row of rows) if (!byId.has(row.id)) byId.set(row.id, row);
  const row = rows.find((r) => r.name === name);
  if (!row) return name;
  return displayRootOf(row, byId).name;
}
