/**
 * PAN-6395: the inputs pickup reads, gathered in one place (PRD pan-6395, WI-7).
 *
 * - The sequence parse cache (moved here from `routes/backlog.ts`, unchanged).
 * - The pickup context: the parsed sequence and its lookups, fresh for the
 *   routes (`buildPickupContext`) and cached for 5 s for the per-issue
 *   constraint (`loadPickupContext`, D-11).
 * - The start-selection input (`loadStartSelectionInput`): the document, the
 *   lookups, the slots (D-9) and the active or named order book (D-8).
 *
 * The book's facts come from `readActiveOrderBookView`, the same view
 * `pan flywheel status` reads for `orderBook.startable` (PAN-6956), and its
 * lanes are judged by `evaluateOrderDispatchEligibility` over the same
 * in-flight set, so `pan backlog next` and `orderBook.startable` read one
 * eligibility input. `pickup.ts` stays the only place that decides.
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { loadConfigSync } from '../config-yaml.js';
import { readActiveOrderBookView, type ActiveOrderBookView } from '../flywheel/order-book-summary.js';
import { evaluateOrderDispatchEligibility } from '../orders/eligibility.js';
import { liveOrderIssueLookup } from '../orders/resolver.js';
import { ORDER_IN_FLIGHT_STATES } from '../orders/startable.js';
import type { OrderIssueState } from '../orders/types.js';
import { isFlywheelAutoPickupBacklog } from '../overdeck/control-settings.js';
import { getProjectPanPaths, resolvePlanHome } from '../pan-dir/paths.js';
import { buildClassifyLookups, type ProjectLookups } from './lookups.js';
import {
  classifyIssue,
  isInFlightForPickup,
  pickupConstraint,
  pickupState,
  selectStartable,
  type ClassifyLookups,
  type PickupDoc,
  type SelectStartableInput,
  type WaitReason,
} from './pickup.js';
import { parseSequenceMd } from './sequence-io.js';
import type { SequenceDoc, SequenceNode } from './types.js';

/**
 * `.pan/backlog/sequence.md` (PAN-3917), parsed once per (mtimeMs, size) (PAN-6440).
 * Absent and invalid stay distinct: the sequence route shows both as empty, the
 * forecast route reports a parse error. The cached `doc` is shared: callers must not
 * mutate it, and the POST routes parse their own copy before editing.
 */
export type SequenceRead =
  | { kind: 'absent' }
  | { kind: 'invalid'; error: string }
  | { kind: 'ok'; doc: SequenceDoc; mtimeMs: number; size: number };
export const sequenceCache = new Map<string, Extract<SequenceRead, { kind: 'ok' }>>();

export function sequencePathFor(projectRoot: string): string {
  return join(projectRoot, '.pan', 'backlog', 'sequence.md');
}

export async function readSequenceCached(seqPath: string): Promise<SequenceRead> {
  let info;
  try { info = await stat(seqPath); } catch { sequenceCache.delete(seqPath); return { kind: 'absent' }; }
  const hit = sequenceCache.get(seqPath);
  if (hit && hit.mtimeMs === info.mtimeMs && hit.size === info.size) return hit;
  const parsed = parseSequenceMd(await readFile(seqPath, 'utf-8'));
  if (!parsed.ok) { sequenceCache.delete(seqPath); return { kind: 'invalid', error: parsed.error }; }
  const entry = { kind: 'ok' as const, doc: parsed.doc, mtimeMs: info.mtimeMs, size: info.size };
  sequenceCache.set(seqPath, entry);
  return entry;
}

export interface PickupContext {
  read: SequenceRead;
  lk: ProjectLookups;
}

const EMPTY_DOC: PickupDoc = { nodes: [], edges: [], zones: [] };

/**
 * D-11: the sequence and fresh lookups for the project at `root`. The sequence
 * comes from the plan home (`resolvePlanHome`); workspaces and specs from the
 * project root, where `buildClassifyLookups` finds them. The routes use it per request.
 */
export async function buildPickupContext(root: string): Promise<PickupContext> {
  const read = await readSequenceCached(sequencePathFor(resolvePlanHome(root)));
  const nodeIssues = read.kind === 'ok' ? read.doc.nodes.map((node) => node.issue) : [];
  const blockerIssues = read.kind === 'ok' ? read.doc.edges.filter((edge) => edge.type === 'unblocks' && !edge.dismissed).map((edge) => edge.from) : [];
  const lk = await buildClassifyLookups(root, { nodeIssues, blockerIssues });
  return { read, lk };
}

/** The window of `RELEASE_CONTEXT_CACHE_MS` in `autonomous-work-dispatch.ts`. */
const PICKUP_CONTEXT_CACHE_MS = 5_000;
const contextCache = new Map<string, { expiresAt: number; mtimeMs: number | null; size: number | null; build: number; value: PickupContext }>();
/** One pending build per root and sequence stamp, so an edit mid-build starts a new one. */
const contextInFlight = new Map<string, Promise<PickupContext>>();
let buildCounter = 0;

async function sequenceStamp(root: string): Promise<{ mtimeMs: number | null; size: number | null }> {
  try {
    const info = await stat(sequencePathFor(resolvePlanHome(root)));
    return { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return { mtimeMs: null, size: null };
  }
}

/**
 * D-11: `buildPickupContext` cached for 5 s per root, with one shared in-flight
 * build. A changed sequence file drops the entry at once. Only the per-issue
 * constraint uses it, because the header chip asks once per open issue.
 */
export async function loadPickupContext(root: string): Promise<PickupContext> {
  const stamp = await sequenceStamp(root);
  const cached = contextCache.get(root);
  if (cached && cached.expiresAt > Date.now() && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) {
    return cached.value;
  }
  const key = `${root}\u0000${stamp.mtimeMs ?? ''}\u0000${stamp.size ?? ''}`;
  const pending = contextInFlight.get(key);
  if (pending) return pending;
  const order = ++buildCounter;
  const build = buildPickupContext(root)
    .then((value) => {
      // An older build never replaces a newer one's entry.
      const current = contextCache.get(root);
      if (!current || current.build < order) {
        contextCache.set(root, { expiresAt: Date.now() + PICKUP_CONTEXT_CACHE_MS, ...stamp, build: order, value });
      }
      return value;
    })
    .finally(() => contextInFlight.delete(key));
  contextInFlight.set(key, build);
  return build;
}

/** D-14: the constraint of one issue from the cached context; null without a readable sequence. */
export async function pickupConstraintForIssue(issueId: string, root: string): Promise<WaitReason | null> {
  const { read, lk } = await loadPickupContext(root);
  if (read.kind !== 'ok') return null;
  const issue = read.doc.nodes.find((node) => node.issue.toUpperCase() === issueId.toUpperCase())?.issue;
  return issue ? pickupConstraint(issue, { doc: read.doc, lk }) : null;
}

/**
 * PAN-6965: why an issue that only its order book releases may not start by
 * itself, or null. These are the pickup limits the tracker labels and the
 * book's own rules do not cover: a veto or an epic recorded only in the
 * sequence, work already started, and the agent cap, counted as
 * `loadStartSelectionInput` counts it. An unreadable sequence or cap holds.
 */
export async function autonomousPickupHold(issueId: string, root: string): Promise<string | null> {
  const id = issueId.toUpperCase();
  const { read, lk } = await loadPickupContext(root);
  if (read.kind === 'invalid') return `the backlog sequence cannot be read (${read.error})`;
  const node = read.kind === 'ok' ? read.doc.nodes.find((entry) => entry.issue.toUpperCase() === id) : undefined;
  if (node) {
    const state = classifyIssue(node, lk);
    if (state.vetoed) return `${id} is vetoed in the backlog sequence`;
    if (state.epic) return `${id} is an epic in the backlog sequence`;
  }
  if (lk.isWorkStarted?.(id)) return `work on ${id} has already started`;
  const cap = maxAgents();
  if (cap === undefined) return 'the agent cap (roles.flywheel.maxAgents) cannot be read';
  const inFlight = lk.workspaceIssues.filter((entry) => isInFlightForPickup(entry, lk)).length;
  return inFlight >= cap ? `every agent slot is in use (${inFlight} of ${cap})` : null;
}

/**
 * PAN-6395: the subset of `ids` (startable book items, in order) that a
 * dependency or a busy zone does not hold back, judged together so two
 * zone-mates never both pass. Every id passes without a readable sequence.
 */
export async function startableWithoutWaits(ids: readonly string[], root: string): Promise<string[]> {
  if (ids.length === 0) return [];
  const { read, lk } = await loadPickupContext(root);
  if (read.kind !== 'ok') return [...ids];
  const selection = selectStartable({ doc: read.doc, lk, slots: ids.length, book: { items: ids, allows: () => true } });
  const started = new Set(selection.start.map((entry) => entry.issue));
  return ids.filter((id) => started.has(id));
}

/** The book view `bookPickupInput` reads: what `readActiveOrderBookView` returns. */
export type BookView = Pick<ActiveOrderBookView, 'book' | 'progress' | 'prerequisiteTerminal'>;

export interface BookPickupInput {
  items: string[];
  allows: (issue: string, startedThisRound: readonly string[]) => boolean;
  /** Upper-case ids of every item of the book: the active-book release (`activeBookMember`). */
  membership: ReadonlySet<string>;
}

/**
 * D-8, the pure part. Items: Lane A by order, then Lane B, without an item whose
 * tracker state is unknown, or that is closed, parked, vetoed, an epic, or work
 * started. `allows` asks `evaluateOrderDispatchEligibility` with the book's
 * in-flight items plus the ones started this round.
 *
 * `inFlight` is the lane occupancy: the upper-case ids whose derived state holds
 * a pipeline slot, the set `orderBook.startable` and the dispatch gate use.
 * Without it, an item counts when its work started and has not landed.
 */
export function bookPickupInput(
  view: BookView,
  doc: PickupDoc,
  lk: ClassifyLookups,
  issueState: ReadonlyMap<string, OrderIssueState>,
  inFlight?: ReadonlySet<string>,
): BookPickupInput {
  const nodes = new Map(doc.nodes.map((node) => [node.issue.toUpperCase(), node]));
  const progress = new Map(view.progress.items.map((item) => [item.issue.toUpperCase(), item]));
  const ordered = [...view.book.items].sort((a, b) => a.lane.localeCompare(b.lane) || a.order - b.order);
  const occupied = new Set(
    ordered
      .map((item) => item.issue.toUpperCase())
      .filter((id) => (inFlight ? inFlight.has(id) : isInFlightForPickup(id, lk))),
  );
  const items = ordered
    .map((item) => item.issue.toUpperCase())
    .filter((id) => {
      const row = issueState.get(id);
      if (!row || !row.open || row.parked) return false;
      const item = progress.get(id);
      if (item?.closed || item?.parked) return false;
      const node = nodes.get(id) ?? ({ issue: id, gate: 'auto' } as SequenceNode);
      const state = pickupState(node, lk);
      return !state.parked && !state.vetoed && !state.epic && !state.inPipeline;
    });
  return {
    items,
    membership: new Set(view.book.items.map((item) => item.issue.toUpperCase())),
    allows: (issue, startedThisRound) => evaluateOrderDispatchEligibility({
      book: view.book,
      progress: view.progress,
      issueId: issue,
      inFlightIssues: new Set([...occupied, ...startedThisRound.map((id) => id.toUpperCase())]),
      prerequisiteTerminal: view.prerequisiteTerminal,
    }).eligible,
  };
}

export class BookNotFoundError extends Error {
  constructor(readonly bookId: string) {
    super(`order book ${bookId} not found (or complete)`);
    this.name = 'BookNotFoundError';
  }
}

export interface StartSelectionInput {
  input: SelectStartableInput;
  sequence: 'ok' | 'absent' | 'invalid';
  sequenceError?: string;
  bookId: string | null;
  inFlight: number;
  slots: number;
}

/** The derived states that hold a slot, from the shared issue service; null outside the dashboard. */
function sharedSlotHolders(): ReadonlySet<string> | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getSharedIssueService } = require('../../dashboard/server/services/issue-service-singleton.js') as typeof import('../../dashboard/server/services/issue-service-singleton.js');
    return new Set(getSharedIssueService().listDerivedStates()
      .filter((entry) => ORDER_IN_FLIGHT_STATES.has(entry.state))
      .map((entry) => entry.issueId.toUpperCase()));
  } catch {
    return null;
  }
}

/** D-9: `roles.flywheel.maxAgents`; undefined when the config cannot be read. */
function maxAgents(): number | undefined {
  try {
    return loadConfigSync().config.roles?.flywheel?.maxAgents;
  } catch {
    return undefined;
  }
}

/**
 * WI-7: everything `selectStartable` needs for `root`, read fresh (D-11).
 * `bookId` names a bound book; one that is missing or complete throws `BookNotFoundError`.
 */
export async function loadStartSelectionInput(
  root: string,
  opts: { slots?: number; bookId?: string } = {},
): Promise<StartSelectionInput> {
  // PAN-8573: together, because each read waits for a turn of the event loop.
  const [{ read, lk }, view] = await Promise.all([
    buildPickupContext(root),
    readActiveOrderBookView(getProjectPanPaths(root).panDir, opts.bookId ? { bookId: opts.bookId } : {}),
  ]);
  const doc: PickupDoc = read.kind === 'ok' ? read.doc : EMPTY_DOC;
  if (opts.bookId && !view) throw new BookNotFoundError(opts.bookId);
  let book: BookPickupInput | undefined;
  if (view) {
    const ids = view.book.items.map((item) => item.issue.toUpperCase());
    book = bookPickupInput(view, doc, lk, liveOrderIssueLookup(ids), sharedSlotHolders() ?? undefined);
  }

  const inFlight = lk.workspaceIssues.filter((id) => isInFlightForPickup(id, lk)).length;
  const cap = maxAgents();
  const slots = opts.slots !== undefined && Number.isInteger(opts.slots) && opts.slots >= 0
    ? opts.slots
    : cap === undefined ? 0 : Math.max(0, cap - inFlight);

  return {
    input: {
      doc,
      lk,
      slots,
      autoPickupBacklog: isFlywheelAutoPickupBacklog(),
      activeBookMembership: book?.membership ?? new Set(),
      ...(book ? { book: { items: book.items, allows: book.allows } } : {}),
    },
    sequence: read.kind,
    ...(read.kind === 'invalid' ? { sequenceError: read.error } : {}),
    bookId: view?.book.id ?? null,
    inFlight,
    slots,
  };
}

/** Test seam: no production caller; tests use it to reset module state (PAN-3958 CH-8). */
export function _resetPickupInputCachesForTests(): void {
  sequenceCache.clear();
  contextCache.clear();
  contextInFlight.clear();
}
