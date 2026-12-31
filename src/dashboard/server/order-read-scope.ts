/**
 * PAN-6944 (the order-book part of PAN-6303): which order-book items a caller may read in full.
 *
 * The `?project=` query on `/api/orders*` only selects whose books are read. It never widens what
 * the caller sees. Each item is judged by its HOME: the pinned home of a spanning issue
 * (`orderPinnedHomes`), else the project that runs its work (`orderWorkProjectOf`). When the caller
 * cannot read that project, the item is returned as a bounded summary only, `{ issue, status,
 * waitingReason }`, and every per-issue side channel is dropped for it: its readiness (`hasPrd`),
 * its validation findings, its progress row, its prerequisite edges and its brief lines. A prerequisite
 * that the caller cannot read, in the book or outside it, keeps the state of its landing but not the
 * reason, which names branches and pull requests (PAN-8314).
 *
 * Who is restricted: an isolated agent token (`isolatedCallerOf`, so only while isolation is on),
 * the same callers the isolated-agent fence holds to their own issue. Such a caller reads the
 * projects of its own issue: the project that runs it, plus the home and member projects of a
 * spanning issue. A caller with no issue reads no project in full. Every other credential (the
 * operator, conversations, the Flywheel, linked machines) is unrestricted, so the scope is `null`
 * and the payload is unchanged. An item whose home cannot be resolved is summarized for a
 * restricted caller (fail closed).
 */
import type { OrderBook, OrderBookItem } from '@overdeck/contracts';

import { getAgentState } from '../../lib/agents/agent-state-read.js';
import type { BlockerLanding } from '../../lib/orders/blocker-landing.js';
import { evaluateOrderDispatchEligibility, releasePrereqKey, type OrderReleaseState } from '../../lib/orders/eligibility.js';
import { orderWorkProjectOf } from '../../lib/orders/issue-sources.js';
import type { OrderBookFinding, OrderBookProgress } from '../../lib/orders/types.js';
import { orderHomeRefs, orderPinnedHomes } from '../../lib/orders/validate.js';
import { getConversationByName } from '../../lib/overdeck/conversations.js';
import { resolveProjectFromIssueSync } from '../../lib/projects.js';
import { hasRegisteredMembers, IncompleteMembershipError, readIssueMembersSync } from '../../lib/workspace-manager/issue-members.js';
import { isolatedCallerOf } from './isolated-agent-fence.js';
import type { DashboardCredential } from './routes/dashboard-auth.js';

/** The project keys a restricted caller may read in full. `null` (no scope) means everything. */
export interface OrderReadScope {
  readable: ReadonlySet<string>;
}

/** The bounded form of an item the caller may not read. */
export interface OrderItemSummary {
  issue: string;
  status: 'landed' | 'parked' | 'open';
  waitingReason: string | null;
}

export interface OrderReadScopeDeps {
  isolatedCaller(credential: DashboardCredential | null): { agentId: string; agentKind: 'agent' | 'conversation' } | null;
  issueOfAgent(agentId: string): string | null;
  issueOfConversation(name: string): string | null;
  /** The registered project that runs `issueId`, as `pan start` resolves it. */
  workProjectOf(issueId: string): string | null;
}

const defaultDeps: OrderReadScopeDeps = {
  isolatedCaller: (credential) => isolatedCallerOf(credential),
  issueOfAgent: (agentId) => getAgentState(agentId)?.issueId || null,
  issueOfConversation: (name) => getConversationByName(name)?.issueId ?? null,
  workProjectOf: (issueId) => resolveProjectFromIssueSync(issueId)?.projectKey ?? null,
};

/** The projects of `issueId`: the one that runs it, plus the home and members of a spanning issue. */
function projectsOfIssue(issueId: string, deps: OrderReadScopeDeps): Set<string> {
  const projects = new Set<string>();
  const work = deps.workProjectOf(issueId);
  if (work) projects.add(work);
  try {
    if (hasRegisteredMembers(issueId)) {
      const record = readIssueMembersSync(issueId);
      if (record) {
        projects.add(record.home);
        for (const member of record.members) projects.add(member.key);
      }
    }
  } catch (error) {
    // A corrupt membership record adds nothing: the caller keeps only its work project.
    if (!(error instanceof IncompleteMembershipError)) throw error;
  }
  return projects;
}

/** The read scope of a request's credential; `null` when the caller is unrestricted. */
export function orderReadScopeFor(
  credential: DashboardCredential | null,
  deps: OrderReadScopeDeps = defaultDeps,
): OrderReadScope | null {
  const caller = deps.isolatedCaller(credential);
  if (caller === null) return null;
  const issueId = caller.agentKind === 'agent' ? deps.issueOfAgent(caller.agentId) : deps.issueOfConversation(caller.agentId);
  return { readable: issueId ? projectsOfIssue(issueId.toUpperCase(), deps) : new Set() };
}

/** Upper-case issue IDs of `items` whose home the scope cannot read. Empty when unrestricted. */
export function hiddenOrderIssues(
  items: readonly Pick<OrderBookItem, 'issue'>[],
  scope: OrderReadScope | null | undefined,
  deps: Pick<OrderReadScopeDeps, 'workProjectOf'> = defaultDeps,
): Set<string> {
  const hidden = new Set<string>();
  if (!scope) return hidden;
  const issues = items.map((item) => item.issue.toUpperCase());
  const pinned = orderPinnedHomes(issues);
  const homeRefs = orderHomeRefs(pinned);
  const sources = { workProjectOf: (id: string) => {
    const key = deps.workProjectOf(id);
    return key ? { key, name: key } : null;
  } };
  for (const issue of issues) {
    // A pinned home that does not resolve is unknown: never fall back to the work project for it.
    const home = pinned.has(issue) && !homeRefs.has(issue) ? null : orderWorkProjectOf(issue, sources, homeRefs)?.key ?? null;
    if (home === null || !scope.readable.has(home)) hidden.add(issue);
  }
  return hidden;
}

interface ScopableBook {
  items: readonly OrderBookItem[];
  status: OrderBook['status'];
  progress: OrderBookProgress;
  validation: { blocks: OrderBookFinding[]; warns: OrderBookFinding[] };
  itemReadiness: Record<string, unknown>;
  prerequisiteTerminal: Record<string, boolean>;
  /** PAN-6944: cached release evidence by `releasePrereqKey`, present only when an item waits on a release. */
  releaseStates?: Record<string, OrderReleaseState>;
  /** PAN-8314: the landing of each prerequisite that has one, by upper-case id. */
  prerequisiteLandings?: Record<string, BlockerLanding>;
}

/** A release state without the reader's own words, which can carry git stderr or a checkout path. */
function boundedReleaseState(state: OrderReleaseState): OrderReleaseState {
  if (state.state === 'error') return { state: 'error', reason: 'the read failed' };
  if (state.state === 'refused') return { state: 'refused', reason: 'the evidence is not trusted' };
  return state.state === 'waiting' ? { state: 'waiting' } : state;
}

/** The landings that `prereqs` name, without the reason of a prerequisite the scope cannot read. */
function boundedLandings(
  landings: Record<string, BlockerLanding>,
  prereqs: ReadonlySet<string>,
  scope: OrderReadScope,
  deps?: Pick<OrderReadScopeDeps, 'workProjectOf'>,
): Record<string, BlockerLanding> {
  const hidden = hiddenOrderIssues([...prereqs].map((issue) => ({ issue })), scope, deps);
  return Object.fromEntries(Object.entries(landings)
    .filter(([issue]) => prereqs.has(issue))
    .map(([issue, landing]) => [issue, landing.state === 'more-to-land' && hidden.has(issue) ? { ...landing, why: 'more of it has to land' } : landing]));
}

/** Why an open hidden item is not starting, from the same rule dispatch uses; null when nothing holds it. */
function waitingReasonOf(book: ScopableBook & OrderBook, item: OrderBookItem): string | null {
  if (book.status === 'draft') return 'The order book is not queued yet';
  if (book.status === 'complete') return 'The order book is archived';
  const eligibility = evaluateOrderDispatchEligibility({
    book,
    progress: book.progress,
    issueId: item.issue,
    inFlightIssues: new Set(),
    prerequisiteTerminal: new Map(Object.entries(book.prerequisiteTerminal)),
    releaseStates: new Map(Object.entries(book.releaseStates ?? {}).map(([key, state]) => [key, boundedReleaseState(state)])),
  });
  return eligibility.eligible ? null : eligibility.message ?? null;
}

function summaryOf(book: ScopableBook & OrderBook, item: OrderBookItem): OrderItemSummary {
  const progress = book.progress.items.find((row) => row.issue.toUpperCase() === item.issue.toUpperCase());
  const status = progress?.closed ? 'landed' : progress?.parked ? 'parked' : 'open';
  return { issue: item.issue, status, waitingReason: status === 'open' ? waitingReasonOf(book, item) : null };
}

function mentionsHidden(finding: OrderBookFinding, hidden: ReadonlySet<string>): boolean {
  if (hidden.has(finding.issue.toUpperCase())) return true;
  if (finding.issues?.some((issue) => hidden.has(issue.toUpperCase()))) return true;
  const upper = finding.message.toUpperCase();
  return [...hidden].some((issue) => new RegExp(`(^|[^A-Z0-9-])${issue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Z0-9])`).test(upper));
}

/**
 * The enriched `book` as `scope` may read it: each hidden item becomes its summary and its
 * per-issue fields are dropped. Returns `book` itself when nothing is hidden.
 */
export function scopeOrderBookRead<T extends ScopableBook & OrderBook>(
  book: T,
  scope: OrderReadScope | null | undefined,
  deps?: Pick<OrderReadScopeDeps, 'workProjectOf'>,
): T | (Omit<T, 'items'> & { items: Array<OrderBookItem | OrderItemSummary> }) {
  if (!scope) return book;
  const hidden = hiddenOrderIssues(book.items, scope, deps);
  const isHidden = (issue: string) => hidden.has(issue.toUpperCase());
  const visibleItems = book.items.filter((item) => !isHidden(item.issue));
  // A visible item's prerequisite that is hidden still shows as terminal or not, nothing more.
  const visiblePrereqs = new Set(visibleItems.flatMap((item) => item.prereqs.map((prereq) => prereq.toUpperCase())));
  // A visible item can wait for an issue outside the book that the caller cannot read.
  const prerequisiteLandings = book.prerequisiteLandings ? { prerequisiteLandings: boundedLandings(book.prerequisiteLandings, visiblePrereqs, scope, deps) } : {};
  if (hidden.size === 0) return book.prerequisiteLandings ? { ...book, ...prerequisiteLandings } : book;
  // Release evidence only for triples a visible item waits on: a hidden item's producer, tag and read error stay hidden.
  const visibleReleases = new Set(visibleItems.flatMap((item) => (item.releasePrereqs ?? []).map(releasePrereqKey)));
  return {
    ...book,
    items: book.items.map((item) => (isHidden(item.issue) ? summaryOf(book, item) : item)),
    progress: { ...book.progress, items: book.progress.items.filter((row) => !isHidden(row.issue)) },
    validation: {
      ...book.validation,
      blocks: book.validation.blocks.filter((finding) => !mentionsHidden(finding, hidden)),
      warns: book.validation.warns.filter((finding) => !mentionsHidden(finding, hidden)),
    },
    itemReadiness: Object.fromEntries(Object.entries(book.itemReadiness).filter(([issue]) => !isHidden(issue))),
    prerequisiteTerminal: Object.fromEntries(Object.entries(book.prerequisiteTerminal).filter(([issue]) => visiblePrereqs.has(issue.toUpperCase()))),
    ...(book.releaseStates
      ? { releaseStates: Object.fromEntries(Object.entries(book.releaseStates).filter(([key]) => visibleReleases.has(key))) }
      : {}),
    ...prerequisiteLandings,
  };
}

/** `book` with only the items `scope` may read, for the Flywheel brief preview. */
export function bookWithReadableItems(book: OrderBook, scope: OrderReadScope | null | undefined, deps?: Pick<OrderReadScopeDeps, 'workProjectOf'>): OrderBook {
  const hidden = hiddenOrderIssues(book.items, scope, deps);
  return hidden.size === 0 ? book : { ...book, items: book.items.filter((item) => !hidden.has(item.issue.toUpperCase())) };
}
