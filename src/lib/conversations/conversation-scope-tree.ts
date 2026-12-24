/**
 * PAN-6966: the scope tree of one conversation — the conversation itself plus
 * everything it started — for `pan conv tree` and the `/pan-catch-up` skill.
 *
 * The tree is the root, its `/clear` chain (the rows linked to it through
 * `cleared_to_conv_id` in either direction; they share its terminal session and
 * are the same conversation to the operator), and every row reachable from
 * them along a child edge. For rows P (parent end) and C (child end):
 *
 * | # | Edge                  | Condition                                                                 | relation             |
 * |---|-----------------------|---------------------------------------------------------------------------|----------------------|
 * | 1 | `/clear` continuation | P.cleared_to_conv_id = C.id                                               | `clear-continuation` |
 * | 2 | Handoff target        | P.handoff_target_conv_id = C.id                                           | `handoff`            |
 * | 3 | Critic link           | C.critic_of_conversation_id = P.id                                        | `critic`             |
 * | 4 | Parent link           | C.parent_conversation_id = P.id, or (parent null and original parent = P) | `lane` / `successor` |
 * | 5 | Starter link          | C.started_by_conversation_id = P.id, parent and original parent null      | `started`            |
 *
 * The lowest edge number decides the relation when several edges reach a
 * child. Ancestors (rows from which the root is reachable) are never in the
 * tree, even inside a cycle: the cycle is reported in `warnings`. Forward
 * pointers (edges 1 and 2) to a missing row are reported in `missing`.
 * Non-root rows named `agent-*`, `planning-*` or `specialist-*` are dropped:
 * pipeline agents are represented under their issue.
 *
 * Pure: no I/O. The database read lives in `overdeck/conversation-tree-rows.ts`.
 */

export interface ScopeTreeRow {
  /** conversations.rowid */ number: number;
  /** conversations.id (UUID) */ uuid: string;
  name: string;
  title: string | null;
  status: string;
  archivedAt: string | null;
  createdAt: string;
  cwd: string;
  projectKey: string | null;
  issueId: string | null;
  harness: string | null;
  tmuxSession: string | null;
  laneKey: string | null;
  laneRole: string | null;
  parentUuid: string | null;
  originalParentUuid: string | null;
  clearedToUuid: string | null;
  handoffTargetUuid: string | null;
  criticOfUuid: string | null;
  starterUuid: string | null;
}

export type ScopeRelation =
  | 'root'
  | 'clear-chain'
  | 'clear-continuation'
  | 'handoff'
  | 'successor'
  | 'lane'
  | 'critic'
  | 'started';

export interface ScopeTreeConversation {
  row: ScopeTreeRow;
  relation: ScopeRelation;
  self: boolean;
  treeParent: string | null;
  depth: number;
}

export interface ScopeTreeResult {
  conversations: ScopeTreeConversation[];
  missing: Array<{ from: string; field: 'clearedToConvId' | 'handoffTargetConvId'; targetId: string }>;
  warnings: Array<{ kind: 'cycle'; name: string; via: string }>;
}

const PIPELINE_AGENT_NAME = /^(agent|planning|specialist)-/;

interface ChildEdge {
  child: ScopeTreeRow;
  priority: number;
  relation: ScopeRelation;
}

/** The row's effective parent link (edge 4): the parent, or the original parent when the parent is null. */
function parentLink(row: ScopeTreeRow): string | null {
  return row.parentUuid ?? row.originalParentUuid;
}

/** The row's starter link (edge 5): only when it has no parent and no original parent. */
function starterLink(row: ScopeTreeRow): string | null {
  return row.parentUuid === null && row.originalParentUuid === null ? row.starterUuid : null;
}

function pushIndexed(index: Map<string, ScopeTreeRow[]>, key: string | null, row: ScopeTreeRow): void {
  if (key === null) return;
  const list = index.get(key);
  if (list) list.push(row);
  else index.set(key, [row]);
}

function compareRows(a: ScopeTreeRow, b: ScopeTreeRow): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.number - b.number;
}

export function collectTreeConversations(rootUuid: string, rows: readonly ScopeTreeRow[]): ScopeTreeResult {
  const result: ScopeTreeResult = { conversations: [], missing: [], warnings: [] };
  const knownUuids = new Set(rows.map((row) => row.uuid));
  const kept = rows.filter((row) => row.uuid === rootUuid || !PIPELINE_AGENT_NAME.test(row.name));
  const byUuid = new Map(kept.map((row) => [row.uuid, row]));
  const root = byUuid.get(rootUuid);
  if (!root) return result;

  // Inverse indexes: who points at a row (edges 1, 2) and whose link names a row (edges 3-5).
  const clearedFrom = new Map<string, ScopeTreeRow[]>();
  const handoffFrom = new Map<string, ScopeTreeRow[]>();
  const criticChildren = new Map<string, ScopeTreeRow[]>();
  const parentChildren = new Map<string, ScopeTreeRow[]>();
  const starterChildren = new Map<string, ScopeTreeRow[]>();
  for (const row of kept) {
    pushIndexed(clearedFrom, row.clearedToUuid, row);
    pushIndexed(handoffFrom, row.handoffTargetUuid, row);
    pushIndexed(criticChildren, row.criticOfUuid, row);
    pushIndexed(parentChildren, parentLink(row), row);
    pushIndexed(starterChildren, starterLink(row), row);
  }

  // Step 0: the clear chain, followed forward and backward until stable.
  const chain = new Set<string>([root.uuid]);
  const chainQueue: ScopeTreeRow[] = [root];
  while (chainQueue.length > 0) {
    const row = chainQueue.shift()!;
    const linked = [...(clearedFrom.get(row.uuid) ?? [])];
    const next = row.clearedToUuid === null ? undefined : byUuid.get(row.clearedToUuid);
    if (next) linked.push(next);
    for (const member of linked) {
      if (chain.has(member.uuid)) continue;
      chain.add(member.uuid);
      chainQueue.push(member);
    }
  }
  const chainRows = [...chain].map((uuid) => byUuid.get(uuid)!);
  const otherChainRows = chainRows.filter((row) => row.uuid !== root.uuid).sort(compareRows);

  // Step 1: ancestors — every row from which a chain member is reachable, minus the chain.
  const ancestors = new Set<string>();
  const ancestorQueue = [...chainRows];
  const ancestorSeen = new Set(chain);
  while (ancestorQueue.length > 0) {
    const row = ancestorQueue.shift()!;
    const parents: ScopeTreeRow[] = [...(clearedFrom.get(row.uuid) ?? []), ...(handoffFrom.get(row.uuid) ?? [])];
    for (const uuid of [row.criticOfUuid, parentLink(row), starterLink(row)]) {
      const parent = uuid === null ? undefined : byUuid.get(uuid);
      if (parent) parents.push(parent);
    }
    for (const parent of parents) {
      if (ancestorSeen.has(parent.uuid)) continue;
      ancestorSeen.add(parent.uuid);
      ancestors.add(parent.uuid);
      ancestorQueue.push(parent);
    }
  }

  const childEdges = (parent: ScopeTreeRow): ChildEdge[] => {
    const best = new Map<string, ChildEdge>();
    const offer = (child: ScopeTreeRow, priority: number, relation: ScopeRelation): void => {
      const current = best.get(child.uuid);
      if (!current || priority < current.priority) best.set(child.uuid, { child, priority, relation });
    };
    const forward: Array<[string | null, 'clearedToConvId' | 'handoffTargetConvId', number, ScopeRelation]> = [
      [parent.clearedToUuid, 'clearedToConvId', 1, 'clear-continuation'],
      [parent.handoffTargetUuid, 'handoffTargetConvId', 2, 'handoff'],
    ];
    for (const [targetId, field, priority, relation] of forward) {
      if (targetId === null) continue;
      const child = byUuid.get(targetId);
      if (child) offer(child, priority, relation);
      else if (!knownUuids.has(targetId)) result.missing.push({ from: parent.name, field, targetId });
    }
    for (const child of criticChildren.get(parent.uuid) ?? []) offer(child, 3, 'critic');
    for (const child of parentChildren.get(parent.uuid) ?? []) offer(child, 4, child.laneKey !== null ? 'lane' : 'successor');
    for (const child of starterChildren.get(parent.uuid) ?? []) offer(child, 5, 'started');
    return [...best.values()].sort((a, b) => a.priority - b.priority || compareRows(a.child, b.child));
  };

  // Step 2: breadth-first walk from every chain member, root first.
  const visited = new Set(chain);
  const queue: ScopeTreeConversation[] = [];
  for (const row of [root, ...otherChainRows]) {
    const node: ScopeTreeConversation = {
      row,
      relation: row.uuid === root.uuid ? 'root' : 'clear-chain',
      self: true,
      treeParent: null,
      depth: 0,
    };
    result.conversations.push(node);
    queue.push(node);
  }
  while (queue.length > 0) {
    const node = queue.shift()!;
    for (const edge of childEdges(node.row)) {
      if (visited.has(edge.child.uuid)) continue;
      if (ancestors.has(edge.child.uuid)) {
        result.warnings.push({ kind: 'cycle', name: edge.child.name, via: node.row.name });
        continue;
      }
      visited.add(edge.child.uuid);
      const child: ScopeTreeConversation = {
        row: edge.child,
        relation: edge.relation,
        self: false,
        treeParent: node.row.name,
        depth: node.depth + 1,
      };
      result.conversations.push(child);
      queue.push(child);
    }
  }
  return result;
}

/** The lower-cased keys a worker's `parentId` can name a conversation by. */
export function conversationParentKeys(conv: {
  name: string;
  tmuxSession: string | null;
  claudeSessionId: string | null;
}): string[] {
  const keys = [
    conv.tmuxSession,
    `conv-${conv.name}`,
    conv.claudeSessionId === null ? null : `claude-session:${conv.claudeSessionId}`,
  ];
  return keys.filter((key): key is string => key !== null).map((key) => key.toLowerCase());
}

function compareIds(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true });
}

/** Workers whose parent is a tree conversation key or a worker already in the tree, until stable; sorted by id. */
export function collectTreeWorkers<W extends { id: string; parentId: string | null }>(
  conversationKeys: readonly string[],
  workers: readonly W[],
): W[] {
  const keys = new Set(conversationKeys.map((key) => key.toLowerCase()));
  const collected: W[] = [];
  let pending = [...workers];
  let added = true;
  while (added) {
    added = false;
    const rest: W[] = [];
    for (const worker of pending) {
      const parent = worker.parentId?.toLowerCase();
      if (parent !== undefined && keys.has(parent)) {
        collected.push(worker);
        keys.add(worker.id.toLowerCase());
        added = true;
      } else {
        rest.push(worker);
      }
    }
    pending = rest;
  }
  return collected.sort((a, b) => compareIds(a.id, b.id));
}

type IssueSourceKind = 'conversation' | 'worker' | 'launched';

/** The union of tree issues, keyed by upper-cased id, each with every source that named it; sorted by id. */
export function collectTreeIssues(input: {
  conversations: Array<{ name: string; issueId: string | null; launchedIssues: readonly string[] }>;
  workers: Array<{ id: string; issueId: string | null }>;
}): Array<{ id: string; sources: Array<{ kind: IssueSourceKind; node: string }> }> {
  const issues = new Map<string, Array<{ kind: IssueSourceKind; node: string }>>();
  const add = (issueId: string | null, kind: IssueSourceKind, node: string): void => {
    if (issueId === null || issueId.trim() === '') return;
    const id = issueId.trim().toUpperCase();
    const sources = issues.get(id) ?? [];
    if (!sources.some((source) => source.kind === kind && source.node === node)) sources.push({ kind, node });
    issues.set(id, sources);
  };
  for (const conv of input.conversations) {
    add(conv.issueId, 'conversation', conv.name);
    for (const launched of conv.launchedIssues) add(launched, 'launched', conv.name);
  }
  for (const worker of input.workers) add(worker.issueId, 'worker', worker.id);
  return [...issues.entries()]
    .sort(([a], [b]) => compareIds(a, b))
    .map(([id, sources]) => ({ id, sources }));
}
