/**
 * PAN-6398 FR-4: `POST /api/orders/from-epic?project=<key>` builds an order
 * book from an epic's children in build order.
 *
 * Body `{ epic, bookId?, name?, dryRun }`. A dry run returns the preview and
 * writes nothing. A write computes the same preview first, refuses before
 * writing when anything is wrong (a cycle, an unknown or archived book, zero
 * writable members), then makes one `createBook` (when no `bookId`) and one
 * `addItems`. Every item goes to Lane A with `reVerify: false`, numbered after
 * the book's existing Lane A items (`normalizeLaneOrder` sorts on the raw
 * value). Like every other dashboard order write, it does not commit; the CLI
 * verb `pan orders add-epic` commits after the route answers.
 *
 * The planning is `planBookFromEpic` (src/lib/orders/from-epic.ts); this module
 * only reads the inputs, maps errors to statuses and writes.
 */
import type { OrderBook } from '@overdeck/contracts';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { buildPickupContext, type PickupContext } from '../../../lib/backlog/pickup-input.js';
import { planBookFromEpic, type EpicSkipReason } from '../../../lib/orders/from-epic.js';
import { prereqLabel, type PrereqReason } from '../../../lib/orders/prereq-reason.js';
import { getBookAsync, listBooks, membership } from '../../../lib/orders/resolver.js';
import { assertNoReleaseCycle, proposedBook } from '../../../lib/orders/validate.js';
import { addItems, createBook, type NewOrderBookItem } from '../../../lib/orders/writer.js';
import { resolveProjectPath } from '../../../lib/projects.js';
import { jsonResponse } from '../http-helpers.js';
import { getSharedIssueService } from '../services/issue-service-singleton.js';
import { orderBooksOverview } from '../services/order-books-overview.js';
import { httpHandler } from './http-handler.js';
import {
  mutationAuth,
  nextBookId,
  projectParam,
  readJsonBody,
  resolveOrdersStateRoot,
  resultResponse,
  routeResult,
  type OrdersRouteDeps,
  type RouteResult,
} from './orders.js';

export interface OrdersFromEpicDeps extends OrdersRouteDeps {
  /** The sequence and lookups for the project; defaults to `buildPickupContext(root)` (D-17). */
  pickupContext?: () => Promise<PickupContext>;
  /** Issue titles by upper-case id; defaults to the shared issue service. */
  titles?: (ids: readonly string[]) => ReadonlyMap<string, string>;
}

export interface EpicBookPreview {
  epic: string;
  epicTitle: string | null;
  hasChildren: boolean;
  target: { kind: 'new'; name: string } | { kind: 'existing'; bookId: string; name: string };
  items: Array<{
    issue: string;
    title: string | null;
    position: number;
    order: number;
    prereqs: Array<{ issue: string; reason: PrereqReason | null; label: string }>;
  }>;
  external: Array<{ issue: string; title: string | null; inEpic: boolean; neededBy: string[] }>;
  skipped: Array<{ issue: string; reason: EpicSkipReason; bookId?: string; sentence: string }>;
  laneAConcurrency: number;
  written: boolean;
  bookId: string | null;
}

/** A refusal with its HTTP status (D-12). */
export class EpicBookError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'EpicBookError';
  }
}

/** `routeResult`, plus the status an `EpicBookError` carries. */
async function epicRouteResult(action: () => Promise<unknown>): Promise<RouteResult> {
  try {
    return { status: 200, body: await action() };
  } catch (error) {
    if (error instanceof EpicBookError) return { status: error.status, body: { error: error.message } };
    return routeResult(() => Promise.reject(error));
  }
}

interface EpicRequest {
  epic: string;
  bookId: string | null;
  name: string | null;
  dryRun: boolean;
}

function optionalText(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new EpicBookError(400, `${field} must be a string`);
  return value.trim() || null;
}

function parseRequest(body: Record<string, unknown>): EpicRequest {
  const rawEpic = body['epic'];
  if (typeof rawEpic !== 'string' || !rawEpic.trim()) throw new EpicBookError(400, 'epic is required');
  const bookId = optionalText(body['bookId'], 'bookId');
  const name = optionalText(body['name'], 'name');
  if (bookId !== null && name !== null) throw new EpicBookError(400, 'give bookId or name, not both');
  if (typeof body['dryRun'] !== 'boolean') throw new EpicBookError(400, 'dryRun is required and must be a boolean');
  return { epic: rawEpic.trim().toUpperCase(), bookId, name, dryRun: body['dryRun'] };
}

function sharedTitles(ids: readonly string[]): ReadonlyMap<string, string> {
  const wanted = new Set(ids.map((id) => id.toUpperCase()));
  const titles = new Map<string, string>();
  try {
    for (const issue of getSharedIssueService().getIssues() as Array<Record<string, unknown>>) {
      const id = typeof issue['identifier'] === 'string' ? issue['identifier'].toUpperCase() : '';
      const title = typeof issue['title'] === 'string' ? issue['title'] : '';
      if (id && title && wanted.has(id)) titles.set(id, title);
    }
  } catch { /* issue service not ready: titles are optional */ }
  return titles;
}

/** The new draft book as it will be, before `createBook` writes it, for the release-cycle check. */
function draftStandIn(name: string): OrderBook {
  return {
    id: 'new-draft-book',
    name,
    status: 'draft',
    settings: { laneAConcurrency: 1, posture: 'open' },
    items: [],
    createdAt: '',
    updatedAt: '',
  };
}

async function existingTarget(stateRoot: string, bookId: string): Promise<OrderBook> {
  const book = await getBookAsync(stateRoot, bookId);
  if (!book) throw new EpicBookError(404, `Order book not found: ${bookId}`);
  if (book.status === 'complete') throw new EpicBookError(409, `Order book ${bookId} is archived; unarchive it first`);
  return book;
}

export async function postOrderFromEpicPayload(
  body: Record<string, unknown>,
  deps: OrdersFromEpicDeps = {},
  projectKey?: string,
): Promise<RouteResult> {
  return epicRouteResult(async () => {
    const request = parseRequest(body);
    const resolved = resolveOrdersStateRoot(deps, projectKey);
    const { stateRoot } = resolved;

    // D-17: the pickup root is the project's checkout, else the server's cwd.
    const root = resolved.projectConfig ? resolveProjectPath(resolved.projectConfig) : process.cwd();
    const { read, lk } = await (deps.pickupContext ?? (() => buildPickupContext(root)))();
    if (read.kind === 'absent') throw new EpicBookError(409, 'No backlog sequence for this project');
    if (read.kind === 'invalid') throw new EpicBookError(409, `The backlog sequence could not be read: ${read.error}`);
    const doc = read.doc;
    const { epic } = request;
    const known = doc.nodes.some((node) => node.issue.toUpperCase() === epic)
      || doc.edges.some((edge) => edge.type === 'contains' && edge.from.toUpperCase() === epic);
    if (!known) throw new EpicBookError(404, `${epic} is not in the backlog sequence`);

    // D-13: an unknown or archived target refuses the dry run too.
    const book = request.bookId === null ? null : await existingTarget(stateRoot, request.bookId);
    const books = membership(stateRoot);
    const plan = planBookFromEpic({
      epic,
      doc,
      lk,
      bookOf: (issue) => books.get(issue.toUpperCase()),
      targetBookId: book?.id ?? null,
    });
    if (!plan.ok) throw new EpicBookError(409, plan.message);

    const ids = [epic, ...plan.items.map((item) => item.issue), ...plan.external.map((entry) => entry.issue)];
    const titles = (deps.titles ?? sharedTitles)(ids);
    const titleOf = (id: string) => titles.get(id.toUpperCase()) ?? null;
    const epicTitle = titleOf(epic);
    const laneACount = book ? book.items.filter((item) => item.lane === 'A').length : 0;
    const name = book ? book.name : (request.name ?? epicTitle ?? epic);

    const preview: EpicBookPreview = {
      epic,
      epicTitle,
      hasChildren: plan.hasChildren,
      target: book ? { kind: 'existing', bookId: book.id, name: book.name } : { kind: 'new', name },
      items: plan.items.map((item) => ({
        issue: item.issue,
        title: titleOf(item.issue),
        position: item.position,
        order: laneACount + item.position,
        prereqs: item.prereqs.map((prereq) => ({ ...prereq, label: prereqLabel(prereq.issue, prereq.reason) })),
      })),
      external: plan.external.map((entry) => ({ ...entry, title: titleOf(entry.issue) })),
      skipped: plan.skipped,
      laneAConcurrency: book ? book.settings.laneAConcurrency : 1,
      written: false,
      bookId: book?.id ?? null,
    };

    const items: NewOrderBookItem[] = preview.items.map((item) => ({
      issue: item.issue,
      lane: 'A',
      order: item.order,
      prereqs: item.prereqs.map((prereq) => prereq.issue),
      reVerify: false,
    }));
    // D-19: the same release-cycle refusal as `postOrderItemsPayload`, against the
    // proposed book in memory, so the dry run refuses too and no draft is created.
    try {
      assertNoReleaseCycle(proposedBook(stateRoot, book ?? draftStandIn(name), items), listBooks(stateRoot));
    } catch (error) {
      throw new EpicBookError(409, error instanceof Error ? error.message : String(error));
    }
    if (request.dryRun) return preview;

    // D-5: refuse before anything is written.
    if (preview.items.length === 0) {
      const reasons = plan.skipped.map((entry) => entry.sentence).join(' ');
      throw new EpicBookError(409, `Nothing to add from ${epic}: ${reasons}`.trimEnd());
    }

    const actor = (deps.actor ?? (() => 'dashboard'))();
    const target = book ?? await createBook(stateRoot, {
      id: await nextBookId(stateRoot, name, (deps.now ?? (() => new Date()))()),
      name,
    });
    if (!book) orderBooksOverview.bookCreated(stateRoot);
    try {
      await addItems(stateRoot, target.id, items, actor);
    } catch (error) {
      if (book) throw error;
      // Name the draft as empty only when it is: a failure after the items were stored keeps the server error.
      const stored = await getBookAsync(stateRoot, target.id).catch(() => null);
      if (!stored || stored.items.length > 0) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new EpicBookError(
        409,
        `${message} The new draft book ${target.id} is empty; archive it on the Orders page or reuse it with --book ${target.id}.`,
      );
    }
    return { ...preview, laneAConcurrency: target.settings.laneAConcurrency, written: true, bookId: target.id };
  });
}

export function makeOrdersFromEpicRouteLayer(deps: OrdersFromEpicDeps = {}) {
  const postFromEpicRoute = HttpRouter.add(
    'POST',
    '/api/orders/from-epic',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = mutationAuth(request);
      if (authError) return authError;
      const parsed = yield* readJsonBody;
      if (!parsed.ok) return jsonResponse({ error: 'Request body must be a JSON object' }, { status: 400 });
      return resultResponse(yield* Effect.promise(() => postOrderFromEpicPayload(parsed.body, deps, projectParam(request))));
    })),
  );
  return postFromEpicRoute;
}

export const ordersFromEpicRouteLayer = makeOrdersFromEpicRouteLayer();
