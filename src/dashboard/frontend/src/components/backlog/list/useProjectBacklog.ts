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
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { Issue } from '../../../types';
import { useDashboardStore } from '../../../lib/store';
import { issueMoments } from '../../../lib/issueTimes';
import { issueByIdentifier } from '../../../lib/selectors/issueIndex';
import { issueTitlesByKey } from '../../CommandDeck/agentIdsByIssueKey';
import type { OrderBookView } from '../../orders/types';
import type { SequenceNode, SequenceResponse } from '../sequence';
import { pickupStageFor } from '../pickupStatus';
import { buildBacklogRows, type BacklogRow } from './backlogRows';
import type { WordsOf } from '../../issue-times/useWordsOf';
import { mergeUnrankedNodes } from '../unrankedNodes';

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

export async function fetchOrderBooks(projectKey: string | null = null): Promise<OrderBookView[]> {
  const response = await fetch(projectKey ? `/api/orders?project=${encodeURIComponent(projectKey)}` : '/api/orders');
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
const EMPTY = { rows: NO_ROWS, nodeById: NO_NODES };

export interface ProjectBacklogInput {
  projectKey: string | null;
  prefixes: readonly string[] | null;
  /** PAN-7807: a ticket of a shared prefix whose home is another project is not listed here. */
  isElsewhere?: (issueId: string) => boolean;
  laneIssueIds: ReadonlySet<string>;
  /** The page's `useWordsOf()`. */
  wordsOf: WordsOf;
  /** Also list the open issues the sequence has not ranked yet (the Backlog page). */
  includeUnranked?: boolean;
  /**
   * Read this project's own order books, without a refresh interval (the Backlog
   * page). Absent: the dashboard project's, as Project Home reads them.
   */
  booksOf?: string | null;
}

/** One project's sequence. Call it once per page: every observer keeps its own refresh interval. */
export function useBacklogSequence(projectKey: string | null): UseQueryResult<SequenceResponse> {
  return useQuery<SequenceResponse>({
    queryKey: projectKey ? ['backlog-sequence', projectKey] : ['backlog-sequence'],
    queryFn: () => fetchBacklogSequence(projectKey),
    refetchInterval: 60_000,
  });
}

export function useProjectBacklog(input: ProjectBacklogInput): ProjectBacklog {
  return useBacklogRows(useBacklogSequence(input.projectKey), input);
}

const orderBooksKey = (project: string | null | undefined) => (project ? ['order-books', project] : ['order-books']);

/** Whether the order books of the Backlog page (`booksOf`) have not answered yet. It asks nothing itself. */
export function useOrderBooksReading(booksOf: string | null): boolean {
  return useQuery({ queryKey: orderBooksKey(booksOf), queryFn: () => fetchOrderBooks(booksOf), enabled: false }).isPending;
}

/** Whether the sequence is here with issues in it. It asks nothing itself. */
export function useSequenceKnown(projectKey: string | null): boolean {
  const { data } = useQuery<SequenceResponse>({
    queryKey: projectKey ? ['backlog-sequence', projectKey] : ['backlog-sequence'], queryFn: () => fetchBacklogSequence(projectKey), enabled: false,
  });
  return (data?.nodes?.length ?? 0) > 0;
}

export function useBacklogRows(sequence: UseQueryResult<SequenceResponse>, input: ProjectBacklogInput): ProjectBacklog {
  const books = useQuery<OrderBookView[]>({
    queryKey: orderBooksKey(input.booksOf),
    queryFn: () => fetchOrderBooks(input.booksOf ?? null),
    staleTime: 15_000,
    refetchInterval: input.booksOf === undefined ? 60_000 : false,
  });
  const derivedById = useDashboardStore((s) => s.derivedIssueStateByIssueId);
  const issuesRaw = useDashboardStore((s) => s.issuesRaw) as Issue[];
  const refetch = () => {
    void sequence.refetch();
    void books.refetch();
  };

  if (input.prefixes === null || sequence.isPending || books.isPending) {
    return { state: 'loading', ...EMPTY, refetch };
  }
  // A failed order-book read with nothing cached would make every active-book
  // member read "Not released", so it is an error, not an empty book list.
  if (sequence.isError || (books.isError && books.data === undefined)) {
    return { state: 'error', ...EMPTY, refetch };
  }

  const prefixes = new Set(input.prefixes.map((p) => p.toUpperCase()));
  const belongs = (issueId: string) => prefixes.has(issuePrefixOf(issueId)) && !input.isElsewhere?.(issueId);
  const ranked = sequence.data.nodes ?? [];
  const all = input.includeUnranked ? mergeUnrankedNodes(ranked, sequence.data.unranked ?? []) : ranked;
  const nodes = all.filter((node) => belongs(node.issueId));
  if (nodes.length === 0) {
    return { state: 'none', ...EMPTY, refetch };
  }

  const nodeById = new Map(nodes.map((node) => [node.issueId.toUpperCase(), node] as const));
  const active = (books.data ?? []).find((book) => book.phase === 'active') ?? null;
  const titles = issueTitlesByKey(issuesRaw);
  const derivedOf = (issueId: string) => derivedById[issueId] ?? derivedById[issueId.toUpperCase()];
  const stateOf = (issueId: string) => derivedOf(issueId)?.state;
  const otherWordOf = (issueId: string) => (derivedOf(issueId) ? input.wordsOf(issueId).text : null);
  const rows = buildBacklogRows({
    nodes,
    belongs,
    exclude: input.laneIssueIds,
    stageOf: (issueId) => pickupStageFor(stateOf(issueId)),
    wordsOf: input.wordsOf,
    otherWordOf,
    momentsOf: (issueId) => issueMoments(issueId, derivedOf(issueId), issueByIdentifier(issuesRaw, issueId)),
    titleOf: (issueId) => titles[issueId] ?? titles[issueId.toLowerCase()],
    autoPickupBacklog: sequence.data.autoPickupBacklog === true,
    activeBook: active ? { name: active.name, issues: new Set(active.items.map((item) => item.issue.toUpperCase())) } : null,
  });
  return { state: 'ready', rows, nodeById, refetch };
}
