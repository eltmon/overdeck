import type {
  OrderBook,
  OrderBookItem,
  OrderBookLane,
  OrderBookSettings,
  OrderBookStatus,
  ReleasePrereq,
} from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { addedIssueWarnings, type OrderIssueSources } from '../../../lib/orders/issue-sources.js';
import { previewBrief } from '../../../lib/orders/brief.js';
import { bookWorkView } from '../../../lib/orders/book-work.js';
import { openCandidates } from '../../../lib/orders/candidates.js';
import { backlogCandidates, computeBookProgress, getBookAsync, listBooks, liveOrderIssueLookup, lookUpOrderIssues, normalizeOrderIssueId, orderIssueLanding, orderIssueStoreStatus, readBookSpanningLandings, releasesDependents, type SpanningLandingDeps } from '../../../lib/orders/resolver.js';
import { deriveBookPhases, type OrderBookPhaseView } from '../../../lib/orders/phase.js';
import { peekBookReleaseStates, releaseEvidenceCache, type ReleaseEvidenceCache } from '../../../lib/orders/release-evidence-cache.js';
import type { OrderIssueLookup, OrderIssueState, SpanningLandings } from '../../../lib/orders/types.js';
import {
  assertNoReleaseCycle,
  assertOrderItemLists,
  createOrderPrdLookup,
  orderPinnedHomes,
  type OrderPinnedHomes,
  proposedBook,
  validateBookForStart,
} from '../../../lib/orders/validate.js';
import { createOrderIssueSources } from '../services/order-issue-sources.js';
import { orderBooksOverview, wantsAllProjects } from '../services/order-books-overview.js';
import { fallbackPhase, landingsWithin, withPrerequisiteLandings, type PrerequisiteLandings } from '../services/order-prerequisite-waits.js';
import { createFullyPolled, liveOrderIssueStates, type OrderIssueStates } from '../services/order-issue-states.js';
import {
  addItems,
  assertRestorable,
  createBook,
  moveItem,
  removeItem,
  renameBook,
  setItemRequirements,
  setSettings,
  setStatus,
  type NewOrderBookItem,
} from '../../../lib/orders/writer.js';
import { findProjectByPath, getProjectSync, listProjectsSync, resolveProjectPath, type ProjectConfig } from '../../../lib/projects.js';
import { projectNameForKey, projectNameMap } from '../../../lib/projects/display-name.js';
import { getProjectPanPaths } from '../../../lib/pan-dir/paths.js';
import { jsonResponse } from '../http-helpers.js';
import { bookWithReadableItems, hiddenOrderIssues, orderReadScopeFor, scopeOrderBookRead, type OrderReadScope } from '../order-read-scope.js';
import { type DashboardCredential, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { flywheelHeadroomWarnings } from './flywheel.js';

export interface RouteResult {
  status: number;
  body: unknown;
}

interface StartOrderBookResult {
  runId: string;
  /** PAN-5601: whether the book opened a new flywheel or went to the running one. */
  delivered?: 'started' | 'running-conversation';
}

export interface OrdersRouteDeps {
  stateRoot?: () => string;
  issueLookup?: OrderIssueLookup;
  hasPrd?: (issueId: string) => boolean;
  now?: () => Date;
  actor?: () => string;
  startOrderBook?: (book: OrderBook) => Promise<StartOrderBookResult>;
  backfillIssues?: (books: readonly OrderBook[]) => Promise<void>;
  /** PAN-6057: near-limit lines for the providers the Flywheel routes to. */
  headroomWarnings?: () => Promise<string[]>;
  /** PAN-6923: the tracker problem behind each of a book project's issues. */
  issueSources?: (project: { key: string; config: ProjectConfig } | null) => OrderIssueSources;
  /** PAN-6923: look up the issues just added to a book. Without it, an injected `issueLookup` means no live lookup. */
  lookUpIssues?: (issueIds: readonly string[]) => Promise<void>;
  /** PAN-6944: the read scope of a request's credential; defaults to `orderReadScopeFor`. */
  readScope?: (credential: DashboardCredential | null) => OrderReadScope | null;
  /** PAN-6944: merge-proof seams for tracker-closed spanning issues. */
  spanning?: SpanningLandingDeps;
  /** PAN-6944: cached release evidence. Without it, an injected `issueLookup` means no release reads. */
  releaseEvidence?: Pick<ReleaseEvidenceCache, 'peek'>;
  /** PAN-7627: the derived pipeline states. Without it, an injected `issueLookup` means none. */
  issueStates?: () => OrderIssueStates;
}

interface OrdersReadSnapshot {
  stateRoot: string;
  project?: string;
  projectConfig?: ProjectConfig;
  books: OrderBook[];
  issueState: ReadonlyMap<string, OrderIssueState>;
  issueLookup: OrderIssueLookup;
  hasPrd: (issueId: string) => boolean;
  storeStarted: boolean;
  issueStates: OrderIssueStates;
  issueSources?: OrderIssueSources;
  /** PAN-6944: the pinned home of every spanning issue in `books`. */
  pinnedHomes: OrderPinnedHomes;
  /** PAN-6944: the merge proof of every tracker-closed spanning issue in `books`. */
  landings?: SpanningLandings;
}

interface JsonBodyResult {
  ok: boolean;
  body: Record<string, unknown>;
}

interface OrdersStateRoot {
  stateRoot: string;
  project?: string;
  projectConfig?: ProjectConfig;
}

/** The registered key for a project config, matched by path. */
function projectKeyForConfig(config: ProjectConfig): string | undefined {
  return listProjectsSync().find((entry) => entry.config.path === config.path)?.key;
}

/**
 * Order books live under the project's plan directory (PAN-3917 FR-2), the
 * same `.pan/` the repo tracks. `stateRoot` here is that `panDir`.
 */
export function resolveOrdersStateRoot(deps: OrdersRouteDeps, projectKey?: string): OrdersStateRoot {
  if (deps.stateRoot) return { stateRoot: deps.stateRoot() };
  if (projectKey !== undefined) {
    const project = getProjectSync(projectKey);
    if (!project) throw new Error(`Unknown project: ${projectKey}`);
    return {
      stateRoot: getProjectPanPaths(project.path).panDir,
      project: projectKey,
      projectConfig: project,
    };
  }
  const project = findProjectByPath(process.cwd());
  if (!project) throw new Error(`No configured project contains ${process.cwd()}`);
  const key = projectKeyForConfig(project);
  return {
    stateRoot: getProjectPanPaths(project.path).panDir,
    ...(key !== undefined ? { project: key } : {}),
    projectConfig: project,
  };
}

/** PAN-6923: true when the real store question is skipped (an injected lookup) or the shared service has started. */
function storeStartedFor(deps: OrdersRouteDeps): boolean {
  return deps.issueLookup ? true : orderIssueStoreStatus().started;
}

/** The `{ key, config }` `createOrderIssueSources` wants, from anything that carries `project` and `projectConfig`. */
function bookRefFrom(resolved: { project?: string; projectConfig?: ProjectConfig }): { key: string; config: ProjectConfig } | null {
  return resolved.project !== undefined && resolved.projectConfig
    ? { key: resolved.project, config: resolved.projectConfig }
    : null;
}

/**
 * PAN-6923: a test that injects `issueLookup` without `issueSources` gets no
 * tracker question (as `backfillFor` gives such a test no live backfill),
 * because building one for real would reach the live projects.yaml.
 */
function issueSourcesFor(
  deps: OrdersRouteDeps,
  book: { key: string; config: ProjectConfig } | null,
): OrderIssueSources | undefined {
  if (deps.issueSources) return deps.issueSources(book);
  if (deps.issueLookup) return undefined;
  return createOrderIssueSources(book);
}

function issueStatesFor(deps: OrdersRouteDeps): OrderIssueStates {
  return deps.issueStates?.() ?? (deps.issueLookup ? new Map() : liveOrderIssueStates());
}

function errorResult(error: unknown): RouteResult {
  const message = error instanceof Error ? error.message : String(error);
  if (/not found/i.test(message)) return { status: 404, body: { error: message } };
  if (/already (exists|belongs|running|active)|multiple non-complete/i.test(message)) {
    return { status: 409, body: { error: message } };
  }
  if (/invalid|required|must be|cannot be empty|positive integer|server-controlled|may only transition|unknown project/i.test(message)) {
    return { status: 400, body: { error: message } };
  }
  return { status: 500, body: { error: message } };
}

export async function routeResult(action: () => Promise<unknown>): Promise<RouteResult> {
  try {
    return { status: 200, body: await action() };
  } catch (error) {
    return errorResult(error);
  }
}

export function resultResponse(result: RouteResult) {
  return jsonResponse(result.body, { status: result.status });
}

async function requireBook(stateRoot: string, bookId: string): Promise<OrderBook> {
  const book = await getBookAsync(stateRoot, bookId);
  if (!book) throw new Error(`Order book not found: ${bookId}`);
  return book;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} is required`);
  return value.trim();
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${field} must be a boolean`);
  return value;
}

function lane(value: unknown, fallback?: OrderBookLane): OrderBookLane {
  if (value === undefined && fallback) return fallback;
  if (value !== 'A' && value !== 'B') throw new Error('lane must be A or B');
  return value;
}

function positiveInteger(value: unknown, field: string, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback;
  if (!Number.isInteger(value) || Number(value) < 1) throw new Error(`${field} must be a positive integer`);
  return Number(value);
}

function stringArray(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || !entry.trim())) {
    throw new Error(`${field} must be an array of non-empty strings`);
  }
  return value.map((entry) => entry.trim().toUpperCase());
}

/** PAN-6944: an optional list of non-empty strings, case kept (member project keys). */
function optionalKeyArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || !entry.trim())) {
    throw new Error(`${field} must be an array of non-empty strings`);
  }
  return value.map((entry) => entry.trim());
}

/** PAN-6944: an optional list of `{ project, issue, tag }` release waits; `assertOrderItemLists` checks each. */
function optionalReleaseArray(value: unknown, field: string): ReleasePrereq[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`${field} must be an array of { project, issue, tag }`);
  return value.map((entry, index) => {
    const raw = record(entry, `${field}[${index}]`);
    return {
      project: requireString(raw['project'], `${field}[${index}].project`).trim(),
      issue: requireString(raw['issue'], `${field}[${index}].issue`).trim().toUpperCase(),
      tag: requireString(raw['tag'], `${field}[${index}].tag`).trim(),
    };
  });
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function settingsPatch(value: unknown): Partial<OrderBookSettings> {
  const raw = record(value, 'settings');
  if ('postureSetAt' in raw || 'postureSetBy' in raw) {
    throw new Error('postureSetAt and postureSetBy are server-controlled');
  }
  const result: Partial<OrderBookSettings> = {};
  if ('laneAConcurrency' in raw) {
    result.laneAConcurrency = positiveInteger(raw['laneAConcurrency'], 'laneAConcurrency');
  }
  if ('briefOverlay' in raw) result.briefOverlay = optionalString(raw['briefOverlay'], 'briefOverlay');
  if ('posture' in raw) {
    if (raw['posture'] !== 'open' && raw['posture'] !== 'drain') {
      throw new Error('posture must be open or drain');
    }
    result.posture = raw['posture'];
  }
  if ('postureReason' in raw) result.postureReason = optionalString(raw['postureReason'], 'postureReason');
  return result;
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'order-book';
}

export async function nextBookId(stateRoot: string, name: string, now: Date): Promise<string> {
  const base = `${now.toISOString().slice(0, 10)}-${slugify(name)}`;
  if (!await getBookAsync(stateRoot, base)) return base;
  let suffix = 2;
  while (await getBookAsync(stateRoot, `${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

function buildOrdersReadSnapshot(deps: OrdersRouteDeps, projectKey: string | undefined, sources: OrderIssueSources | undefined): OrdersReadSnapshot {
  const resolved = resolveOrdersStateRoot(deps, projectKey);
  const { stateRoot, project, projectConfig } = resolved;
  const books = listBooks(stateRoot);
  const issueIds = [...new Set(books.flatMap((book) => book.items.flatMap((item) =>
    [item.issue, ...item.prereqs, ...(item.releasePrereqs ?? []).map((prereq) => prereq.issue)])))];
  const issueState = (deps.issueLookup ?? liveOrderIssueLookup)(issueIds);
  const pinnedHomes = orderPinnedHomes(books.flatMap((book) => book.items.map((item) => item.issue)));
  const issueLookup: OrderIssueLookup = (requested) => new Map(requested.flatMap((issueId) => {
    const state = issueState.get(issueId.toUpperCase());
    return state ? [[issueId.toUpperCase(), state] as const] : [];
  }));
  return {
    stateRoot,
    project,
    projectConfig,
    books,
    issueState,
    issueLookup,
    hasPrd: deps.hasPrd ?? createOrderPrdLookup(stateRoot, sources, pinnedHomes),
    storeStarted: storeStartedFor(deps),
    issueStates: issueStatesFor(deps),
    issueSources: sources,
    pinnedHomes,
  };
}

/** Phase, queue position and finished for every book in the project, from the same rule dispatch uses. */
function bookPhases(books: readonly OrderBook[], issueLookup?: OrderIssueLookup, landings?: SpanningLandings): Map<string, OrderBookPhaseView> {
  return deriveBookPhases(books, (candidate) => computeBookProgress(candidate, issueLookup, landings));
}

function canLookUpWith(sources: OrderIssueSources | undefined): ((issueId: string) => boolean) | undefined {
  return sources ? (id: string) => sources.trackerOf(id).status === 'connected' : undefined;
}

/** PAN-7396: how long reading the books waits for a tracker. A later answer shows at the next read. */
const READ_LOOKUP_LIMIT_MS = 800;
/** PAN-7396: an orders read answers from local state in under a second, so what the lookup left is all the merge proofs get. */
const READ_LIMIT_MS = 900;

/**
 * PAN-6923 D-8: ask the tracker for the uncached issues of every book that is not archived
 * (drafts included) before phases are derived, so a book whose issues closed outside the closed
 * window still reads as finished, and a draft's issue outside the poll window resolves. A test
 * that injects `issueLookup` gets its own evidence and no live lookup.
 */
function backfillFor(
  deps: OrdersRouteDeps,
  sources: OrderIssueSources | undefined,
): (books: readonly OrderBook[]) => Promise<void> {
  if (deps.backfillIssues) return deps.backfillIssues;
  if (deps.issueLookup) return async () => {};
  const canLookUp = canLookUpWith(sources);
  return (books) => lookUpOrderIssues(
    books.flatMap((candidate) => (candidate.status === 'complete' ? [] : candidate.items.map((item) => item.issue))),
    { canLookUp, timeoutMs: READ_LOOKUP_LIMIT_MS },
  );
}

/**
 * PAN-6923: look up the issues just added to a book, for at most 3000 ms, so a real issue
 * outside the poll window does not get a false warning. `deps.lookUpIssues` overrides even an
 * injected `issueLookup`'s skip, for a test that wants to simulate the lookup resolving one.
 */
function lookUpAddedIssues(
  deps: OrdersRouteDeps,
  sources: OrderIssueSources | undefined,
  issueIds: readonly string[],
): Promise<void> {
  if (deps.lookUpIssues) return deps.lookUpIssues(issueIds);
  if (deps.issueLookup) return Promise.resolve();
  return lookUpOrderIssues(issueIds, { canLookUp: canLookUpWith(sources), lane: 'foreground' });
}

/** PAN-8314: the seams of the landings. A test that injects `issueLookup` asks no dashboard for the landing of a prerequisite. */
function spanningFor(deps: OrdersRouteDeps): SpanningLandingDeps {
  const source = deps.spanning?.blockerLandings ?? (deps.issueLookup ? async () => new Map() : undefined);
  return { ...deps.spanning, blockerLandings: landingsWithin(READ_LIMIT_MS - READ_LOOKUP_LIMIT_MS, source) };
}

function enrichBook(
  book: OrderBook,
  deps: OrdersRouteDeps,
  snapshot?: OrdersReadSnapshot,
  projectKey?: string,
  phases?: Map<string, OrderBookPhaseView>,
  sources?: OrderIssueSources,
  readLandings?: SpanningLandings,
) {
  const resolved = snapshot ?? resolveOrdersStateRoot(deps, projectKey);
  const stateRoot = resolved.stateRoot;
  // PAN-6923: reuse an already-built sources object (NFR-1) — only build one when neither a
  // snapshot nor an explicit `sources` was handed in.
  const issueSources = sources ?? snapshot?.issueSources ?? issueSourcesFor(deps, bookRefFrom(resolved));
  const pinnedHomes = snapshot?.pinnedHomes ?? orderPinnedHomes(book.items.map((item) => item.issue));
  const hasPrd = snapshot?.hasPrd ?? deps.hasPrd ?? createOrderPrdLookup(stateRoot, issueSources, pinnedHomes);
  const issueLookup = snapshot?.issueLookup ?? deps.issueLookup;
  const prerequisiteIds = [...new Set(book.items.flatMap((item) => item.prereqs.map((prereq) => prereq.toUpperCase())))];
  const prerequisiteState = snapshot?.issueState ?? issueLookup?.(prerequisiteIds) ?? new Map();
  const landings = snapshot?.landings ?? readLandings;
  const phaseMap = phases ?? bookPhases(snapshot?.books ?? listBooks(stateRoot), issueLookup, landings);
  const storeStarted = snapshot?.storeStarted ?? storeStartedFor(deps);
  // PAN-6944: cached release evidence only; a read never waits on git or the forge.
  const releaseCache = deps.releaseEvidence ?? (deps.issueLookup ? undefined : releaseEvidenceCache);
  const releaseStates = releaseCache ? peekBookReleaseStates(book, issueLookup ?? liveOrderIssueLookup, releaseCache) : {};
  const progress = computeBookProgress(book, issueLookup, landings);
  return {
    ...book,
    ...(resolved.project !== undefined ? { project: resolved.project } : {}),
    ...(phaseMap.get(book.id) ?? fallbackPhase(book)),
    progress,
    work: bookWorkView(progress.items, snapshot?.issueStates ?? issueStatesFor(deps)),
    validation: validateBookForStart(stateRoot, book, {
      issueLookup,
      hasPrd,
      books: snapshot?.books,
      storeStarted,
      issueSources,
      pinnedHomes,
    }),
    itemReadiness: Object.fromEntries(book.items.map((item) => [item.issue, { hasPrd: hasPrd(item.issue) }])),
    prerequisiteTerminal: Object.fromEntries(prerequisiteIds.map((issue) => {
      const state = prerequisiteState.get(issue);
      // PAN-6944: the book-progress landing rule, so an early-closed spanning prerequisite stays unmet.
      return [issue, state ? releasesDependents(orderIssueLanding(issue, state, landings)) : false];
    })),
    ...(Object.keys(releaseStates).length > 0 ? { releaseStates } : {}),
  };
}

/** PAN-6944: the merge proof a one-book read needs: this book and every book its phase depends on. */
async function singleBookLandings(book: OrderBook, deps: OrdersRouteDeps, projectKey?: string): Promise<SpanningLandings> {
  const { stateRoot } = resolveOrdersStateRoot(deps, projectKey);
  return readBookSpanningLandings([book, ...listBooks(stateRoot)], deps.issueLookup ?? liveOrderIssueLookup, { waitMs: READ_LIMIT_MS - READ_LOOKUP_LIMIT_MS, ...spanningFor(deps) });
}

/**
 * PAN-6230 FR-3: a book that names its project (`project`, the registration key)
 * also carries the project's display name, `projectName` (null when the key is
 * not registered here).
 */
async function enrichedBook(
  book: OrderBook,
  deps: OrdersRouteDeps,
  snapshot?: OrdersReadSnapshot,
  projectKey?: string,
  sources?: OrderIssueSources,
): Promise<ReturnType<typeof enrichBook> & PrerequisiteLandings & { projectName?: string | null }> {
  const landings = snapshot?.landings ?? await singleBookLandings(book, deps, projectKey);
  const enriched = await withPrerequisiteLandings(enrichBook(book, deps, snapshot, projectKey, undefined, sources, landings), spanningFor(deps).blockerLandings);
  return enriched.project === undefined ? enriched : { ...enriched, projectName: await projectNameForKey(enriched.project) };
}

function parseItems(book: OrderBook, value: unknown): NewOrderBookItem[] {
  const rawItems = Array.isArray(value) ? value : [value];
  if (rawItems.length === 0) throw new Error('items is required');
  const laneCounts = new Map<OrderBookLane, number>([
    ['A', book.items.filter((item) => item.lane === 'A').length],
    ['B', book.items.filter((item) => item.lane === 'B').length],
  ]);

  return rawItems.map((entry, index) => {
    const raw = record(entry, `items[${index}]`);
    const itemLane = lane(raw['lane'], 'A');
    const nextOrder = (laneCounts.get(itemLane) ?? 0) + 1;
    laneCounts.set(itemLane, nextOrder);
    const planAtPickup = optionalBoolean(raw['planAtPickup'], 'planAtPickup');
    const memberProjects = optionalKeyArray(raw['memberProjects'], 'memberProjects');
    const releasePrereqs = optionalReleaseArray(raw['releasePrereqs'], 'releasePrereqs');
    return {
      issue: requireString(raw['issue'], 'issue').toUpperCase(),
      lane: itemLane,
      order: positiveInteger(raw['order'], 'order', nextOrder),
      prereqs: stringArray(raw['prereqs'], 'prereqs'),
      reVerify: optionalBoolean(raw['reVerify'], 'reVerify') ?? false,
      ...(planAtPickup === undefined ? {} : { planAtPickup }),
      ...(memberProjects?.length ? { memberProjects } : {}),
      ...(releasePrereqs?.length ? { releasePrereqs } : {}),
    };
  });
}

async function defaultStartOrderBook(book: OrderBook, project: ProjectConfig): Promise<StartOrderBookResult> {
  const { startFlywheelRun } = await import('../../../cli/commands/flywheel.js');
  return startFlywheelRun({ cwd: resolveProjectPath(project), orders: book.id, projectPath: project.path });
}

/** PAN-6944: `scope` (from the caller's credential, never from `?project=`) bounds the items it cannot read; absent means all. */
export async function getOrdersPayload(deps: OrdersRouteDeps = {}, projectKey?: string, scope?: OrderReadScope | null): Promise<RouteResult> {
  return routeResult(async () => {
    const resolved = resolveOrdersStateRoot(deps, projectKey);
    const { stateRoot } = resolved;
    // PAN-6923 NFR-1: one sources object for both the backfill lookup and every book's validation.
    const sources = issueSourcesFor(deps, bookRefFrom(resolved));
    const startedAt = performance.now();
    await backfillFor(deps, sources)(listBooks(stateRoot));
    const waitMs = Math.max(READ_LIMIT_MS - READ_LOOKUP_LIMIT_MS, READ_LIMIT_MS - (performance.now() - startedAt));
    const built = buildOrdersReadSnapshot(deps, projectKey, sources);
    const snapshot = { ...built, landings: await readBookSpanningLandings(built.books, built.issueLookup, { waitMs, ...spanningFor(deps) }) };
    const phases = bookPhases(snapshot.books, snapshot.issueLookup, snapshot.landings);
    const { blockerLandings } = spanningFor(deps);
    const books = await Promise.all(snapshot.books.map(async (book) =>
      scopeOrderBookRead(await withPrerequisiteLandings(enrichBook(book, deps, snapshot, undefined, phases), blockerLandings), scope)));
    if (snapshot.project === undefined) return { books };
    // PAN-6230 FR-3: one registry read names the project for the snapshot and every book.
    const projectName = (await projectNameMap()).get(snapshot.project) ?? null;
    return {
      project: snapshot.project,
      projectName,
      books: books.map((book) => ({ ...book, projectName })),
    };
  });
}

export async function postOrderPayload(
  body: Record<string, unknown>,
  deps: OrdersRouteDeps = {},
  projectKey?: string,
): Promise<RouteResult> {
  return routeResult(async () => {
    const { stateRoot } = resolveOrdersStateRoot(deps, projectKey);
    const name = requireString(body['name'], 'name');
    const id = body['id'] === undefined
      ? await nextBookId(stateRoot, name, (deps.now ?? (() => new Date()))())
      : requireString(body['id'], 'id');
    const settings = body['settings'] === undefined ? undefined : settingsPatch(body['settings']);
    const book = await createBook(stateRoot, { id, name, settings });
    orderBooksOverview.bookCreated(stateRoot);
    return enrichedBook(book, deps, undefined, projectKey);
  });
}

export async function getOrderPayload(
  bookId: string,
  deps: OrdersRouteDeps = {},
  projectKey?: string,
  scope?: OrderReadScope | null,
): Promise<RouteResult> {
  return routeResult(async () => {
    const primary = resolveOrdersStateRoot(deps, projectKey);
    const book = await getBookAsync(primary.stateRoot, bookId);
    if (book) {
      // PAN-6923 NFR-1: one sources object for both the backfill lookup and this book's validation.
      const sources = issueSourcesFor(deps, bookRefFrom(primary));
      await backfillFor(deps, sources)(listBooks(primary.stateRoot));
      return scopeOrderBookRead(await enrichedBook(book, deps, undefined, projectKey, sources), scope);
    }
    if (deps.stateRoot || projectKey !== undefined) {
      throw new Error(`Order book not found: ${bookId}`);
    }
    // Scan sequentially (not in parallel) to preserve registry-order first-match
    // behavior, and via async fs reads so N candidate projects cannot stall the
    // dashboard's shared HTTP/WebSocket event loop.
    for (const { key, config } of listProjectsSync()) {
      if (key === primary.project) continue;
      const scanRoot = getProjectPanPaths(config.path).panDir;
      const scannedBook = await getBookAsync(scanRoot, bookId);
      if (scannedBook) return scopeOrderBookRead(await enrichedBook(scannedBook, deps, undefined, key), scope);
    }
    throw new Error(`Order book not found: ${bookId}`);
  });
}

/**
 * The status moves PATCH /api/orders/:id accepts: queue a draft, move a queued or archived book
 * back to draft (unqueue / restore), and archive a draft or queued book. `running` and `drained`
 * are never written through this route.
 */
type PatchableStatus = Extract<OrderBookStatus, 'ready' | 'draft' | 'complete'>;

const STATUS_TRANSITIONS: Record<PatchableStatus, { from: readonly OrderBookStatus[]; refusal: string }> = {
  ready: { from: ['draft'], refusal: 'must be draft before it can be queued' },
  draft: { from: ['ready', 'complete'], refusal: 'must be queued or archived before it can be moved back to draft' },
  complete: { from: ['draft', 'ready'], refusal: 'must be draft or queued before it can be archived' },
};

function statusTransition(value: unknown): PatchableStatus {
  if (value === 'ready' || value === 'draft' || value === 'complete') return value;
  throw new Error('status may only transition to ready, draft, or complete through this route');
}

export async function patchOrderPayload(
  bookId: string,
  body: Record<string, unknown>,
  deps: OrdersRouteDeps = {},
  projectKey?: string,
): Promise<RouteResult> {
  return routeResult(async () => {
    const { stateRoot } = resolveOrdersStateRoot(deps, projectKey);
    const patch = body['settings'] === undefined ? undefined : settingsPatch(body['settings']);
    if (patch?.posture !== undefined) {
      patch.postureSetAt = (deps.now ?? (() => new Date()))().toISOString();
      patch.postureSetBy = (deps.actor ?? (() => 'dashboard'))();
    }
    const targetStatus = body['status'] === undefined ? undefined : statusTransition(body['status']);
    if (targetStatus !== undefined) {
      if (body['runId'] !== undefined) throw new Error('runId is server-controlled');
      const book = await requireBook(stateRoot, bookId);
      const transition = STATUS_TRANSITIONS[targetStatus];
      if (!transition.from.includes(book.status)) throw new Error(`Order book ${bookId} ${transition.refusal}`);
      if (book.status === 'complete' && targetStatus === 'draft') assertRestorable(stateRoot, book);
    }

    let changed = false;
    if (body['name'] !== undefined) {
      await renameBook(stateRoot, bookId, requireString(body['name'], 'name'));
      changed = true;
    }
    if (patch !== undefined) {
      await setSettings(stateRoot, bookId, patch);
      changed = true;
    }
    if (targetStatus !== undefined) {
      await setStatus(stateRoot, bookId, targetStatus);
      changed = true;
    }
    if (!changed) throw new Error('name, settings, or status is required');
    return enrichedBook(await requireBook(stateRoot, bookId), deps, undefined, projectKey);
  });
}

export async function postOrderItemsPayload(
  bookId: string,
  body: Record<string, unknown>,
  deps: OrdersRouteDeps = {},
  projectKey?: string,
): Promise<RouteResult> {
  return routeResult(async () => {
    const resolved = resolveOrdersStateRoot(deps, projectKey);
    const { stateRoot } = resolved;
    const book = await requireBook(stateRoot, bookId);
    const input = body['items'] ?? body['item'];
    if (input === undefined) throw new Error('items is required');
    const actor = (deps.actor ?? (() => 'dashboard'))();
    const items = parseItems(book, input);
    // PAN-6944: the same refusals as `pan orders add`, before anything is written.
    for (const item of items) assertOrderItemLists(normalizeOrderIssueId(stateRoot, item.issue).toUpperCase(), item);
    assertNoReleaseCycle(proposedBook(stateRoot, book, items), listBooks(stateRoot));
    const updated = await addItems(stateRoot, bookId, items, actor);
    const addedIds = items.map((item) => normalizeOrderIssueId(stateRoot, item.issue).toUpperCase());
    // PAN-6923 NFR-1: one sources object for both the added-issue lookup and this book's validation.
    const sources = issueSourcesFor(deps, bookRefFrom(resolved));
    await lookUpAddedIssues(deps, sources, addedIds);
    const enriched = await enrichedBook(updated, deps, undefined, projectKey, sources);
    const closedIds = enriched.progress.items.filter((item) => item.closed).map((item) => item.issue);
    return { warnings: addedIssueWarnings(enriched.validation, addedIds, closedIds), ...enriched };
  });
}

export async function deleteOrderItemPayload(
  bookId: string,
  issueId: string,
  deps: OrdersRouteDeps = {},
  projectKey?: string,
): Promise<RouteResult> {
  return routeResult(async () => enrichedBook(
    await removeItem(resolveOrdersStateRoot(deps, projectKey).stateRoot, bookId, issueId),
    deps,
    undefined,
    projectKey,
  ));
}

export async function patchOrderItemPayload(
  bookId: string,
  issueId: string,
  body: Record<string, unknown>,
  deps: OrdersRouteDeps = {},
  projectKey?: string,
): Promise<RouteResult> {
  return routeResult(async () => {
    const { stateRoot } = resolveOrdersStateRoot(deps, projectKey);
    const canonicalIssue = normalizeOrderIssueId(stateRoot, issueId).toUpperCase();
    const existing = (await requireBook(stateRoot, bookId)).items.find(
      (item) => item.issue.toUpperCase() === canonicalIssue,
    );
    if (!existing) throw new Error(`Issue ${canonicalIssue} is not in order book ${bookId}`);

    // PAN-6944: parse and refuse the lists (the same refusals as `pan orders item`, supplied lists
    // only, then the release cycle check) before anything is written, so a refusal moves nothing.
    const lists = {
      memberProjects: optionalKeyArray(body['memberProjects'], 'memberProjects'),
      releasePrereqs: optionalReleaseArray(body['releasePrereqs'], 'releasePrereqs'),
    };
    const prereqs = body['prereqs'] === undefined ? undefined : stringArray(body['prereqs'], 'prereqs');
    assertOrderItemLists(canonicalIssue, lists);
    if (prereqs !== undefined || lists.releasePrereqs !== undefined) {
      assertNoReleaseCycle(proposedBook(stateRoot, await requireBook(stateRoot, bookId), [{
        issue: canonicalIssue,
        prereqs: prereqs ?? existing.prereqs,
        releasePrereqs: lists.releasePrereqs ?? existing.releasePrereqs,
      }]), listBooks(stateRoot));
    }

    let changed = false;
    if (body['lane'] !== undefined || body['order'] !== undefined) {
      await moveItem(
        stateRoot,
        bookId,
        issueId,
        lane(body['lane'], existing.lane),
        positiveInteger(body['order'], 'order', existing.order),
      );
      changed = true;
    }
    if (prereqs !== undefined || body['reVerify'] !== undefined || body['planAtPickup'] !== undefined
      || lists.memberProjects !== undefined || lists.releasePrereqs !== undefined) {
      await setItemRequirements(stateRoot, bookId, issueId, {
        prereqs,
        reVerify: optionalBoolean(body['reVerify'], 'reVerify'),
        planAtPickup: optionalBoolean(body['planAtPickup'], 'planAtPickup'),
        ...(lists.memberProjects !== undefined ? { memberProjects: lists.memberProjects } : {}),
        ...(lists.releasePrereqs !== undefined ? { releasePrereqs: lists.releasePrereqs } : {}),
      });
      changed = true;
    }
    if (!changed) throw new Error('lane, order, prereqs, reVerify, planAtPickup, memberProjects, or releasePrereqs is required');
    return enrichedBook(await requireBook(stateRoot, bookId), deps, undefined, projectKey);
  });
}

export async function getBacklogCandidatesPayload(
  limit: number,
  deps: OrdersRouteDeps = {},
  projectKey?: string,
  scope?: OrderReadScope | null,
): Promise<RouteResult> {
  return routeResult(async () => {
    const { stateRoot } = resolveOrdersStateRoot(deps, projectKey);
    // PAN-7627: before the store has loaded, every GitHub issue would look closed.
    if (!storeStartedFor(deps)) return { candidates: [], loading: true };
    const nodes = backlogCandidates(stateRoot, Infinity);
    // PAN-6944: a restricted caller never sees a backlog row whose home it cannot read.
    const hidden = hiddenOrderIssues(nodes, scope);
    const visible = nodes.filter((node) => !hidden.has(node.issue.toUpperCase()));
    const open = openCandidates(visible, {
      rows: (deps.issueLookup ?? liveOrderIssueLookup)(visible.map((node) => node.issue)),
      states: issueStatesFor(deps),
      fullyPolled: createFullyPolled(),
    });
    return { candidates: open.slice(0, Math.max(1, Math.min(100, limit))) };
  });
}

export async function postOrderStartPayload(
  bookId: string,
  deps: OrdersRouteDeps = {},
  projectKey?: string,
): Promise<RouteResult> {
  return routeResult(async () => {
    const resolved = resolveOrdersStateRoot(deps, projectKey);
    const book = await requireBook(resolved.stateRoot, bookId);
    const validation = validateBookForStart(resolved.stateRoot, book, {
      issueLookup: deps.issueLookup,
      hasPrd: deps.hasPrd,
      storeStarted: storeStartedFor(deps),
      issueSources: issueSourcesFor(deps, bookRefFrom(resolved)),
    });
    if (validation.blocks.length > 0) {
      return {
        __routeStatus: 422,
        error: `Order book ${bookId} cannot start`,
        findings: validation.blocks,
        warnings: validation.warns,
      };
    }
    let result: StartOrderBookResult;
    if (deps.startOrderBook) {
      result = await deps.startOrderBook(book);
    } else {
      if (!resolved.projectConfig) throw new Error(`No configured project contains ${process.cwd()}`);
      result = await defaultStartOrderBook(book, resolved.projectConfig);
    }
    const headroom = await (deps.headroomWarnings ?? (() => flywheelHeadroomWarnings()))().catch(() => []);
    return {
      ok: true,
      runId: result.runId,
      ...(result.delivered ? { delivered: result.delivered } : {}),
      warnings: [...validation.warns, ...headroom.map((message) => ({ code: 'headroom' as const, issue: '', message }))],
    };
  }).then((result) => {
    if (
      result.status === 200
      && result.body
      && typeof result.body === 'object'
      && '__routeStatus' in result.body
    ) {
      const { __routeStatus, ...body } = result.body as Record<string, unknown>;
      return { status: Number(__routeStatus), body };
    }
    return result;
  });
}

export async function getPreviewBriefPayload(
  bookId: string,
  deps: OrdersRouteDeps = {},
  projectKey?: string,
  scope?: OrderReadScope | null,
): Promise<RouteResult> {
  return routeResult(async () => {
    const book = await requireBook(resolveOrdersStateRoot(deps, projectKey).stateRoot, bookId);
    return { bookId: book.id, brief: previewBrief(bookWithReadableItems(book, scope)) };
  });
}

export const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  if (!text) return { ok: true, body: {} } satisfies JsonBodyResult;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, body: {} } satisfies JsonBodyResult;
    }
    return { ok: true, body: parsed as Record<string, unknown> } satisfies JsonBodyResult;
  } catch {
    return { ok: false, body: {} } satisfies JsonBodyResult;
  }
});

export function mutationAuth(request: HttpServerRequest.HttpServerRequest) {
  return rejectUnsafeDashboardMutationRequest(request);
}

export function projectParam(request: HttpServerRequest.HttpServerRequest): string | undefined {
  const url = HttpServerRequest.toURL(request);
  return url._tag === 'Some' ? (url.value.searchParams.get('project') ?? undefined) : undefined;
}

/** PAN-6944: the caller's read scope, from its credential only; `?project=` never changes it. */
function readScope(request: HttpServerRequest.HttpServerRequest, deps: OrdersRouteDeps): OrderReadScope | null {
  return (deps.readScope ?? orderReadScopeFor)(resolveRequestCredential(request));
}

export function makeOrdersRouteLayer(deps: OrdersRouteDeps = {}) {
  const getBacklogCandidatesRoute = HttpRouter.add(
    'GET',
    '/api/orders/backlog-candidates',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = HttpServerRequest.toURL(request);
      const rawLimit = url._tag === 'Some' ? url.value.searchParams.get('limit') : null;
      const limit = rawLimit === null ? 10 : Number.parseInt(rawLimit, 10);
      if (!Number.isInteger(limit) || limit < 1) {
        return jsonResponse({ error: 'limit must be a positive integer' }, { status: 400 });
      }
      return resultResponse(yield* Effect.promise(() => getBacklogCandidatesPayload(limit, deps, projectParam(request), readScope(request, deps))));
    })),
  );

  const getOrdersRoute = HttpRouter.add(
    'GET',
    '/api/orders',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (wantsAllProjects(request)) return resultResponse(yield* Effect.promise(() => routeResult(() => orderBooksOverview.read(readScope(request, deps)))));
      return resultResponse(yield* Effect.promise(() => getOrdersPayload(deps, projectParam(request), readScope(request, deps))));
    })),
  );

  const postOrderRoute = HttpRouter.add(
    'POST',
    '/api/orders',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = mutationAuth(request);
      if (authError) return authError;
      const parsed = yield* readJsonBody;
      if (!parsed.ok) return jsonResponse({ error: 'Request body must be a JSON object' }, { status: 400 });
      return resultResponse(yield* Effect.promise(() => postOrderPayload(parsed.body, deps, projectParam(request))));
    })),
  );

  const getOrderRoute = HttpRouter.add(
    'GET',
    '/api/orders/:id',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const id = (yield* HttpRouter.params)['id'] ?? '';
      return resultResponse(yield* Effect.promise(() => getOrderPayload(id, deps, projectParam(request), readScope(request, deps))));
    })),
  );

  const patchOrderRoute = HttpRouter.add(
    'PATCH',
    '/api/orders/:id',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = mutationAuth(request);
      if (authError) return authError;
      const parsed = yield* readJsonBody;
      if (!parsed.ok) return jsonResponse({ error: 'Request body must be a JSON object' }, { status: 400 });
      const id = (yield* HttpRouter.params)['id'] ?? '';
      return resultResponse(yield* Effect.promise(() => patchOrderPayload(id, parsed.body, deps, projectParam(request))));
    })),
  );

  const postOrderItemsRoute = HttpRouter.add(
    'POST',
    '/api/orders/:id/items',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = mutationAuth(request);
      if (authError) return authError;
      const parsed = yield* readJsonBody;
      if (!parsed.ok) return jsonResponse({ error: 'Request body must be a JSON object' }, { status: 400 });
      const id = (yield* HttpRouter.params)['id'] ?? '';
      return resultResponse(yield* Effect.promise(() => postOrderItemsPayload(id, parsed.body, deps, projectParam(request))));
    })),
  );

  const deleteOrderItemRoute = HttpRouter.add(
    'DELETE',
    '/api/orders/:id/items/:issue',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = mutationAuth(request);
      if (authError) return authError;
      const params = yield* HttpRouter.params;
      return resultResponse(yield* Effect.promise(() => deleteOrderItemPayload(
        params['id'] ?? '',
        params['issue'] ?? '',
        deps,
        projectParam(request),
      )));
    })),
  );

  const patchOrderItemRoute = HttpRouter.add(
    'PATCH',
    '/api/orders/:id/items/:issue',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = mutationAuth(request);
      if (authError) return authError;
      const parsed = yield* readJsonBody;
      if (!parsed.ok) return jsonResponse({ error: 'Request body must be a JSON object' }, { status: 400 });
      const params = yield* HttpRouter.params;
      return resultResponse(yield* Effect.promise(() => patchOrderItemPayload(
        params['id'] ?? '',
        params['issue'] ?? '',
        parsed.body,
        deps,
        projectParam(request),
      )));
    })),
  );

  const postOrderStartRoute = HttpRouter.add(
    'POST',
    '/api/orders/:id/start',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = mutationAuth(request);
      if (authError) return authError;
      const id = (yield* HttpRouter.params)['id'] ?? '';
      return resultResponse(yield* Effect.promise(() => postOrderStartPayload(id, deps, projectParam(request))));
    })),
  );

  const getPreviewBriefRoute = HttpRouter.add(
    'GET',
    '/api/orders/:id/preview-brief',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const id = (yield* HttpRouter.params)['id'] ?? '';
      return resultResponse(yield* Effect.promise(() => getPreviewBriefPayload(id, deps, projectParam(request), readScope(request, deps))));
    })),
  );

  return Layer.mergeAll(
    getBacklogCandidatesRoute,
    getOrdersRoute,
    postOrderRoute,
    getPreviewBriefRoute,
    postOrderStartRoute,
    postOrderItemsRoute,
    deleteOrderItemRoute,
    patchOrderItemRoute,
    getOrderRoute,
    patchOrderRoute,
  );
}

export const ordersRouteLayer = makeOrdersRouteLayer();

export default ordersRouteLayer;
