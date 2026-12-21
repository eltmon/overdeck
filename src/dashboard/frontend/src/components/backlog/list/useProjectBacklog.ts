/**
 * PAN-6397 FR-12, FR-13, NFR-1: one project's backlog rows.
 *
 * It reads the sequence and the order books with the same query keys and
 * result shapes as the /backlog page (`['backlog-sequence', projectKey]`,
 * `['order-books']`), so the caches and their invalidations are shared.
 * PAN-1999: each project has its own sequence, fetched with `?project=<key>`;
 * without a key the request reads the dashboard project's. The prefix filter
 * stays as a guard: a node belongs to the project when its issue prefix is
 * one of `prefixes`. The active order book is
 * the one the server marks `phase: 'active'`; the frontend never re-derives
 * it.
 *
 * State: `loading` while the prefixes or either query are pending (never
 * `none` then), `error` when the sequence cannot be read (or the order books
 * cannot be read and none are cached), `none` when the
 * sequence holds no node of this project, else `ready`.
 */
import { useQuery } from '@tanstack/react-query';
import type { Issue } from '../../../types';
import { useDashboardStore } from '../../../lib/store';
import { useNow } from '../../../hooks/useNow';
import { issueCreatedAtById, issueTitlesByKey } from '../../CommandDeck/agentIdsByIssueKey';
import type { OrderBookView } from '../../orders/types';
import type { SequenceNode, SequenceResponse } from '../BacklogDAG';
import { pickupStageFor } from '../pickupStatus';
import { buildBacklogRows, type BacklogRow } from './backlogRows';

export type ProjectBacklogState = 'loading' | 'error' | 'none' | 'ready';

export interface ProjectBacklog {
  state: ProjectBacklogState;
  rows: BacklogRow[];
  nodeById: ReadonlyMap<string, SequenceNode>;
  refetch: () => void;
}

export async function fetchBacklogSequence(projectKey: string | null = null): Promise<SequenceResponse> {
  const res = await fetch(projectKey ? `/api/backlog/sequence?project=${encodeURIComponent(projectKey)}` : '/api/backlog/sequence');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json() as Promise<SequenceResponse>;
}

export async function fetchOrderBooks(): Promise<OrderBookView[]> {
  const response = await fetch('/api/orders');
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json() as { books?: OrderBookView[] };
  return payload.books ?? [];
}

/** The issue prefix: the text before the last '-', upper-cased. */
export function issuePrefixOf(issueId: string): string {
  const at = issueId.lastIndexOf('-');
  return (at > 0 ? issueId.slice(0, at) : issueId).toUpperCase();
}

const NO_ROWS: BacklogRow[] = [];
const NO_NODES: ReadonlyMap<string, SequenceNode> = new Map();

export function useProjectBacklog(input: {
  projectKey: string | null;
  prefixes: readonly string[] | null;
  laneIssueIds: ReadonlySet<string>;
}): ProjectBacklog {
  const { projectKey } = input;
  const sequence = useQuery<SequenceResponse>({
    queryKey: projectKey ? ['backlog-sequence', projectKey] : ['backlog-sequence'],
    queryFn: () => fetchBacklogSequence(projectKey),
    refetchInterval: 60_000,
  });
  const books = useQuery<OrderBookView[]>({
    queryKey: ['order-books'],
    queryFn: fetchOrderBooks,
    staleTime: 15_000,
    refetchInterval: 60_000,
  });
  const derivedById = useDashboardStore((s) => s.derivedIssueStateByIssueId);
  const issuesRaw = useDashboardStore((s) => s.issuesRaw) as Issue[];
  const now = useNow(60_000);
  const refetch = () => {
    void sequence.refetch();
    void books.refetch();
  };

  if (input.prefixes === null || sequence.isPending || books.isPending) {
    return { state: 'loading', rows: NO_ROWS, nodeById: NO_NODES, refetch };
  }
  // A failed order-book read with nothing cached would make every active-book
  // member read "Not released", so it is an error, not an empty book list.
  if (sequence.isError || (books.isError && books.data === undefined)) {
    return { state: 'error', rows: NO_ROWS, nodeById: NO_NODES, refetch };
  }

  const prefixes = new Set(input.prefixes.map((p) => p.toUpperCase()));
  const belongs = (issueId: string) => prefixes.has(issuePrefixOf(issueId));
  const nodes = (sequence.data.nodes ?? []).filter((node) => belongs(node.issueId));
  if (nodes.length === 0) {
    return { state: 'none', rows: NO_ROWS, nodeById: NO_NODES, refetch };
  }

  const nodeById = new Map(nodes.map((node) => [node.issueId.toUpperCase(), node] as const));
  const active = (books.data ?? []).find((book) => book.phase === 'active') ?? null;
  const createdAt = issueCreatedAtById(issuesRaw);
  const titles = issueTitlesByKey(issuesRaw);
  const rows = buildBacklogRows({
    nodes,
    belongs,
    exclude: input.laneIssueIds,
    stageOf: (issueId) => pickupStageFor((derivedById[issueId] ?? derivedById[issueId.toUpperCase()])?.state),
    createdAtOf: (issueId) => createdAt[issueId] ?? createdAt[issueId.toUpperCase()],
    titleOf: (issueId) => titles[issueId] ?? titles[issueId.toLowerCase()],
    autoPickupBacklog: sequence.data.autoPickupBacklog === true,
    activeBook: active ? { name: active.name, issues: new Set(active.items.map((item) => item.issue.toUpperCase())) } : null,
    now: now.getTime(),
  });
  return { state: 'ready', rows, nodeById, refetch };
}
