/**
 * PAN-6398 FR-5: `pan orders add-epic <epic>` builds an order book from an
 * epic's children in build order.
 *
 * The planning needs the dashboard's shared issue service, so the CLI calls
 * `POST /api/orders/from-epic?project=<key>` and prints its preview. After a
 * real write it commits the orders directory (D-11). It always names the
 * project (D-18) and commits the directory the route wrote, which is under
 * `project.path`, not the `issue_routing` path the other verbs use (PAN-7005).
 */
import type { Command } from 'commander';

import { dashboardFetch } from '../../lib/dashboard-client/agent-credential.js';
import { getProjectPanPaths } from '../../lib/pan-dir/paths.js';
import { getProjectSync, listProjectsSync } from '../../lib/projects.js';
import { exitCli } from '../exit.js';
import { commandAction, commitOrders, type OrdersProjectResolution, resolveOrdersProject } from './orders-shared.js';

/** The request deadline; an AbortController with setTimeout, never AbortSignal.timeout, so tests can drive it. */
export const ADD_EPIC_TIMEOUT_MS = 30_000;

export interface OrdersAddEpicOptions {
  book?: string;
  name?: string;
  dryRun?: boolean;
  project?: string;
  json?: boolean;
}

export interface OrdersAddEpicDeps {
  fetch?: (path: string, init: RequestInit) => Promise<Response>;
  /** The registered project key; defaults to D-18's resolution. */
  projectKey?: (options: OrdersAddEpicOptions) => string;
  commit?: (projectKey: string, subject: string) => Promise<void>;
}

export interface EpicBookPreviewBody {
  epic: string;
  epicTitle: string | null;
  hasChildren: boolean;
  target: { kind: 'new'; name: string } | { kind: 'existing'; bookId: string; name: string };
  items: Array<{ issue: string; title: string | null; position: number; prereqs: Array<{ label: string }> }>;
  external: Array<{ issue: string; neededBy: string[] }>;
  skipped: Array<{ sentence: string }>;
  laneAConcurrency: number;
  written: boolean;
  bookId: string | null;
}

/** D-18: `--project`, else the registered project that holds the cwd. */
export function resolveAddEpicProjectKey(options: OrdersAddEpicOptions, cwd: string = process.cwd()): string {
  if (options.project) {
    resolveOrdersProject({ projectKey: options.project });
    return options.project;
  }
  let path: string | undefined;
  try {
    path = resolveOrdersProject({ cwd }).projectConfig?.path;
  } catch {
    path = undefined;
  }
  const key = path === undefined ? undefined : listProjectsSync().find((entry) => entry.config.path === path)?.key;
  if (!key) throw new Error(`No registered project contains ${cwd}; pass --project <key>.`);
  return key;
}

/** The project, and the plan directory `resolveOrdersStateRoot` (routes/orders.ts) writes for this key. */
function routeResolution(projectKey: string): OrdersProjectResolution {
  const project = getProjectSync(projectKey);
  if (!project) throw new Error(`Unknown project: ${projectKey}`);
  return { panDir: getProjectPanPaths(project.path).panDir, projectConfig: project };
}

export function formatEpicBookPreview(body: EpicBookPreviewBody): string {
  const lines: string[] = [];
  const source = body.epicTitle ? `${body.epic} (${body.epicTitle})` : body.epic;
  const target = body.target.kind === 'new'
    ? `new draft book "${body.target.name}"`
    : `book ${body.target.bookId} "${body.target.name}"`;
  lines.push(`Order book from ${source} -> ${target}`);
  if (!body.hasChildren) lines.push(`${body.epic} has no child issues in the backlog sequence.`);
  for (const item of body.items) {
    lines.push(`  ${item.position}. ${item.issue}  ${item.title ?? ''}`.trimEnd());
    for (const prereq of item.prereqs) lines.push(`       after ${prereq.label}`);
  }
  if (body.external.length > 0) {
    lines.push('Prerequisites outside this book:');
    for (const entry of body.external) lines.push(`  ${entry.issue}  needed by ${entry.neededBy.join(', ')}`);
  }
  if (body.skipped.length > 0) {
    lines.push('Skipped:');
    for (const entry of body.skipped) lines.push(`  ${entry.sentence}`);
  }
  const bookId = body.bookId ?? '<new book>';
  lines.push(`Parallel limit: ${body.laneAConcurrency}. Raise it with pan orders set ${bookId} --parallel <n>.`);
  lines.push(body.written
    ? `Added ${body.items.length} issues to ${bookId} in the parallel lane.`
    : 'Dry run: nothing was written.');
  return lines.join('\n');
}

export async function runOrdersAddEpic(epic: string, options: OrdersAddEpicOptions, deps: OrdersAddEpicDeps = {}): Promise<void> {
  const key = (deps.projectKey ?? resolveAddEpicProjectKey)(options);
  const request = {
    epic,
    ...(options.book ? { bookId: options.book } : {}),
    ...(options.name ? { name: options.name } : {}),
    dryRun: options.dryRun === true,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ADD_EPIC_TIMEOUT_MS);
  let response: Response;
  let body: unknown;
  try {
    response = await (deps.fetch ?? dashboardFetch)(`/api/orders/from-epic?project=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      signal: controller.signal,
    });
  } catch {
    clearTimeout(timer);
    console.error('The dashboard is not running; start it with `pan up`.');
    return exitCli(1);
  }
  try {
    body = await response.json();
  } catch {
    body = undefined;
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const error = (body as { error?: unknown } | null | undefined)?.error;
    console.error(`Could not build the order book: ${typeof error === 'string' ? error : `HTTP ${response.status}`}`);
    return exitCli(1);
  }
  const preview = body as EpicBookPreviewBody;
  console.log(options.json ? JSON.stringify(preview, null, 2) : formatEpicBookPreview(preview));
  if (preview.written && preview.bookId) {
    const subject = `chore(orders): add epic ${preview.epic} to ${preview.bookId}`;
    await (deps.commit ?? ((projectKey, message) => commitOrders(routeResolution(projectKey), message)))(key, subject);
  }
}

export function registerOrdersAddEpicCommand(orders: Command): void {
  orders
    .command('add-epic <epic>')
    .description('Build an order book from an epic\'s children in build order (dependencies and shared conflict zones become prerequisites)')
    .option('--book <id>', 'Add to this existing order book instead of creating a new draft book')
    .option('--name <name>', 'Name of the new draft book (default: the epic\'s title)')
    .option('--dry-run', 'Show the preview and write nothing')
    .option('--project <key>', 'Build the book in another registered project')
    .option('--json', 'Print the preview as JSON')
    .action((epic: string, options: OrdersAddEpicOptions) => commandAction(async () => {
      await runOrdersAddEpic(epic.toUpperCase(), options);
    }));
}
