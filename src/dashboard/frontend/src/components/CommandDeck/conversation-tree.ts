/**
 * The Command Deck conversation tree (.pan/drafts/pan-4223.md WI-10 step 2,
 * FR-26, FR-28, D6, D18, D22).
 *
 * Every row whose parent link names a row in the list nests under it: lanes
 * under their launcher, successors under their predecessor. The lane columns
 * play no part in nesting. Rows render in pre-order at display depth
 * min(natural depth, 2); a deeper row keeps its pre-order position and names
 * its real parent through `flattenedFrom`. A top-level group sits where its
 * best member would sit in the flat list order, so an ended predecessor with
 * a live successor ranks with the successor.
 *
 * A critic or verifier lane nests under the builder it judges when that row is
 * in the list, else under its parent link (D27).
 */
/**
 * The row fields the tree reads. ConversationList's `Conversation` satisfies
 * it; a local type keeps this module free of an import cycle with the list.
 */
export interface TreeConversation {
  id: number;
  createdAt: string;
  sessionAlive: boolean;
  forkStatus?: string | null;
  isWorking?: boolean;
  pendingInputCount?: number;
  /** PAN-7006: the first message was delivered but never started a turn. */
  firstMessageUnsent?: boolean;
  /** PAN-8132: the first message is kept until setup is done. */
  setupWait?: { blocker: string };
  parentConversationId?: number | null;
  criticOfConversationId?: number | null;
  laneKey?: string | null;
  laneReport?: unknown;
  /** PAN-7135: something new since the operator last looked. */
  unread?: boolean;
}

export interface ConversationTreeNode<C extends TreeConversation = TreeConversation> {
  conv: C;
  /** Display depth, min(naturalDepth, 2) (D22). */
  depth: 0 | 1 | 2;
  naturalDepth: number;
  /** Top-level nodes only: every descendant in pre-order, each at its display depth. Empty below the top level. */
  descendants: ConversationTreeNode<C>[];
  /** Parent id when the row has a parent link but the parent is not in `rows` (rendered top level, D6). */
  orphanOf: number | null;
  /** Parent id when naturalDepth > 2 (rendered at depth 2 with a marker, D22). */
  flattenedFrom: number | null;
  /** The judged builder's id when the display parent came from the critic link (D27). */
  criticOf: number | null;
}

export interface ConversationGroupSummary {
  lanes: number;
  successors: number;
  working: number;
  needsYou: number;
  reported: number;
}

/** PAN-7135: unread, and a row that draws the mark. Lanes and critics never do. */
export function showsUnread(conv: TreeConversation): boolean {
  return conv.unread === true && !conv.laneKey && !conv.criticOfConversationId;
}

/** PAN-7135: the root or any row under it shows as unread. */
export function groupHasUnread(node: ConversationTreeNode): boolean {
  return showsUnread(node.conv) || node.descendants.some(({ conv }) => showsUnread(conv));
}

/** The flat list's live predicate (ConversationList `isActive`). */
export function isConversationActive(conv: TreeConversation): boolean {
  return Boolean(conv.sessionAlive || (conv.forkStatus && conv.forkStatus !== 'failed'));
}

function siblingOrder(a: TreeConversation, b: TreeConversation): number {
  const live = Number(isConversationActive(b)) - Number(isConversationActive(a));
  if (live !== 0) return live;
  return Date.parse(a.createdAt) - Date.parse(b.createdAt);
}

/** D27: the judged builder when it is in the list, else the parent link. */
export function displayParentId(conv: TreeConversation, idsInRows: ReadonlySet<number> | ReadonlyMap<number, unknown>): number | null {
  const builderId = conv.criticOfConversationId ?? null;
  if (builderId !== null && builderId !== conv.id && idsInRows.has(builderId)) return builderId;
  return conv.parentConversationId ?? null;
}

/**
 * Nest every row whose display parent is in `rows` (lanes, critics and
 * successors alike); cap display depth at 2. PAN-6990: an optional
 * `keepLink` predicate can refuse a parent link (for example, a link that
 * crosses projects); a refused link reads as a parent outside `rows`, so the
 * child becomes top-level with `orphanOf` set to the parent id.
 */
export function buildConversationTree<C extends TreeConversation>(
  rows: readonly C[],
  keepLink?: (child: C, parent: C) => boolean,
): ConversationTreeNode<C>[] {
  const indexById = new Map<number, number>();
  rows.forEach((conv, index) => { if (!indexById.has(conv.id)) indexById.set(conv.id, index); });
  const parentOf = (conv: C) => displayParentId(conv, indexById);
  const nestsUnder = (conv: C, parentId: number | null): parentId is number =>
    parentId !== null && parentId !== conv.id && indexById.has(parentId)
    && (!keepLink || keepLink(conv, rows[indexById.get(parentId)!]!));
  const children = new Map<number, C[]>();
  for (const conv of rows) {
    const parentId = parentOf(conv);
    if (nestsUnder(conv, parentId)) {
      const siblings = children.get(parentId) ?? [];
      siblings.push(conv);
      children.set(parentId, siblings);
    }
  }
  for (const siblings of children.values()) siblings.sort(siblingOrder);

  const visited = new Set<number>();
  const walk = (conv: C, naturalDepth: number, into: ConversationTreeNode<C>[]): void => {
    for (const child of children.get(conv.id) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      const depth = Math.min(naturalDepth, 2) as 1 | 2;
      const parentId = parentOf(child);
      into.push({
        conv: child,
        depth,
        naturalDepth,
        descendants: [],
        orphanOf: null,
        flattenedFrom: naturalDepth > 2 ? parentId : null,
        criticOf: parentId !== null && parentId === child.criticOfConversationId ? parentId : null,
      });
      walk(child, naturalDepth + 1, into);
    }
  };
  const top = (conv: C, orphanOf: number | null): { node: ConversationTreeNode<C>; rank: number } => {
    visited.add(conv.id);
    const descendants: ConversationTreeNode<C>[] = [];
    walk(conv, 1, descendants);
    const rank = Math.min(indexById.get(conv.id) ?? Infinity, ...descendants.map((node) => indexById.get(node.conv.id) ?? Infinity));
    return { node: { conv, depth: 0, naturalDepth: 0, descendants, orphanOf, flattenedFrom: null, criticOf: null }, rank };
  };

  const groups: Array<{ node: ConversationTreeNode<C>; rank: number }> = [];
  for (const conv of rows) {
    if (visited.has(conv.id)) continue;
    const parentId = parentOf(conv);
    if (nestsUnder(conv, parentId)) continue;
    groups.push(top(conv, parentId !== null && parentId !== conv.id ? parentId : null));
  }
  // Guard: a hand-built parent cycle has no root; list its rows at top level once each.
  for (const conv of rows) {
    if (!visited.has(conv.id)) groups.push(top(conv, null));
  }
  return groups.sort((a, b) => a.rank - b.rank).map((group) => group.node);
}

/** PAN-6990: keep a parent link only when both rows resolve to the same group key. */
export function sameGroupLinks<C>(groupKeyOf: (conv: C) => string): (child: C, parent: C) => boolean {
  return (child, parent) => groupKeyOf(child) === groupKeyOf(parent);
}

export interface GroupMismatch { id: number; listedKey: string; ownKey: string }

/**
 * PAN-6990: the grouped list's invariant. A row is listed under its top-level
 * node's group; returns every row (top-level or nested) whose own key differs.
 */
export function findGroupMismatches<C extends TreeConversation>(
  tree: readonly ConversationTreeNode<C>[],
  groupKeyOf: (conv: C) => string,
): GroupMismatch[] {
  const mismatches: GroupMismatch[] = [];
  for (const node of tree) {
    const listedKey = groupKeyOf(node.conv);
    for (const { conv } of node.descendants) {
      const ownKey = groupKeyOf(conv);
      if (ownKey !== listedKey) mismatches.push({ id: conv.id, listedKey, ownKey });
    }
  }
  return mismatches;
}

/** A row that needs the operator: pending input, an unsent first message (PAN-7006), or an install or sign-in to click (PAN-8132). */
export function conversationNeedsYou(conv: TreeConversation): boolean {
  return (conv.pendingInputCount ?? 0) > 0 || conv.firstMessageUnsent === true
    || (conv.setupWait !== undefined && conv.setupWait.blocker !== 'tools');
}

/** PAN-7110: the group counts over any set of rows (a whole group, or what a closed member hides). */
export function summarizeConversations(convs: readonly TreeConversation[]): ConversationGroupSummary {
  const summary: ConversationGroupSummary = { lanes: 0, successors: 0, working: 0, needsYou: 0, reported: 0 };
  for (const conv of convs) {
    if (conv.laneKey) {
      summary.lanes += 1;
      if (conv.laneReport) summary.reported += 1;
    } else {
      summary.successors += 1;
    }
    if (conv.isWorking) summary.working += 1;
    if (conversationNeedsYou(conv)) summary.needsYou += 1;
  }
  return summary;
}

export function groupSummary(node: ConversationTreeNode): ConversationGroupSummary {
  return summarizeConversations(node.descendants.map(({ conv }) => conv));
}

/**
 * PAN-7107: whether a group starts open. A group with a successor always does;
 * a group of lanes only does while a lane needs the operator (PAN-5335).
 */
export function groupStartsOpen(node: ConversationTreeNode): boolean {
  return node.descendants.some(({ conv }) => !conv.laneKey || conversationNeedsYou(conv));
}
