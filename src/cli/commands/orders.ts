import type { OrderBook, OrderBookLane } from '@overdeck/contracts';
import { Command, InvalidArgumentError } from 'commander';

import { deriveBookPhases, type OrderBookPhase, type OrderBookPhaseView } from '../../lib/orders/phase.js';
import {
  computeBookProgress,
  ensureOrderIssueStore,
  getBookAsync,
  listBooks,
  liveOrderIssueLookup,
  normalizeOrderIssueId,
  readBookSpanningLandings,
} from '../../lib/orders/resolver.js';
import type { OrderIssueLookup, SpanningLandings } from '../../lib/orders/types.js';
import { assertNoReleaseCycle, assertOrderItemLists, proposedBook } from '../../lib/orders/validate.js';
import {
  addItems,
  assertRestorable,
  createBook,
  moveItem,
  removeItem,
  setStatus,
  type NewOrderBookItem,
} from '../../lib/orders/writer.js';
import chalk from 'chalk';
import { getDashboardApiUrl } from '../../lib/config.js';
import { cliHeadroomWarnings } from '../../lib/plan-usage/headroom.js';
import { listProjectsSync, resolveProjectPath, type ProjectConfig } from '../../lib/projects.js';
import {
  collectValues,
  commandAction,
  commitOrders,
  formatBook,
  type ItemListFlags,
  itemListsFromFlags,
  type OrdersCommandDeps,
  panDirFor,
  requireBook,
  resolveOrdersProject,
  type ServerOrdersListing,
} from './orders-shared.js';
import type { FlywheelRunResult } from './flywheel.js';
import { registerOrdersEditCommands, runOrdersAddWarnings, runOrdersWorkLines } from './orders-edit.js';
import { registerOrdersAddEpicCommand } from './orders-add-epic.js';
import { exitCli } from '../exit.js';

export type { OrdersCommandDeps, ServerOrdersListing } from './orders-shared.js';
export { commandAction, commitOrders, formatBook, panDirFor, requireBook, resolveOrdersProject } from './orders-shared.js';

export interface OrdersListing {
  books: OrderBook[];
  phases: Map<string, OrderBookPhaseView>;
}

interface OrdersAddOptions extends ItemListFlags {
  lane?: OrderBookLane;
  after?: string;
  reverify?: boolean;
  project?: string;
  prereqs?: string;
  planAtPickup?: boolean;
}

interface OrdersMoveOptions {
  lane?: OrderBookLane;
  order?: number;
  project?: string;
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'order-book';
}

async function nextBookId(panDir: string, name: string, now: Date): Promise<string> {
  const base = `${now.toISOString().slice(0, 10)}-${slugify(name)}`;
  if (!await getBookAsync(panDir, base)) return base;
  let suffix = 2;
  while (await getBookAsync(panDir, `${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

function parseLane(value: string): OrderBookLane {
  const normalized = value.toUpperCase();
  if (normalized !== 'A' && normalized !== 'B') throw new InvalidArgumentError('must be A or B');
  return normalized;
}

function parsePositiveInteger(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new InvalidArgumentError('must be a positive integer');
  return parsed;
}

/** `active`, `queued #<n>`, `draft` or `archived`, with ` (finished)` when every issue is terminal. */
function phaseLabel(view: OrderBookPhaseView | undefined, book: OrderBook): string {
  if (!view) return book.status;
  const base = view.phase === 'queued' && view.queuePosition !== null ? `queued #${view.queuePosition}` : view.phase;
  return view.finished ? `${base} (finished)` : base;
}

export function formatBookList(books: readonly OrderBook[], phases: ReadonlyMap<string, OrderBookPhaseView>): string {
  if (books.length === 0) return 'No order books found.';
  const rows = books.map((book) => [
    book.id,
    phaseLabel(phases.get(book.id), book),
    String(book.items.length),
    book.name,
  ]);
  const headers = ['ID', 'Phase', 'Items', 'Name'];
  const widths = headers.map((header, index) => Math.max(
    header.length,
    ...rows.map((row) => row[index]!.length),
  ));
  const formatRow = (values: string[]) => values
    .map((value, index) => value.padEnd(widths[index]!))
    .join('  ');
  return [
    formatRow(headers),
    formatRow(widths.map((width) => '-'.repeat(width))),
    ...rows.map(formatRow),
  ].join('\n');
}

async function defaultStartOrderBook(bookId: string, project?: ProjectConfig): Promise<FlywheelRunResult> {
  const { startFlywheelRun } = await import('./flywheel.js');
  return startFlywheelRun(project
    ? { cwd: resolveProjectPath(project), orders: bookId, projectPath: project.path }
    : { orders: bookId });
}

export async function runOrdersCreate(name: string, deps: OrdersCommandDeps = {}): Promise<OrderBook> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('Order book name cannot be empty');
  const resolved = resolveOrdersProject(deps);
  const { panDir } = resolved;
  const book = await createBook(panDir, {
    id: await nextBookId(panDir, trimmed, (deps.now ?? (() => new Date()))()),
    name: trimmed,
  });
  await commitOrders(resolved, `chore(orders): create order book ${book.id}`);
  return book;
}

export function runOrdersList(deps: OrdersCommandDeps = {}, landings?: SpanningLandings): OrdersListing {
  const books = listBooks(panDirFor(deps));
  // One issue-state read for every book, not one per book.
  const issueIds = [...new Set(books.flatMap((book) => book.items.map((item) => item.issue.toUpperCase())))];
  const state = (deps.issueLookup ?? liveOrderIssueLookup)(issueIds);
  const issueLookup: OrderIssueLookup = (requested) => new Map(requested.flatMap((issueId) => {
    const found = state.get(issueId.toUpperCase());
    return found ? [[issueId.toUpperCase(), found] as const] : [];
  }));
  return { books, phases: deriveBookPhases(books, (book) => computeBookProgress(book, issueLookup, landings)) };
}

/**
 * Ask the running dashboard for its `/api/orders` phases (PAN-5599 D6): a one-shot CLI process keeps
 * no backfill memo, so deriving phases itself would either re-fetch aged issues on every call or name
 * a finished book as active after the closed window. Never throws; returns null on any failure.
 */
export async function fetchDashboardOrderPhases(
  projectKey: string | undefined,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<ServerOrdersListing | null> {
  const timeoutMs = options.timeoutMs ?? 3000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const base = getDashboardApiUrl().replace(/\/$/, '');
    const url = projectKey !== undefined ? `${base}/api/orders?project=${encodeURIComponent(projectKey)}` : `${base}/api/orders`;
    const response = await (options.fetchImpl ?? fetch)(url, { signal: controller.signal });
    if (!response.ok) return null;
    const body = await response.json() as { books?: unknown };
    if (!Array.isArray(body.books)) return null;
    const bookIds: string[] = [];
    const phases = new Map<string, OrderBookPhaseView>();
    for (const entry of body.books) {
      if (typeof entry !== 'object' || entry === null) return null;
      const record = entry as Record<string, unknown>;
      if (typeof record['id'] !== 'string' || typeof record['phase'] !== 'string') return null;
      bookIds.push(record['id']);
      phases.set(record['id'], {
        phase: record['phase'] as OrderBookPhase,
        queuePosition: typeof record['queuePosition'] === 'number' ? record['queuePosition'] : null,
        finished: record['finished'] === true,
      });
    }
    return { bookIds, phases };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The registered project key for `deps`, the same way the project could be looked up again by it. */
function resolveServerProjectKey(deps: OrdersCommandDeps): string | undefined {
  if (deps.projectKey !== undefined) return deps.projectKey;
  if (deps.panDir) return undefined;
  try {
    const { projectConfig } = resolveOrdersProject(deps);
    if (!projectConfig) return undefined;
    return listProjectsSync().find((entry) => entry.config.path === projectConfig.path)?.key;
  } catch {
    return undefined;
  }
}

function sameBookIds(serverIds: readonly string[], localIds: readonly string[]): boolean {
  return serverIds.length === localIds.length && serverIds.every((id, index) => id === localIds[index]);
}

/**
 * Prefer the running dashboard's phases; fall back to deriving them locally when the dashboard does
 * not answer for the same books (PAN-5599 D6). The Flywheel loop reads the active book from this on
 * every tick, so the server's backfilled evidence matters more here than in a one-shot local read.
 */
export async function runOrdersListPreferServer(deps: OrdersCommandDeps = {}): Promise<OrdersListing> {
  const books = listBooks(panDirFor(deps));
  const localIds = books.map((book) => book.id);
  const projectKey = resolveServerProjectKey(deps);
  const server = deps.panDir && projectKey === undefined
    ? null
    : await (deps.fetchServerPhases ?? ((key: string | undefined) => fetchDashboardOrderPhases(key)))(projectKey);
  if (server && sameBookIds(server.bookIds, localIds)) {
    return { books, phases: server.phases };
  }
  if (!deps.issueLookup) await ensureOrderIssueStore().catch(() => undefined);
  // PAN-6944: a tracker-closed spanning issue lands only with its merge proof; an unreadable proof leaves it incomplete.
  const landings = await readBookSpanningLandings(books, deps.issueLookup ?? liveOrderIssueLookup).catch(() => undefined);
  return runOrdersList(deps, landings);
}

export async function runOrdersShow(bookId: string, deps: OrdersCommandDeps = {}): Promise<OrderBook> {
  return requireBook(panDirFor(deps), bookId);
}

export async function runOrdersAdd(
  bookId: string,
  issueIds: readonly string[],
  options: OrdersAddOptions = {},
  deps: OrdersCommandDeps = {},
): Promise<OrderBook> {
  if (issueIds.length === 0) throw new Error('At least one issue is required');
  const resolved = resolveOrdersProject(deps);
  const { panDir } = resolved;
  const book = await requireBook(panDir, bookId);
  const targetLane = options.lane ?? 'A';
  const actor = deps.actor ?? process.env['OVERDECK_AGENT_ID'] ?? 'operator';
  const laneItems = book.items
    .filter((item) => item.lane === targetLane)
    .sort((left, right) => left.order - right.order);
  let targetOrder = laneItems.length + 1;
  if (options.after) {
    const anchorIssue = normalizeOrderIssueId(panDir, options.after).toUpperCase();
    const anchor = book.items.find((item) => item.issue.toUpperCase() === anchorIssue);
    if (!anchor) throw new Error(`Issue ${anchorIssue} is not in order book ${bookId}`);
    if (anchor.lane !== targetLane) {
      throw new Error(`Issue ${anchor.issue} is in Lane ${anchor.lane}; --after must name an item in Lane ${targetLane}`);
    }
    targetOrder = anchor.order + 1;
  }

  const prereqs = (options.prereqs ?? '')
    .split(',')
    .map((prereq) => prereq.trim())
    .filter((prereq) => prereq.length > 0)
    .map((prereq) => prereq.toUpperCase());
  const { memberProjects, releasePrereqs } = itemListsFromFlags(options);
  const additions: NewOrderBookItem[] = issueIds.map((issue, index) => ({
    issue: issue.toUpperCase(),
    lane: targetLane,
    order: targetOrder + index,
    prereqs,
    reVerify: options.reverify ?? false,
    ...(options.planAtPickup ? { planAtPickup: true } : {}),
    ...(memberProjects?.length ? { memberProjects } : {}),
    ...(releasePrereqs?.length ? { releasePrereqs } : {}),
  }));
  // PAN-6944: refuse bad member and release lists, and release cycles, before anything is written.
  for (const item of additions) assertOrderItemLists(normalizeOrderIssueId(panDir, item.issue).toUpperCase(), item);
  assertNoReleaseCycle(proposedBook(panDir, book, additions), listBooks(panDir));
  let updated = await addItems(panDir, bookId, additions, actor);
  if (options.after) {
    for (const [index, issue] of issueIds.entries()) {
      updated = await moveItem(panDir, bookId, issue, targetLane, targetOrder + index);
    }
  }
  await commitOrders(resolved, `chore(orders): add ${issueIds.join(', ')} to ${bookId}`);
  return updated;
}

export async function runOrdersRemove(
  bookId: string,
  issueId: string,
  deps: OrdersCommandDeps = {},
): Promise<OrderBook> {
  const resolved = resolveOrdersProject(deps);
  const { panDir } = resolved;
  const book = await removeItem(panDir, bookId, issueId);
  await commitOrders(resolved, `chore(orders): remove ${issueId.toUpperCase()} from ${bookId}`);
  return book;
}

export async function runOrdersMove(
  bookId: string,
  issueId: string,
  options: OrdersMoveOptions,
  deps: OrdersCommandDeps = {},
): Promise<OrderBook> {
  const resolved = resolveOrdersProject(deps);
  const { panDir } = resolved;
  const book = await requireBook(panDir, bookId);
  const item = book.items.find((candidate) => candidate.issue.toUpperCase() === issueId.toUpperCase());
  if (!item) throw new Error(`Issue ${issueId.toUpperCase()} is not in order book ${bookId}`);
  if (options.lane === undefined && options.order === undefined) {
    throw new Error('--lane or --order is required');
  }
  const moved = await moveItem(
    panDir,
    bookId,
    issueId,
    options.lane ?? item.lane,
    options.order ?? item.order,
  );
  await commitOrders(resolved, `chore(orders): move ${issueId.toUpperCase()} in ${bookId}`);
  return moved;
}

export async function runOrdersStart(bookId: string, deps: OrdersCommandDeps = {}): Promise<FlywheelRunResult> {
  const resolved = resolveOrdersProject(deps);
  await requireBook(resolved.panDir, bookId);
  const result = await (deps.startOrderBook ?? ((id: string) => defaultStartOrderBook(id, resolved.projectConfig)))(bookId);
  // PAN-6057: warn-only pre-flight for the providers the Flywheel routes to; a failure prints nothing.
  const headroom = await (deps.headroomWarnings ?? (() => cliHeadroomWarnings('flywheel')))().catch(() => []);
  for (const line of headroom) console.log(chalk.yellow(line));
  return result;
}

export async function runOrdersQueue(bookId: string, deps: OrdersCommandDeps = {}): Promise<OrderBook> {
  const resolved = resolveOrdersProject(deps);
  const { panDir } = resolved;
  const book = await requireBook(panDir, bookId);
  if (book.status !== 'draft') throw new Error(`Order book ${bookId} must be draft before it can be queued`);
  const queued = await setStatus(panDir, bookId, 'ready');
  await commitOrders(resolved, `chore(orders): queue order book ${bookId}`);
  return queued;
}

export async function runOrdersUnqueue(bookId: string, deps: OrdersCommandDeps = {}): Promise<OrderBook> {
  const resolved = resolveOrdersProject(deps);
  const { panDir } = resolved;
  const book = await requireBook(panDir, bookId);
  if (book.status !== 'ready') throw new Error(`Order book ${bookId} must be queued before it can be moved back to draft`);
  const draft = await setStatus(panDir, bookId, 'draft');
  await commitOrders(resolved, `chore(orders): unqueue order book ${bookId}`);
  return draft;
}

export async function runOrdersArchive(bookId: string, deps: OrdersCommandDeps = {}): Promise<OrderBook> {
  const resolved = resolveOrdersProject(deps);
  const { panDir } = resolved;
  const book = await requireBook(panDir, bookId);
  if (book.status !== 'draft' && book.status !== 'ready') {
    throw new Error(`Order book ${bookId} must be draft or queued before it can be archived`);
  }
  const archived = await setStatus(panDir, bookId, 'complete');
  await commitOrders(resolved, `chore(orders): archive order book ${bookId}`);
  return archived;
}

export async function runOrdersUnarchive(bookId: string, deps: OrdersCommandDeps = {}): Promise<OrderBook> {
  const resolved = resolveOrdersProject(deps);
  const { panDir } = resolved;
  const book = await requireBook(panDir, bookId);
  if (book.status !== 'complete') throw new Error(`Order book ${bookId} must be archived before it can be restored`);
  assertRestorable(panDir, book);
  const restored = await setStatus(panDir, bookId, 'draft');
  await commitOrders(resolved, `chore(orders): unarchive order book ${bookId}`);
  return restored;
}

export function createOrdersCommand(): Command {
  const orders = new Command('orders')
    .description('Create and manage Flywheel order books');

  orders
    .command('create <name>')
    .description('Create a draft order book')
    .option('--project <key>', 'Resolve the order book in another registered project')
    .action((name: string, options: { project?: string }) => commandAction(async () => {
      console.log(formatBook(await runOrdersCreate(name, { projectKey: options.project })));
    }));

  orders
    .command('list')
    .description('List order books')
    .option('--project <key>', 'Resolve the order book in another registered project')
    .option('--json', 'Print the books as JSON')
    .action((options: { project?: string; json?: boolean }) => commandAction(async () => {
      // Prefer the running dashboard's phases (it backfills the issue cache); fall back
      // to a local derivation, which starts the shared issue cache only then.
      const { books, phases } = await runOrdersListPreferServer({ projectKey: options.project });
      console.log(options.json ? JSON.stringify(books, null, 2) : formatBookList(books, phases));
      // Starting the issue service schedules background refresh work that would keep this
      // one-shot read alive for seconds after the list is printed.
      await exitCli(0);
    }));

  orders
    .command('show <id>')
    .description('Show an order book')
    .option('--project <key>', 'Resolve the order book in another registered project')
    .option('--json', 'Print only the JSON, without the lines about what is left to do')
    .action((id: string, options: { project?: string; json?: boolean }) => commandAction(async () => {
      console.log(formatBook(await runOrdersShow(id, { projectKey: options.project })));
      // PAN-7627: stdout stays pure JSON, because agents parse it.
      if (options.json) return;
      for (const line of await runOrdersWorkLines(id, { projectKey: options.project })) console.error(line);
    }));

  orders
    .command('add <id> <issues...>')
    .description('Add issues to an order book')
    .option('--lane <lane>', 'Target lane: A or B', parseLane, 'A')
    .option('--after <issue>', 'Insert after an issue in the target lane')
    .option('--reverify', 'Require PRD re-verification before pickup')
    .option('--prereqs <issues>', 'Comma-separated issues that must land first')
    .option('--plan-at-pickup', 'Write the plan when the issue starts')
    .option('--wait-for-release <project:issue:tag>', 'Wait until an exact tag in another project contains that issue\'s merge (repeatable)', collectValues)
    .option('--member-project <key>', 'Attach a registered member project at pickup (repeatable)', collectValues)
    .option('--project <key>', 'Resolve the order book in another registered project')
    .action((id: string, issues: string[], options: OrdersAddOptions) => commandAction(async () => {
      console.log(formatBook(await runOrdersAdd(id, issues, options, { projectKey: options.project })));
      const lines = await runOrdersAddWarnings(id, issues, { projectKey: options.project });
      for (const line of lines) console.error(chalk.yellow(line));
    }));

  orders
    .command('remove <id> <issue>')
    .description('Remove an issue from an order book')
    .option('--project <key>', 'Resolve the order book in another registered project')
    .action((id: string, issue: string, options: { project?: string }) => commandAction(async () => {
      console.log(formatBook(await runOrdersRemove(id, issue, { projectKey: options.project })));
    }));

  orders
    .command('move <id> <issue>')
    .description('Move an issue within or between lanes')
    .option('--lane <lane>', 'Target lane: A or B', parseLane)
    .option('--order <n>', 'One-based position in the target lane', parsePositiveInteger)
    .option('--project <key>', 'Resolve the order book in another registered project')
    .action((id: string, issue: string, options: OrdersMoveOptions) => commandAction(async () => {
      console.log(formatBook(await runOrdersMove(id, issue, options, { projectKey: options.project })));
    }));

  orders
    .command('queue <id>')
    .description('Mark a draft order book ready for dispatch')
    .option('--project <key>', 'Resolve the order book in another registered project')
    .action((id: string, options: { project?: string }) => commandAction(async () => {
      console.log(formatBook(await runOrdersQueue(id, { projectKey: options.project })));
    }));

  orders
    .command('unqueue <id>')
    .description('Move a queued order book back to draft')
    .option('--project <key>', 'Resolve the order book in another registered project')
    .action((id: string, options: { project?: string }) => commandAction(async () => {
      console.log(formatBook(await runOrdersUnqueue(id, { projectKey: options.project })));
    }));

  orders
    .command('archive <id>')
    .description('Archive an order book and free its issues')
    .option('--project <key>', 'Resolve the order book in another registered project')
    .action((id: string, options: { project?: string }) => commandAction(async () => {
      console.log(formatBook(await runOrdersArchive(id, { projectKey: options.project })));
    }));

  orders
    .command('unarchive <id>')
    .description('Restore an archived order book as a draft')
    .option('--project <key>', 'Resolve the order book in another registered project')
    .action((id: string, options: { project?: string }) => commandAction(async () => {
      console.log(formatBook(await runOrdersUnarchive(id, { projectKey: options.project })));
    }));

  orders
    .command('start <id>')
    .description('Start a Flywheel run bound to an order book')
    .option('--project <key>', 'Resolve the order book in another registered project')
    .action((id: string, options: { project?: string }) => commandAction(async () => {
      const result = await runOrdersStart(id, { projectKey: options.project });
      if (result.delivered === 'running-conversation') {
        console.log(`Flywheel already running; sent order book ${id} to conversation ${result.runId}`);
        return;
      }
      console.log(`Flywheel started: ${result.runId}`);
      console.log(`Order book: ${id}`);
    }));

  registerOrdersEditCommands(orders);
  registerOrdersAddEpicCommand(orders);

  return orders;
}
