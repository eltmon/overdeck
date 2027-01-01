import type { ConversationStartedBy } from '../overdeck/conversation-started-by.js';
import type { ConversationSearchHit } from './ranker.js';
import { classifyChunkMatch, queryTerms } from './match-context.js';

export type ConversationMatchTier = 'title' | 'text' | 'path';

/** What decides between rows that are alike in every step before it: best match, or newest match (PAN-5677). */
export type ConversationSearchSort = 'relevance' | 'recent';

export interface ConversationIdentity {
  conversationId: string;
  projectKey: string | null;
  title: string | null;
  archived: boolean;
  startedBy: ConversationStartedBy;
  /** False for a session that no conversation row names. */
  registered: boolean;
}

export interface TitleMatchedConversation extends Omit<ConversationIdentity, 'registered'> {
  title: string;
  /** Claude session locator for opening; null when the row has no claude-code file. */
  sessionId: string | null;
  cwd: string;
  lastActivityAt: string | null;
}

export interface GroupedConversationHit {
  identity: ConversationIdentity;
  tier: ConversationMatchTier;
  hitCount: number;
  bestHit: ConversationSearchHit | null;
  titleMatch: TitleMatchedConversation | null;
  score: number;
  lastActivityAt: string | null;
  /**
   * Newest chunk `ts` among this row's pool hits, or the title match's last activity, whichever is later (PAN-5677).
   * Text put in by the harness or by Overdeck counts only when the row has nothing else (PAN-2649).
   */
  latestMatchAt: string | null;
}

/** The best kind of match a row has: words of the person, the agent or the title; only paths or code; only injected text. */
type MatchKind = 0 | 1 | 2;
const PROSE = 0;
const PATH_OR_CODE = 1;
const INJECTED = 2;

interface GroupState {
  identity: ConversationIdentity;
  hitCount: number;
  /** The best-ranked hit of each match kind. */
  firstOfKind: [ConversationSearchHit | null, ConversationSearchHit | null, ConversationSearchHit | null];
  titleMatch: TitleMatchedConversation | null;
  latestTs: string | null;
  latestInjectedTs: string | null;
}

/** A row with what the order needs and the caller does not. */
interface RankedGroup {
  row: GroupedConversationHit;
  /** Steps 1 to 4 of the order, most important first; lower wins. */
  steps: readonly number[];
  /** Step 5 for the chosen sort; higher wins. */
  weight: number;
}

/** The newer of two timestamps; a null/unparseable value loses to a valid one, and `a ?? b` when both are invalid. */
function newerTimestamp(a: string | null, b: string | null): string | null {
  const aTime = a ? Date.parse(a) : NaN;
  const bTime = b ? Date.parse(b) : NaN;
  const aValid = !Number.isNaN(aTime);
  const bValid = !Number.isNaN(bTime);
  if (aValid && bValid) return bTime > aTime ? b : a;
  if (aValid !== bValid) return aValid ? a : b;
  return a ?? b;
}

/** Score of a row that only the newest-match query found: below the last rank of the pool, 1 / (60 + 300). */
const LOWEST_SCORE = 1 / 361;
/** A title word counts as much as a first rank in two legs. */
const TITLE_BONUS = 2 / 61;
const HALF_LIFE_DAYS = 30;
const DAY_MS = 86_400_000;

/** Whether a title is the whole query: the same words in the same order. */
export function isExactTitle(title: string | null, query: string): boolean {
  const wanted = queryTerms(query);
  const words = queryTerms(title ?? '');
  return wanted.length > 0 && wanted.length === words.length && wanted.every((term, index) => term === words[index]);
}

/** A row without a date counts as the oldest. */
function timeOf(row: GroupedConversationHit): number {
  return Date.parse(row.latestMatchAt ?? '') || 0;
}

function relevanceOf(row: GroupedConversationHit, now: number): number {
  const ageDays = Math.max(0, now - timeOf(row)) / DAY_MS;
  return (Math.max(row.score, LOWEST_SCORE) + (row.titleMatch ? TITLE_BONUS : 0)) * 0.5 ** (ageDays / HALF_LIFE_DAYS);
}

/**
 * The one order of conversation hits (PAN-2649 D-6). The first difference decides:
 * the whole title is the query; the kind of match; active, then archived, then no
 * conversation; started by a person; the chosen sort; number of hits; id.
 */
function compareGroups(a: RankedGroup, b: RankedGroup): number {
  for (const [index, step] of a.steps.entries()) {
    if (step !== b.steps[index]) return step - b.steps[index]!;
  }
  if (a.weight !== b.weight) return b.weight - a.weight;
  if (a.row.hitCount !== b.row.hitCount) return b.row.hitCount - a.row.hitCount;
  const aId = a.row.identity.conversationId;
  const bId = b.row.identity.conversationId;
  return aId < bId ? -1 : aId > bId ? 1 : 0;
}

export function groupConversationHits(input: {
  hits: ConversationSearchHit[];
  titleMatches: TitleMatchedConversation[];
  query: string;
  resolve: (rootSessionId: string) => ConversationIdentity;
  limit: number;
  sort?: ConversationSearchSort;
  now?: number;
}): { rows: GroupedConversationHit[]; total: number } {
  const { hits, titleMatches, query, resolve, limit, sort = 'relevance', now = Date.now() } = input;
  const groups = new Map<string, GroupState>();

  for (const hit of hits) {
    const root = hit.parentSessionId ?? hit.sessionId;
    const identity = resolve(root);
    const key = identity.conversationId;
    let group = groups.get(key);
    if (!group) {
      group = newGroup(identity);
      groups.set(key, group);
    }
    group.hitCount += 1;
    const kind = matchKindOf(hit, query);
    group.firstOfKind[kind] ??= hit;
    if (kind === INJECTED) group.latestInjectedTs = newerTimestamp(group.latestInjectedTs, hit.ts);
    else group.latestTs = newerTimestamp(group.latestTs, hit.ts);
  }

  for (const titleMatch of titleMatches) {
    const key = titleMatch.conversationId;
    let group = groups.get(key);
    if (!group) {
      group = newGroup({
        conversationId: titleMatch.conversationId,
        projectKey: titleMatch.projectKey,
        title: titleMatch.title,
        archived: titleMatch.archived,
        startedBy: titleMatch.startedBy,
        registered: true,
      });
      groups.set(key, group);
    } else {
      group.identity = { ...group.identity, title: titleMatch.title, archived: titleMatch.archived };
    }
    group.titleMatch = titleMatch;
  }

  const ranked = [...groups.values()].map((group): RankedGroup => {
    const { identity, titleMatch, firstOfKind } = group;
    const foundIn = firstOfKind.findIndex(Boolean);
    const bestHit = firstOfKind[foundIn] ?? null;
    const latestTs = newerTimestamp(group.latestTs, titleMatch?.lastActivityAt ?? null);
    const row: GroupedConversationHit = {
      identity,
      tier: titleMatch ? 'title' : bestHit && classifyChunkMatch(bestHit.text, query) === 'path' ? 'path' : 'text',
      hitCount: group.hitCount,
      bestHit,
      titleMatch,
      score: bestHit?.rrfScore ?? 0,
      lastActivityAt: bestHit?.ts ?? titleMatch?.lastActivityAt ?? null,
      latestMatchAt: latestTs ?? (!titleMatch && foundIn === INJECTED ? group.latestInjectedTs : null),
    };
    return {
      row,
      steps: [
        isExactTitle(identity.title, query) ? 0 : 1,
        titleMatch ? PROSE : foundIn,
        !identity.registered ? 2 : identity.archived ? 1 : 0,
        identity.startedBy === 'operator' || identity.startedBy === 'unknown' ? 0 : 1,
      ],
      weight: sort === 'recent' ? timeOf(row) : relevanceOf(row, now),
    };
  });
  ranked.sort(compareGroups);
  return { rows: ranked.slice(0, limit).map(({ row }) => row), total: ranked.length };
}

function newGroup(identity: ConversationIdentity): GroupState {
  return { identity, hitCount: 0, firstOfKind: [null, null, null], titleMatch: null, latestTs: null, latestInjectedTs: null };
}

function matchKindOf(hit: ConversationSearchHit, query: string): MatchKind {
  if (hit.origin === 'injected') return INJECTED;
  return classifyChunkMatch(hit.text, query) === 'text' ? PROSE : PATH_OR_CODE;
}
