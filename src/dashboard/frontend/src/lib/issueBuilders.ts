/**
 * Which live conversation builds an issue (PAN-7562).
 *
 * A conversation builds many issues, so its issue link does not tell what it
 * works on now. Its row in the shared `['conversations']` list names every issue
 * it worked on, newest first (`workedIssues`), and carries its live state. From
 * both this names one builder per issue: a conversation that works on it now, or
 * one that waits or went on to another issue. No request of its own.
 */
import { useQuery } from '@tanstack/react-query';
import type { WorkedIssue } from '@overdeck/contracts';

import type { Conversation } from '../components/CommandDeck/conversation-types';
import { resolveConversationStatus, type ConversationStatusKind } from '../components/CommandDeck/conversationStatus';
import { isOfflineLinked } from '../components/CommandDeck/LinkedConversationRow';
import { fetchConversations } from './conversationListFetch';
import { conversationRouteKey } from './linkedConversation';

export interface IssueBuilder {
  /** `waiting`: it is idle, asks something, or went on to another issue. */
  kind: 'building' | 'waiting';
  /** The conversation's title; without one, its name. */
  name: string;
  href: string;
  /** One sentence for the hover text. */
  hint: string;
  /** Only the issue link connects it to the issue: it may just have talked about it. */
  onlyLinked: boolean;
  /** Since when it waits: its last turn. Only of a conversation that waits on this issue; when it left another one, nobody knows (PAN-7647). */
  sinceMs?: number;
}

/** Ended, failed and offline conversations are nobody. */
const NOBODY: ReadonlySet<ConversationStatusKind> = new Set(['ended', 'error', 'offline']);

/** Older linked machines and rows that the server has not enriched yet have the issue link alone. A lane's parent owns its link. */
function workedIssuesOf(row: Conversation): readonly WorkedIssue[] {
  if (row.workedIssues) return row.workedIssues;
  return row.issueId && !row.laneRole ? [{ issueId: row.issueId, at: row.createdAt, by: 'issue' }] : [];
}

interface Candidate { builder: IssueBuilder; rank: number; atMs: number }

function buildersOf(rows: readonly Conversation[]): Record<string, IssueBuilder> {
  const best = new Map<string, Candidate>();
  for (const row of rows) {
    // An offline machine's row keeps the state it had when the machine went away.
    if (isOfflineLinked(row)) continue;
    const { kind } = resolveConversationStatus({
      ...row, isAwaitingPermission: false, isCompacting: row.compacting === true, usageLimited: false, offlineLinked: false,
    });
    if (NOBODY.has(kind)) continue;
    const name = row.title || row.name;
    const href = `/conv/${conversationRouteKey(row)}`;
    const worked = workedIssuesOf(row);
    worked.forEach(({ issueId, at, by }, index) => {
      const movedOn = index > 0;
      const building = !movedOn && kind === 'live';
      const hint = movedOn ? `${name} works on ${worked[0]!.issueId} now.`
        : building ? `${name} is building it.`
          : kind === 'needs-you' ? `${name} waits for an answer.` : `${name} has stopped for now.`;
      const sinceMs = building || movedOn ? 0 : Date.parse(row.lastActivityAt ?? '') || 0;
      const candidate: Candidate = {
        builder: { kind: building ? 'building' : 'waiting', name, href, hint, onlyLinked: by === 'issue', ...(sinceMs > 0 ? { sinceMs } : {}) },
        rank: building ? 0 : movedOn ? 2 : 1,
        atMs: Date.parse(at) || 0,
      };
      const key = issueId.toUpperCase();
      const held = best.get(key);
      if (!held || candidate.rank < held.rank || (candidate.rank === held.rank && candidate.atMs > held.atMs)) best.set(key, candidate);
    });
  }
  return Object.fromEntries([...best].map(([issueId, { builder }]) => [issueId, builder]));
}

const NO_BUILDERS: Record<string, IssueBuilder> = {};
/** Every row of a page asks the same question about the same list. */
const kept = new WeakMap<readonly Conversation[], Record<string, IssueBuilder>>();

/** The builder of each issue, by its ID in capitals. */
export function issueBuildersOf(rows: readonly Conversation[]): Record<string, IssueBuilder> {
  if (!Array.isArray(rows)) return NO_BUILDERS;
  let builders = kept.get(rows);
  if (!builders) kept.set(rows, builders = buildersOf(rows));
  return builders;
}

/**
 * The shared conversation list, read through `select`: a reader renders only when its own answer changed.
 * Many rows read it, so it has no poll of its own: the app chrome keeps the entry fresh on every page.
 */
export function useConversationFacts<T>(select: (rows: Conversation[]) => T) {
  return useQuery({
    queryKey: ['conversations'],
    queryFn: fetchConversations,
    staleTime: Infinity,
    select,
  });
}

/** For a page. `loaded` is also true after a failed read, so that a page does not wait forever. */
export function useIssueBuilders(): { builders: Record<string, IssueBuilder>; loaded: boolean } {
  const { data, isPending } = useConversationFacts(issueBuildersOf);
  return { builders: data ?? NO_BUILDERS, loaded: !isPending };
}

/** For one row. */
export function useIssueBuilder(issueId: string): { builder: IssueBuilder | undefined; loaded: boolean } {
  const { data, isPending } = useConversationFacts((rows) => issueBuildersOf(rows)[issueId.toUpperCase()] ?? null);
  return { builder: data ?? undefined, loaded: !isPending };
}

const buildingIdsOf = (rows: Conversation[]): string[] =>
  Object.entries(issueBuildersOf(rows)).filter(([, builder]) => builder.kind === 'building').map(([issueId]) => issueId).sort();
const NO_IDS: readonly string[] = [];

/** The issues, by their IDs in capitals, that a conversation works on now. The same array until one of them changed. */
export function useBuildingIssueIds(): readonly string[] {
  return useConversationFacts(buildingIdsOf).data ?? NO_IDS;
}
