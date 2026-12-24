/**
 * PAN-7110 WI-3: one conversation group laid out as flat thread rows
 * (.pan/drafts/PAN-7110.md, FR-1 to FR-4, D-1 to D-6). No React.
 *
 * The root and its line of successors are members: they share one spine and
 * one left edge at any chain length. At each member the main line continues
 * with the successor whose successor subtree holds the group's best
 * candidate (D-2); that candidate is "Latest" (D-3). Under each member, on
 * its bar: its lanes (each followed by its own children), its side branches
 * (other successors, each followed by its own children), then its archived
 * line and, when open, the archived rows. Closing a member hides its bar and
 * every later member (D-4); a hidden selected row stays visible (D-6).
 *
 * `buildConversationTree` is unchanged; this reads one of its top-level nodes.
 */
import {
  displayParentId,
  groupStartsOpen,
  isConversationActive,
  showsUnread,
  summarizeConversations,
  type ConversationTreeNode,
  type TreeConversation,
} from './conversation-tree';

export interface ThreadConversation extends TreeConversation {
  name: string;
  title?: string | null;
  parentConversationName?: string | null;
  archivedChildCount?: number;
  /** D-7: linked and vault rows have no archived line. */
  origin?: 'local' | 'vault' | 'linked';
}

export type ThreadRowKind = 'member' | 'lane' | 'branch' | 'archive-line' | 'archive-state' | 'archived';

/** One flat row. Every field but `conv` is a primitive, so rows compare shallowly. */
export interface ThreadRow<C> {
  /** conv-<id> | archive-<parentId> | archive-state-<parentId> | archived-<id> */
  key: string;
  kind: ThreadRowKind;
  /** archive-line and archive-state: the parent conversation. */
  conv: C;
  /** aria-level: root 1, other members 2, their lanes one more, and so on. */
  level: number;
  /** Members 0; deeper rows stay at 2. */
  indent: 0 | 1 | 2;
  /** Null: nothing to open. */
  expanded: boolean | null;
  /** Members only: the group has a successor. */
  inThread: boolean;
  latest: boolean;
  /** Members only: spine above the mark. */
  lineUp: boolean;
  /** Members only: spine below the mark. */
  lineDown: boolean;
  /** Other kinds: the spine passes on the left. */
  spine: boolean;
  /** Last row beside this member's bar. */
  barEnd: boolean;
  familyStart: boolean;
  familyEnd: boolean;
  lead: 'none' | 'continued' | 'side-branch';
  parentId: number | null;
  parentName: string | null;
  parentTitle: string | null;
  /** "2 lanes · 1 working · 1 reported" or ''. */
  summary: string;
  archivedCount: number;
  /** PAN-7135: a closed member hides an unread conversation. */
  unreadInside: boolean;
}

export interface ArchivedChildren<C> { state: 'loading' | 'error' | 'ready'; rows: readonly C[] }

export interface ThreadLayoutOptions<C> {
  isOpen: (name: string, startsOpen: boolean) => boolean;
  selectedName: string | null;
  /** False on the Favorites tab. */
  showArchived: boolean;
  /** Parent names whose archived line is open. */
  archivedOpen: ReadonlySet<string>;
  archivedChildren: ReadonlyMap<string, ArchivedChildren<C>>;
}

const isLane = (conv: TreeConversation): boolean => Boolean(conv.laneKey || conv.criticOfConversationId);

/** D-2: active first, failed last, then newest `createdAt`, then highest id. Negative: `a` is preferred. */
function compareCandidates(a: TreeConversation, b: TreeConversation): number {
  const rank = (conv: TreeConversation) => (isConversationActive(conv) ? 0 : conv.forkStatus === 'failed' ? 2 : 1);
  return rank(a) - rank(b) || Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id;
}

/** The non-zero counts of `convs`, in the order PAN-4223 WI-10 fixed (moved from ConversationList). */
export function summaryText(convs: readonly TreeConversation[]): string {
  const { successors, lanes, working, needsYou, reported } = summarizeConversations(convs);
  const parts: string[] = [];
  if (successors > 0) parts.push(`${successors} ${successors === 1 ? 'successor' : 'successors'}`);
  if (lanes > 0) parts.push(`${lanes} ${lanes === 1 ? 'lane' : 'lanes'}`);
  if (working > 0) parts.push(`${working} working`);
  if (needsYou > 0) parts.push(`${needsYou} needs you`);
  if (reported > 0) parts.push(`${reported} reported`);
  return parts.join(' · ');
}

/** The group's children by display parent, in the tree's order (live first, then oldest). */
function childrenByParent<C extends TreeConversation>(node: ConversationTreeNode<C>): Map<number, C[]> {
  const ids = new Set<number>([node.conv.id, ...node.descendants.map(({ conv }) => conv.id)]);
  const childrenOf = new Map<number, C[]>();
  for (const { conv } of node.descendants) {
    const parentId = displayParentId(conv, ids);
    if (parentId === null) continue;
    const siblings = childrenOf.get(parentId) ?? [];
    siblings.push(conv);
    childrenOf.set(parentId, siblings);
  }
  return childrenOf;
}

/** D-2: the best of `conv` and every row reached from it through successor links. */
function bestBySuccessorLinks<C extends TreeConversation>(conv: C, childrenOf: ReadonlyMap<number, C[]>): C {
  let best = conv;
  for (const child of childrenOf.get(conv.id) ?? []) {
    if (isLane(child)) continue;
    const candidate = bestBySuccessorLinks(child, childrenOf);
    if (compareCandidates(candidate, best) < 0) best = candidate;
  }
  return best;
}

/** D-3: the group's Latest row, or null when the root has no successor. */
function latestOf<C extends TreeConversation>(root: C, childrenOf: ReadonlyMap<number, C[]>): C | null {
  const successors = (childrenOf.get(root.id) ?? []).filter((child) => !isLane(child));
  if (successors.length === 0) return null;
  return successors.map((child) => bestBySuccessorLinks(child, childrenOf)).sort(compareCandidates)[0]!;
}

/** Every row under `conv` in the group, in pre-order. */
function subtreeOf<C extends TreeConversation>(conv: C, childrenOf: ReadonlyMap<number, C[]>): C[] {
  const rows: C[] = [];
  for (const child of childrenOf.get(conv.id) ?? []) rows.push(child, ...subtreeOf(child, childrenOf));
  return rows;
}

export function layoutThread<C extends ThreadConversation>(node: ConversationTreeNode<C>, options: ThreadLayoutOptions<C>): ThreadRow<C>[] {
  const childrenOf = childrenByParent(node);
  const byId = new Map<number, C>([node.conv, ...node.descendants.map(({ conv }) => conv)].map((conv) => [conv.id, conv]));
  const lanesOf = (conv: C) => (childrenOf.get(conv.id) ?? []).filter(isLane);
  const nextOf = (conv: C) => (childrenOf.get(conv.id) ?? []).filter((child) => !isLane(child));
  // D-7: no archived line on the Favorites tab, or on a linked or vault row (another machine owns its children).
  const archivedCountOf = (conv: C) => (options.showArchived && conv.origin !== 'linked' && conv.origin !== 'vault' ? conv.archivedChildCount ?? 0 : 0);
  const latest = latestOf(node.conv, childrenOf);
  const inThread = nextOf(node.conv).length > 0;
  const rows: ThreadRow<C>[] = [];

  const base = (conv: C, kind: ThreadRowKind, level: number, indent: number): ThreadRow<C> => {
    const parentId = conv === node.conv ? node.orphanOf : displayParentId(conv, byId);
    const parent = parentId === null ? undefined : byId.get(parentId);
    return {
      key: `conv-${conv.id}`, kind, conv, level, indent: Math.min(indent, 2) as 0 | 1 | 2,
      expanded: null, inThread: false, latest: conv === latest, lineUp: false, lineDown: false, spine: false,
      barEnd: false, familyStart: false, familyEnd: false, lead: 'none',
      parentId, parentName: parent?.name ?? conv.parentConversationName ?? null,
      parentTitle: parent ? parent.title ?? parent.name : null,
      summary: '', archivedCount: conv.archivedChildCount ?? 0, unreadInside: false,
    };
  };

  /** The archived line of `owner` and, when open, its rows or one state row. */
  const archiveRows = (owner: C, level: number, indent: number, spine: boolean): ThreadRow<C>[] => {
    const count = archivedCountOf(owner);
    if (count === 0) return [];
    const open = options.archivedOpen.has(owner.name);
    const ownerRow = base(owner, 'archive-line', level, indent);
    const parentFields = { parentId: owner.id, parentName: owner.name, parentTitle: owner.title ?? owner.name, latest: false, spine, archivedCount: count };
    const line: ThreadRow<C> = { ...ownerRow, ...parentFields, key: `archive-${owner.id}`, expanded: open };
    if (!open) return [line];
    const children = options.archivedChildren.get(owner.name);
    if (!children || children.state !== 'ready') {
      return [line, { ...ownerRow, ...parentFields, key: `archive-state-${owner.id}`, kind: 'archive-state', level: level + 1, indent: Math.min(indent + 1, 2) as 0 | 1 | 2 }];
    }
    return [line, ...children.rows.map((conv) => ({
      ...base(conv, 'archived', level + 1, indent + 1), ...parentFields, archivedCount: 0, key: `archived-${conv.id}`,
    }))];
  };

  /** Rule 6: a lane or side branch, then its own children (always shown) and archived line. */
  const barSubtree = (conv: C, kind: 'lane' | 'branch', level: number, indent: number, spine: boolean, lead: ThreadRow<C>['lead']): ThreadRow<C>[] => {
    const out: ThreadRow<C>[] = [{ ...base(conv, kind, level, indent), spine, lead }];
    for (const child of childrenOf.get(conv.id) ?? []) {
      const childIsLane = isLane(child);
      const childLead = childIsLane ? 'none' : kind === 'lane' ? 'continued' : 'side-branch';
      out.push(...barSubtree(child, childIsLane ? 'lane' : 'branch', level + 1, indent + 1, spine, childLead));
    }
    out.push(...archiveRows(conv, level + 1, indent + 1, spine));
    return out;
  };

  let member: C | null = node.conv;
  for (let index = 0; member; index++) {
    const conv: C = member;
    const first = index === 0;
    const level = first ? 1 : 2;
    const lanes = lanesOf(conv);
    const nexts = nextOf(conv);
    const archived = archivedCountOf(conv);
    const has = lanes.length > 0 || nexts.length > 0 || archived > 0;
    // D-5: a root follows PAN-7107, or starts open when its only children are archived; later members start open.
    const startsOpen = !first || groupStartsOpen(node) || (lanes.length === 0 && nexts.length === 0 && archived > 0);
    const open = has && options.isOpen(conv.name, startsOpen);
    const main = open ? nexts.find((child) => latest !== null && (child === latest || subtreeOf(child, childrenOf).includes(latest))) ?? nexts[0] ?? null : null;
    const sides = open ? nexts.filter((child) => child !== main) : [];
    const hidden = has && !open ? subtreeOf(conv, childrenOf) : [];

    // Rule 10.
    const summary = first && nexts.length > 0 ? summaryText(node.descendants.map(({ conv: row }) => row))
      : hidden.length > 0 ? summaryText(hidden)
        : open && lanes.length > 0 ? summaryText(lanes.flatMap((lane) => [lane, ...subtreeOf(lane, childrenOf)]))
          : '';
    const memberRow: ThreadRow<C> = {
      ...base(conv, 'member', level, 0),
      expanded: has ? open : null, inThread, lineUp: !first, lineDown: main !== null, summary,
      // The selected row stays visible (rule 9) and draws its own mark.
      unreadInside: hidden.some((row) => showsUnread(row) && row.name !== options.selectedName),
      lead: first ? (node.orphanOf !== null && !isLane(conv) ? 'continued' : 'none') : 'continued',
    };
    rows.push(memberRow);

    if (open) {
      const spine = main !== null;
      const bar: ThreadRow<C>[] = [
        ...lanes.flatMap((lane) => barSubtree(lane, 'lane', level + 1, 1, spine, 'none')),
        ...sides.flatMap((side) => barSubtree(side, 'branch', level + 1, 1, spine, 'side-branch')),
        ...archiveRows(conv, level + 1, 1, spine),
      ];
      if (bar.length > 0) bar[bar.length - 1] = { ...bar[bar.length - 1]!, barEnd: true };
      rows.push(...bar);
    } else {
      // Rule 9: a hidden selected row stays visible, directly after its closed member.
      const selected = hidden.find((row) => row.name === options.selectedName);
      // D-6 for archived rows too: an open archived conversation stays visible under its closed member.
      const archivedOwner = !selected && options.selectedName && options.showArchived
        ? [conv, ...hidden].find((owner) => options.archivedChildren.get(owner.name)?.rows.some((row) => row.name === options.selectedName))
        : undefined;
      const selectedArchived = archivedOwner
        ? options.archivedChildren.get(archivedOwner.name)!.rows.find((row) => row.name === options.selectedName)
        : undefined;
      if (archivedOwner && selectedArchived) {
        rows.push({
          ...base(selectedArchived, 'archived', level + 1, 1),
          key: `archived-${selectedArchived.id}`, barEnd: true, latest: false, archivedCount: 0,
          parentId: archivedOwner.id, parentName: archivedOwner.name, parentTitle: archivedOwner.title ?? archivedOwner.name,
        });
      }
      if (selected) {
        if (isLane(selected)) {
          rows.push({ ...base(selected, 'lane', level + 1, 1), barEnd: true });
        } else {
          rows[rows.length - 1] = { ...memberRow, lineDown: true };
          rows.push({ ...base(selected, 'member', 2, 0), inThread, lineUp: true, lead: 'continued' });
        }
      }
    }
    member = main;
  }

  rows[0] = { ...rows[0]!, familyStart: true };
  rows[rows.length - 1] = { ...rows[rows.length - 1]!, familyEnd: true };
  return rows;
}
