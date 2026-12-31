import { Effect } from 'effect';
import { isListedAsParked } from '../backlog/parked-list.js';
import {
  EPIC_LABEL,
  OBJECTION_LABEL,
  READY_LABEL,
  RELEASED_LABEL,
  VETOED_LABEL,
  hasParkedLabel,
  type WaitReason,
} from '../backlog/pickup.js';
import { autonomousPickupHold, pickupConstraintForIssue } from '../backlog/pickup-input.js';
import { blockerClauses } from '../orders/blocker-landing.js';
import { evaluateOrderDispatchEligibility, releasePrereqKey } from '../orders/eligibility.js';
import { orderWorkProjectOf, type OrderProjectRef } from '../orders/issue-sources.js';
import { bookStartRefusal } from '../orders/release-prereqs.js';
import { liveOrderIssueLookup } from '../orders/resolver.js';
import type { OrderIssueLookup } from '../orders/types.js';
import { orderHomeRefs, orderPinnedHomes } from '../orders/validate.js';
import { isFlywheelAutoPickupBacklog } from '../overdeck/control-settings.js';
import { getProjectPanPaths } from '../pan-dir/paths.js';
import { findSpecByIssue } from '../pan-dir/specs.js';
import { readAutoSpawnOnFinalizeFlagAsync } from '../planning/spawn-planning-session.js';
import { issueHomeStatus } from '../issue-home.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../projects.js';
import { activeOrderBookIndex, activeOrderBookIssues, type ActiveBookEntry, type ActiveOrderBookIndex } from './flywheel.js';

/**
 * PAN-6944: the current book of another project that holds the issue. The
 * book's prerequisites, posture and lane decide pickup, and the issue occupies
 * that book's lane — never a lane of the project it starts in.
 */
export interface ForeignBookHold {
  owner: string;
  bookId: string;
  lane: 'A' | 'B';
  /** Why the owning book holds the issue back, or null when it may start. */
  waiting: string | null;
}

export interface AutonomousWorkDispatchInput {
  labels: readonly string[] | null;
  /** PAN-7962: the project's `.pan/parked.md` parks the issue. */
  parkedListed?: boolean;
  planned: boolean;
  autoPickupBacklog: boolean;
  activeBookMember: boolean;
  autoSpawnOnFinalizeConsent: boolean;
  /** PAN-6944: the project the issue starts in, set when its home or owning book is not the ordinary one. */
  startProject?: string;
  /** PAN-6944: why the pinned home of a spanning issue could not be resolved. */
  homeError?: string;
  /** PAN-7807: the refusal text for a ticket whose prefix several projects share and that has no home project. */
  homeMissing?: string;
  /** PAN-6944: `owner/bookId` of every current book holding the issue, when more than one does. */
  duplicateBooks?: readonly string[];
  foreignBook?: ForeignBookHold;
  /** PAN-6944: why the start door (`bookStartRefusal`) refuses the issue: its book's prerequisites, release waits or pause. */
  bookRefusal?: string;
  /** PAN-6965: why an issue released only by its order book must not start now: its lane, a veto, work under way or the agent cap. */
  activeBookHold?: string;
  /** PAN-6395 D-16: the hard dependency or busy conflict zone that holds the issue back. Absent when none. */
  constraint?: WaitReason;
}

type PlannedState = { status: string; itemCount: number } | null;
type StartProject = { project: ReturnType<typeof resolveProjectFromIssueSync>; homeError?: string; homeMissing?: string };

export interface AutonomousWorkDispatchDeps {
  getIssues?: () => Array<Record<string, unknown>>;
  isAutoPickupBacklog?: () => boolean | Promise<boolean>;
  resolveProject?: typeof resolveProjectFromIssueSync;
  activeBookIssues?: typeof activeOrderBookIssues;
  readAutoSpawnConsent?: (issueId: string) => boolean | Promise<boolean>;
  findPlannedState?: (projectRoot: string, issueId: string) => Promise<PlannedState>;
  knownPlanned?: boolean;
  now?: () => number;
  /** PAN-6944: the current book of every permitted book owner, by qualified issue. */
  activeBookIndex?: () => Promise<ActiveOrderBookIndex>;
  /** PAN-6944: the pinned home of a spanning issue (null for an ordinary one), as the PRD lookup resolves it. */
  pinnedHome?: (issueId: string) => { home: OrderProjectRef | null; error?: string };
  getProject?: typeof getProjectSync;
  /** PAN-7807: whether the ticket has a home project, as the start doors judge it. */
  homeStatus?: typeof issueHomeStatus;
  /** PAN-6944: upper-case IDs of issues that occupy a pipeline slot. */
  inFlightIssues?: () => ReadonlySet<string> | Promise<ReadonlySet<string>>;
  /** PAN-6944: the start door for a book-held issue; defaults to `bookStartRefusal` over the same book snapshot. */
  bookStartRefusal?: (issueId: string) => Promise<string | null>;
  /** PAN-6395 D-16: the pickup constraint read from the plan home's sequence; defaults to `pickupConstraintForIssue`. */
  pickupConstraint?: (issueId: string, projectRoot: string) => Promise<WaitReason | null>;
  /** PAN-6965: the pickup limits outside the book; defaults to `autonomousPickupHold`. */
  pickupHold?: (issueId: string, projectRoot: string) => Promise<string | null>;
  /** PAN-6965: whether a conversation is already working on the issue (a supervised handoff has no work agent). */
  hasActiveConversation?: (issueId: string) => Promise<boolean>;
}

export type AutonomousWorkReleaseSource =
  | 'released-label'
  | 'auto-pickup'
  | 'active-order-book'
  | 'planning-consent';

export type AutonomousWorkDispatchDecision =
  | {
      allow: true;
      releaseSource: AutonomousWorkReleaseSource;
      /** PAN-6944: the project to start in, when it is not the ordinary prefix project's book. */
      startProject?: string;
      /** PAN-6944: the one book lane the issue occupies, when that book belongs to another project. */
      chargedBook?: { owner: string; bookId: string; lane: 'A' | 'B' };
    }
  | {
      allow: false;
      code:
        | 'not-ready'
        | 'not-planned'
        | 'not-released'
        | 'parked'
        | 'vetoed'
        | 'objection'
        | 'epic'
        | 'labels-unavailable'
        | 'home-unresolved'
        | 'duplicate-book-ownership'
        | 'book-waiting'
        | 'blocked-by-dependency'
        | 'zone-busy';
      reason: string;
    };

const RELEASE_CONTEXT_CACHE_MS = 5_000;
let autoPickupCache: { expiresAt: number; value: boolean } | null = null;
const activeBookCache = new Map<string, { expiresAt: number; value: ReadonlySet<string> }>();
let bookIndexCache: { expiresAt: number; value: ActiveOrderBookIndex } | null = null;

/** Test seam: no production caller; tests use it to set up or observe module state (PAN-3958 CH-8). */
export function clearAutonomousWorkDispatchCaches(): void {
  autoPickupCache = null;
  activeBookCache.clear();
  bookIndexCache = null;
}

/**
 * Derived states that occupy a pipeline slot. Mirrors `IN_FLIGHT_STATES` in
 * `src/dashboard/frontend/src/lib/pipeline-state.ts`, which order-book status
 * uses for the same lane count.
 */
const IN_FLIGHT_STATES: ReadonlySet<string> = new Set(['working', 'in-review', 'changes-requested', 'ready']);

function sharedInFlightIssues(): ReadonlySet<string> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getSharedIssueService, isSharedIssueServiceStarted } = require('../../dashboard/server/services/issue-service-singleton.js') as typeof import('../../dashboard/server/services/issue-service-singleton.js');
  // PAN-6965: a store this process never started lists nothing, which would read as every lane free.
  if (!isSharedIssueServiceStarted()) throw new Error('the shared issue service is not started in this process');
  return new Set(getSharedIssueService().listDerivedStates()
    .filter((entry) => IN_FLIGHT_STATES.has(entry.state))
    .map((entry) => entry.issueId.toUpperCase()));
}

/** The pinned home the PRD lookup uses (`orderPinnedHomes` → `orderHomeRefs`); null for an ordinary issue. */
function defaultPinnedHome(issueId: string): { home: OrderProjectRef | null; error?: string } {
  const pinned = orderPinnedHomes([issueId]);
  const entry = pinned.get(issueId);
  if (!entry) return { home: null };
  const home = orderHomeRefs(pinned).get(issueId);
  if (home) return { home };
  return { home: null, error: entry.home === null ? entry.error : `home project ${entry.home} is not registered or its plan directory cannot be read` };
}

/**
 * PAN-6944: the project dispatch starts the issue in — the same project the
 * order-book PRD lookup reads (`orderWorkProjectOf`): the pinned home of a
 * spanning issue, otherwise the home that the resolver answers (PAN-7807).
 */
function resolveStartProject(issueId: string, deps: AutonomousWorkDispatchDeps): StartProject {
  const resolve = deps.resolveProject ?? resolveProjectFromIssueSync;
  let pinned: { home: OrderProjectRef | null; error?: string };
  try {
    pinned = (deps.pinnedHome ?? defaultPinnedHome)(issueId);
  } catch (error) {
    // A membership record that cannot be read fails closed (PAN-6944).
    return { project: null, homeError: error instanceof Error ? error.message : String(error) };
  }
  if (pinned.error) return { project: null, homeError: pinned.error };
  const status = (deps.homeStatus ?? issueHomeStatus)(issueId);
  if (status.kind === 'missing') return { project: null, homeMissing: status.message };
  const homeRefs = pinned.home ? new Map([[issueId, pinned.home]]) : undefined;
  const ref = orderWorkProjectOf(issueId, {
    workProjectOf: (id) => {
      const resolved = resolve(id);
      return resolved ? { key: resolved.projectKey, name: resolved.projectName } : null;
    },
  }, homeRefs);
  if (!ref) return { project: null };
  if (!pinned.home) return { project: resolve(issueId) };
  const config = (deps.getProject ?? getProjectSync)(ref.key);
  if (!config) return { project: null, homeError: `home project ${ref.key} is not registered` };
  return { project: { projectKey: ref.key, projectName: ref.name, projectPath: config.path } };
}

function ownPanDir(projectRoot: string): string | null {
  try {
    return getProjectPanPaths(projectRoot).panDir;
  } catch {
    return null;
  }
}

async function cachedBookIndex(deps: AutonomousWorkDispatchDeps, now: number): Promise<ActiveOrderBookIndex> {
  if (deps.activeBookIndex) return deps.activeBookIndex();
  if (bookIndexCache && bookIndexCache.expiresAt > now) return bookIndexCache.value;
  const value = await activeOrderBookIndex();
  bookIndexCache = { value, expiresAt: now + RELEASE_CONTEXT_CACHE_MS };
  return value;
}

/** Issue states from the book snapshot's progress, then the shared store for issues outside the book. */
function snapshotIssueLookup(entry: ActiveBookEntry): OrderIssueLookup {
  const inBook = new Map(entry.progress.items.map((item) => [
    item.issue.toUpperCase(),
    { issue: item.issue.toUpperCase(), open: !item.closed, parked: item.parked },
  ]));
  return (issueIds) => {
    const outside = issueIds.filter((id) => !inBook.has(id.toUpperCase()));
    const live = outside.length > 0 ? liveOrderIssueLookup(outside) : new Map();
    return new Map(issueIds.flatMap((id) => {
      const state = inBook.get(id.toUpperCase()) ?? live.get(id.toUpperCase());
      return state ? [[id.toUpperCase(), state] as const] : [];
    }));
  };
}

/** The waiting reason the owning book gives, from its own prerequisites, posture and lane. */
async function owningBookWaiting(
  issueId: string,
  entry: ActiveBookEntry,
  deps: AutonomousWorkDispatchDeps,
): Promise<string | null> {
  let inFlight: ReadonlySet<string>;
  try {
    inFlight = await (deps.inFlightIssues ?? sharedInFlightIssues)();
  } catch {
    return `the lane occupancy of book ${entry.book.id} cannot be read`;
  }
  // PAN-7353: the snapshot's rows may still call a merged, open prerequisite unmet, and they win over `prerequisiteTerminal`.
  const prereqs = new Set(entry.item.prereqs.map((prereq) => prereq.toUpperCase()));
  const progress = {
    ...entry.progress,
    items: entry.progress.items.map((row) => (prereqs.has(row.issue.toUpperCase()) ? { ...row, terminal: true } : row)),
  };
  const eligibility = evaluateOrderDispatchEligibility({
    book: entry.book,
    progress,
    issueId,
    inFlightIssues: inFlight,
    // The start door verified every prerequisite, in the book and outside it, and the release waits; only lanes and the rest remain here.
    prerequisiteTerminal: new Map(entry.item.prereqs.map((prereq) => [prereq, true])),
    releaseStates: new Map((entry.item.releasePrereqs ?? []).map((prereq) => [releasePrereqKey(prereq), { state: 'satisfied' as const }])),
  });
  return eligibility.eligible ? null : (eligibility.message ?? `book ${entry.book.id} holds ${issueId}`);
}

async function defaultHasActiveConversation(issueId: string): Promise<boolean> {
  const { listIssueConversations } = await import('../overdeck/conversations.js');
  return listIssueConversations(issueId).some((conversation) => conversation.status === 'active');
}

/**
 * PAN-6965: the limits on an issue that only its order book releases. Nobody
 * asked for this one start, so every read here fails closed. The start door
 * (`bookStartRefusal`) already judged the book's prerequisites and pause.
 */
async function activeBookHold(
  issueId: string,
  projectPath: string,
  holder: ActiveBookEntry | undefined,
  foreignBook: ForeignBookHold | undefined,
  deps: AutonomousWorkDispatchDeps,
): Promise<string | null> {
  if (!holder) return 'the order book that holds it cannot be read';
  try {
    const waiting = foreignBook ? foreignBook.waiting : await owningBookWaiting(issueId, holder, deps);
    if (waiting) return waiting;
    if (await (deps.hasActiveConversation ?? defaultHasActiveConversation)(issueId)) {
      return `an active conversation is already working on ${issueId}`;
    }
    return await (deps.pickupHold ?? autonomousPickupHold)(issueId, projectPath);
  } catch (error) {
    return `its pickup limits cannot be read: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function getSharedIssues(): Array<Record<string, unknown>> {
  // Keep this lazy require aligned with autonomous-plan-dispatch: a static
  // import creates a lib → dashboard layering edge.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getSharedIssueService } = require('../../dashboard/server/services/issue-service-singleton.js') as typeof import('../../dashboard/server/services/issue-service-singleton.js');
  return getSharedIssueService().getIssues() as Array<Record<string, unknown>>;
}

async function defaultFindPlannedState(projectRoot: string, issueId: string): Promise<PlannedState> {
  const entry = await Effect.runPromise(
    findSpecByIssue(projectRoot, issueId).pipe(Effect.catch(() => Effect.succeed(null))),
  );
  if (!entry) return null;
  return {
    status: entry.status,
    itemCount: Array.isArray(entry.document.plan?.items) ? entry.document.plan.items.length : 0,
  };
}

function isPlannedState(state: PlannedState): boolean {
  return state !== null
    && (state.status === 'proposed' || state.status === 'active')
    && state.itemCount > 0;
}

async function cachedAutoPickup(deps: AutonomousWorkDispatchDeps, now: number): Promise<boolean> {
  if (deps.isAutoPickupBacklog) return deps.isAutoPickupBacklog();
  if (autoPickupCache && autoPickupCache.expiresAt > now) return autoPickupCache.value;
  const value = isFlywheelAutoPickupBacklog();
  autoPickupCache = { value, expiresAt: now + RELEASE_CONTEXT_CACHE_MS };
  return value;
}

async function cachedActiveBookIssues(
  projectRoot: string,
  deps: AutonomousWorkDispatchDeps,
  now: number,
): Promise<ReadonlySet<string>> {
  if (deps.activeBookIssues) return deps.activeBookIssues(projectRoot);
  const cached = activeBookCache.get(projectRoot);
  if (cached && cached.expiresAt > now) return cached.value;
  const value = await activeOrderBookIssues(projectRoot);
  activeBookCache.set(projectRoot, { value, expiresAt: now + RELEASE_CONTEXT_CACHE_MS });
  return value;
}

/**
 * PAN-6395 D-16: the issue's dependency or zone wait, gathered only on a path
 * that can allow. A failure, or no start project, gives none.
 */
async function gatherConstraint(
  issueId: string,
  projectPath: string | undefined,
  deps: AutonomousWorkDispatchDeps,
): Promise<Pick<AutonomousWorkDispatchInput, 'constraint'>> {
  if (!projectPath) return {};
  try {
    // The project root: pickup-input reads the sequence from its plan home and the workspaces from the root.
    const constraint = await (deps.pickupConstraint ?? pickupConstraintForIssue)(issueId, projectPath);
    return constraint ? { constraint } : {};
  } catch {
    return {};
  }
}

function emptyInput(labels: readonly string[] | null, planned = false): AutonomousWorkDispatchInput {
  return {
    labels,
    planned,
    autoPickupBacklog: false,
    activeBookMember: false,
    autoSpawnOnFinalizeConsent: false,
  };
}

export async function gatherAutonomousWorkDispatchInput(
  issueId: string,
  deps: AutonomousWorkDispatchDeps = {},
): Promise<AutonomousWorkDispatchInput> {
  const normalizedIssueId = issueId.trim().toUpperCase();
  let labels: readonly string[] | null = null;

  try {
    const issue = (deps.getIssues ?? getSharedIssues)()
      .find((candidate) => (
        typeof candidate['identifier'] === 'string'
        && candidate['identifier'].toUpperCase() === normalizedIssueId
      ));
    if (issue) {
      const rawLabels = Array.isArray(issue['labels']) ? issue['labels'] as unknown[] : [];
      labels = rawLabels
        .map((label) => (
          typeof label === 'string' ? label : ((label as { name?: string })?.name ?? '')
        ))
        .filter((label): label is string => Boolean(label));
    }
  } catch {
    // Autonomous dispatch fails closed when tracker labels cannot be read.
  }

  if (isListedAsParked(normalizedIssueId)) return { ...emptyInput(labels), parkedListed: true };
  const labelDecision = decideAutonomousWorkDispatch({ ...emptyInput(labels, true) });
  if (!labelDecision.allow && labelDecision.code !== 'not-released') return emptyInput(labels);

  let start: StartProject | null = null;
  const startProject = (): StartProject => {
    if (start) return start;
    try {
      start = resolveStartProject(normalizedIssueId, deps);
    } catch {
      start = { project: null };
    }
    return start;
  };
  let planned = deps.knownPlanned === true;
  if (!planned) {
    try {
      const { project } = startProject();
      planned = Boolean(project && isPlannedState(
        await (deps.findPlannedState ?? defaultFindPlannedState)(project.projectPath, normalizedIssueId),
      ));
    } catch {
      planned = false;
    }
  }
  const { project, homeError, homeMissing } = startProject();
  if (homeError) return { ...emptyInput(labels), homeError };
  if (homeMissing) return { ...emptyInput(labels), homeMissing };
  if (!planned) return emptyInput(labels);

  const now = (deps.now ?? Date.now)();
  // PAN-6944: which current books hold the issue, across every book owner. An
  // unreadable index adds nothing: the issue keeps its own project's book.
  const index = await cachedBookIndex(deps, now).catch(() => null);
  const holders = index?.byIssue.get(normalizedIssueId) ?? [];
  if (holders.length > 1) {
    return {
      ...emptyInput(labels, true),
      duplicateBooks: holders.map((entry) => `${entry.owner}/${entry.book.id}`),
    };
  }

  // PAN-6944: the start door runs on this book snapshot before the released-label shortcut, so a label
  // never passes a book wait. The launch (`spawnRun`'s admission) runs it again on a fresh read.
  if (index && holders.length === 1) {
    const door = deps.bookStartRefusal ?? ((id: string) => bookStartRefusal(id, { role: 'work' }, {
      index: async () => index,
      issueLookup: snapshotIssueLookup(holders[0]!),
    }));
    const bookRefusal = await door(normalizedIssueId)
      .catch((error: unknown) => `its order-book eligibility cannot be read: ${error instanceof Error ? error.message : String(error)}`);
    if (bookRefusal) return { ...emptyInput(labels, true), bookRefusal };
  }

  const holder = holders[0];
  let foreign: Pick<AutonomousWorkDispatchInput, 'startProject' | 'foreignBook'> = {};
  // A book read from the start project's own `.pan/` keeps the ordinary path below.
  if (holder && project && holder.panDir !== ownPanDir(project.projectPath)) {
    foreign = {
      startProject: project.projectKey,
      foreignBook: {
        owner: holder.owner,
        bookId: holder.book.id,
        lane: holder.item.lane,
        waiting: await owningBookWaiting(normalizedIssueId, holder, deps),
      },
    };
  }

  const normalizedLabels = new Set(labels?.map((label) => label.toLowerCase()));
  if (normalizedLabels.has(RELEASED_LABEL)) {
    return { ...emptyInput(labels, true), ...foreign, ...await gatherConstraint(normalizedIssueId, project?.projectPath, deps) };
  }

  const [autoPickupBacklog, activeIssues, autoSpawnOnFinalizeConsent, constraint] = await Promise.all([
    cachedAutoPickup(deps, now).catch(() => false),
    project ? cachedActiveBookIssues(project.projectPath, deps, now).catch(() => new Set<string>()) : new Set<string>(),
    Promise.resolve((deps.readAutoSpawnConsent ?? readAutoSpawnOnFinalizeFlagAsync)(normalizedIssueId)).catch(() => false),
    gatherConstraint(normalizedIssueId, project?.projectPath, deps),
  ]);

  const activeBookMember = activeIssues.has(normalizedIssueId) || foreign.foreignBook !== undefined;
  const hold = activeBookMember && !autoPickupBacklog && project
    ? await activeBookHold(normalizedIssueId, project.projectPath, holder, foreign.foreignBook, deps)
    : null;

  return {
    labels,
    planned: true,
    autoPickupBacklog,
    activeBookMember,
    autoSpawnOnFinalizeConsent,
    ...(hold ? { activeBookHold: hold } : {}),
    ...foreign,
    ...constraint,
  };
}

export function decideAutonomousWorkDispatch(
  input: AutonomousWorkDispatchInput,
): AutonomousWorkDispatchDecision {
  if (input.labels === null) {
    return {
      allow: false,
      code: 'labels-unavailable',
      reason:
        'Autonomous work dispatch was refused because tracker labels are unavailable, so ready, released, parked, vetoed, objection, and epic state cannot be verified. Restore label access or run pan start manually.',
    };
  }

  const labels = new Set(input.labels.map((label) => label.toLowerCase()));
  const hasLabel = (label: string): boolean => labels.has(label);

  if (hasParkedLabel(input.labels) || input.parkedListed) {
    return {
      allow: false,
      code: 'parked',
      reason:
        'Autonomous work dispatch was refused because the issue is parked. Remove the parked label and its line in .pan/parked.md before allowing autonomous work, or run pan start manually.',
    };
  }

  if (hasLabel(VETOED_LABEL)) {
    return {
      allow: false,
      code: 'vetoed',
      reason:
        'Autonomous work dispatch was refused because the issue is vetoed. Remove the veto before allowing autonomous work, or run pan start manually.',
    };
  }

  if (hasLabel(OBJECTION_LABEL)) {
    return {
      allow: false,
      code: 'objection',
      reason:
        'Autonomous work dispatch was refused because the issue has an open objection. Resolve the objection before allowing autonomous work, or run pan start manually.',
    };
  }

  if (hasLabel(EPIC_LABEL)) {
    return {
      allow: false,
      code: 'epic',
      reason:
        'Autonomous work dispatch was refused because the issue is an epic container. Start one of its child issues instead.',
    };
  }

  if (input.homeError) {
    return {
      allow: false,
      code: 'home-unresolved',
      reason: `Autonomous work dispatch was refused because the home project of this issue cannot be resolved: ${input.homeError}. Repair the issue's membership record or run pan start manually.`,
    };
  }

  if (input.homeMissing) {
    return { allow: false, code: 'home-unresolved', reason: `Autonomous work dispatch was refused: ${input.homeMissing}` };
  }

  if (!hasLabel(READY_LABEL)) {
    return {
      allow: false,
      code: 'not-ready',
      reason:
        'Autonomous work dispatch was refused because the issue is not ready. Add the ready label before allowing autonomous work, or run pan start manually.',
    };
  }

  if (!input.planned) {
    return {
      allow: false,
      code: 'not-planned',
      reason:
        'Autonomous work dispatch was refused because no active implementation plan with work items is available. Complete planning or run pan start manually.',
    };
  }

  if (input.duplicateBooks && input.duplicateBooks.length > 1) {
    return {
      allow: false,
      code: 'duplicate-book-ownership',
      reason: `Autonomous work dispatch was refused because more than one active order book holds the issue (${input.duplicateBooks.join(', ')}), so no single book can own its prerequisites and lane. Remove it from all but one book.`,
    };
  }

  if (input.bookRefusal) {
    return {
      allow: false,
      code: 'book-waiting',
      reason: `Autonomous work dispatch was refused because the order book holding the issue does not release it: ${input.bookRefusal}`,
    };
  }

  if (input.foreignBook?.waiting) {
    return {
      allow: false,
      code: 'book-waiting',
      reason: `Autonomous work dispatch was refused because order book ${input.foreignBook.bookId} of project ${input.foreignBook.owner} holds the issue: ${input.foreignBook.waiting}`,
    };
  }

  const releaseSource: AutonomousWorkReleaseSource | null = hasLabel(RELEASED_LABEL)
    ? 'released-label'
    : input.autoPickupBacklog
      ? 'auto-pickup'
      : input.activeBookMember
        ? 'active-order-book'
        : input.autoSpawnOnFinalizeConsent
          ? 'planning-consent'
          : null;
  if (!releaseSource) {
    return {
      allow: false,
      code: 'not-released',
      reason:
        'Autonomous work dispatch was refused because the issue is not released and no release override applies. Add the released label, enable auto-pickup, include the issue in the active order book, or launch planning with auto-start; alternatively, run pan start manually.',
    };
  }

  if (releaseSource === 'active-order-book' && input.activeBookHold) {
    return {
      allow: false,
      code: 'book-waiting',
      reason: `Autonomous work dispatch was refused because only its active order book releases the issue, and ${input.activeBookHold}. Run pan start manually to start it anyway.`,
    };
  }

  // PAN-6395 FR-18: a hard dependency that has not landed, or a conflict zone another
  // in-flight issue holds, keeps autonomous work from starting. A manual pan start overrides it.
  if (input.constraint?.kind === 'blocked-by') {
    return {
      allow: false,
      code: 'blocked-by-dependency',
      reason: `Autonomous work dispatch was refused because ${blockerClauses(input.constraint.blockers, input.constraint.landings ?? {})} (hard dependency). Wait for it to land, dismiss the dependency, or run pan start manually.`,
    };
  }
  if (input.constraint?.kind === 'zone-busy') {
    return {
      allow: false,
      code: 'zone-busy',
      reason: `Autonomous work dispatch was refused because ${input.constraint.holder} is working in the same area (${input.constraint.zoneTitle}). Wait for ${input.constraint.holder} to land, or run pan start manually.`,
    };
  }

  if (!input.foreignBook) return { allow: true, releaseSource };
  const { owner, bookId, lane } = input.foreignBook;
  return {
    allow: true,
    releaseSource,
    ...(input.startProject ? { startProject: input.startProject } : {}),
    chargedBook: { owner, bookId, lane },
  };
}
