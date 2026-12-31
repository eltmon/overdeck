/**
 * PAN-5598 WI-7/WI-8/WI-9: the `pan orders` verbs beyond create/list/show/
 * add/remove/move/queue/start, in a separate file so this branch and
 * PAN-5597 do not edit the same lines of orders.ts. Imports the shared
 * helpers from orders-shared.ts, not orders.ts, so orders.ts (which imports
 * registerOrdersEditCommands from here) and this file never form a cycle.
 */
import type { OrderBook, ReleasePrereq } from '@overdeck/contracts';
import { Command, InvalidArgumentError } from 'commander';

import type { SequenceNode } from '../../lib/backlog/types.js';
import { getAgentState } from '../../lib/agents/agent-state-read.js';
import { blockerClauses, type BlockerLanding } from '../../lib/orders/blocker-landing.js';
import { addedIssueWarnings } from '../../lib/orders/issue-sources.js';
import { previewBrief } from '../../lib/orders/brief.js';
import { listBooks, normalizeOrderIssueId } from '../../lib/orders/resolver.js';
import type { OrderBookFinding } from '../../lib/orders/types.js';
import { assertNoReleaseCycle, assertOrderItemLists, proposedBook } from '../../lib/orders/validate.js';
import { renameBook, setItemRequirements, setSettings } from '../../lib/orders/writer.js';
import { findProjectByPath, listProjectsSync } from '../../lib/projects.js';
import { callDashboard, errorText, isDashboardUnreachable } from './dashboard-call.js';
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
} from './orders-shared.js';

interface OrdersSetOptions {
  parallel?: number;
  brief?: string | false;
  /** PAN-6517: merged into the book's existing budget. */
  maxUsd?: number;
  maxMinutes?: number;
  maxRetries?: number;
  /** `false` with --no-budget: remove the budget. Commander defaults it to `true`. */
  budget?: boolean;
  project?: string;
}

interface OrdersPostureOptions {
  reason?: string;
  project?: string;
}

interface OrdersItemOptions extends ItemListFlags {
  prereqs?: string;
  reverify?: boolean;
  planAtPickup?: boolean;
  project?: string;
}

/** `check`'s dashboard caller is injected so tests need no running server. */
export interface OrdersCheckDeps extends OrdersCommandDeps {
  callDashboard?: typeof callDashboard;
}

function parseParallel(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 8) throw new InvalidArgumentError('must be an integer from 1 to 8');
  return parsed;
}

function parseMaxUsd(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new InvalidArgumentError('must be a number greater than 0');
  return parsed;
}

function parseMaxMinutes(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new InvalidArgumentError('must be an integer greater than 0');
  return parsed;
}

function parseMaxRetries(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new InvalidArgumentError('must be an integer of at least 0');
  return parsed;
}

function parseCandidatesLimit(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) throw new InvalidArgumentError('must be an integer from 1 to 100');
  return parsed;
}

export async function runOrdersRename(bookId: string, name: string, deps: OrdersCommandDeps = {}): Promise<OrderBook> {
  const resolved = resolveOrdersProject(deps);
  const { panDir } = resolved;
  const book = await renameBook(panDir, bookId, name);
  await commitOrders(resolved, `chore(orders): rename order book ${bookId}`);
  return book;
}

export async function runOrdersSet(bookId: string, options: OrdersSetOptions, deps: OrdersCommandDeps = {}): Promise<OrderBook> {
  const budgetFlags = { max_usd: options.maxUsd, max_minutes: options.maxMinutes, max_retries: options.maxRetries };
  const setsBudget = Object.values(budgetFlags).some((value) => value !== undefined);
  const removesBudget = options.budget === false;
  if (options.parallel === undefined && options.brief === undefined && !setsBudget && !removesBudget) {
    throw new Error('--parallel, --brief, --no-brief, --max-usd, --max-minutes, --max-retries or --no-budget is required');
  }
  if (setsBudget && removesBudget) throw new Error('--no-budget cannot be combined with --max-usd, --max-minutes or --max-retries');
  if (options.parallel !== undefined && (!Number.isInteger(options.parallel) || options.parallel < 1 || options.parallel > 8)) {
    throw new Error('--parallel must be an integer from 1 to 8');
  }
  if (typeof options.brief === 'string' && !options.brief.endsWith('.md')) {
    throw new Error('--brief must be a .md path');
  }
  const resolved = resolveOrdersProject(deps);
  const { panDir } = resolved;
  const patch: Partial<OrderBook['settings']> = {};
  if (options.parallel !== undefined) patch.laneAConcurrency = options.parallel;
  if (options.brief !== undefined) patch.briefOverlay = options.brief === false ? '' : options.brief;
  if (removesBudget) patch.budget = undefined;
  if (setsBudget) {
    const current = (await requireBook(panDir, bookId)).settings.budget ?? {};
    const merged = { ...current };
    for (const [field, value] of Object.entries(budgetFlags)) if (value !== undefined) merged[field as keyof typeof merged] = value;
    patch.budget = merged;
  }
  const book = await setSettings(panDir, bookId, patch);
  await commitOrders(resolved, `chore(orders): update settings of ${bookId}`);
  return book;
}

async function runOrdersPosture(
  bookId: string,
  posture: 'open' | 'drain',
  defaultReason: string,
  options: OrdersPostureOptions,
  deps: OrdersCommandDeps,
  subject: string,
): Promise<OrderBook> {
  const resolved = resolveOrdersProject(deps);
  const { panDir } = resolved;
  const postureSetAt = (deps.now ?? (() => new Date()))().toISOString();
  const book = await setSettings(panDir, bookId, {
    posture,
    postureReason: options.reason ?? defaultReason,
    postureSetAt,
    postureSetBy: 'cli',
  });
  await commitOrders(resolved, subject);
  return book;
}

export async function runOrdersPause(bookId: string, options: OrdersPostureOptions, deps: OrdersCommandDeps = {}): Promise<OrderBook> {
  return runOrdersPosture(bookId, 'drain', 'Operator paused new pickup.', options, deps, `chore(orders): pause pickup for ${bookId}`);
}

export async function runOrdersResume(bookId: string, options: OrdersPostureOptions, deps: OrdersCommandDeps = {}): Promise<OrderBook> {
  return runOrdersPosture(bookId, 'open', 'Operator reopened pickup.', options, deps, `chore(orders): resume pickup for ${bookId}`);
}

export async function runOrdersItem(
  bookId: string,
  issueId: string,
  options: OrdersItemOptions,
  deps: OrdersCommandDeps = {},
): Promise<OrderBook> {
  const lists = itemListsFromFlags(options);
  if (
    options.prereqs === undefined && options.reverify === undefined && options.planAtPickup === undefined
    && lists.memberProjects === undefined && lists.releasePrereqs === undefined
  ) {
    throw new Error('--prereqs, --reverify, --no-reverify, --plan-at-pickup or --no-plan-at-pickup is required (or --member-project or --wait-for-release)');
  }
  const resolved = resolveOrdersProject(deps);
  const { panDir } = resolved;
  const requirements: {
    prereqs?: readonly string[];
    reVerify?: boolean;
    planAtPickup?: boolean;
    memberProjects?: readonly string[];
    releasePrereqs?: readonly ReleasePrereq[];
  } = { ...lists };
  if (options.prereqs !== undefined) {
    requirements.prereqs = options.prereqs
      .split(',')
      .map((prereq) => prereq.trim())
      .filter((prereq) => prereq.length > 0)
      .map((prereq) => prereq.toUpperCase());
  }
  if (options.reverify !== undefined) requirements.reVerify = options.reverify;
  if (options.planAtPickup !== undefined) requirements.planAtPickup = options.planAtPickup;
  // PAN-6944: only supplied lists are checked (stored ones stay readable); a
  // changed prerequisite or release list must not close a release cycle.
  const issue = normalizeOrderIssueId(panDir, issueId).toUpperCase();
  assertOrderItemLists(issue, lists);
  if (requirements.prereqs !== undefined || lists.releasePrereqs !== undefined) {
    const current = await requireBook(panDir, bookId);
    const stored = current.items.find((item) => item.issue.toUpperCase() === issue);
    if (stored) {
      assertNoReleaseCycle(proposedBook(panDir, current, [{
        issue,
        prereqs: requirements.prereqs ?? stored.prereqs,
        releasePrereqs: lists.releasePrereqs ?? stored.releasePrereqs,
      }]), listBooks(panDir));
    }
  }
  const book = await setItemRequirements(panDir, bookId, issueId, requirements);
  await commitOrders(resolved, `chore(orders): update ${issueId.toUpperCase()} in ${bookId}`);
  return book;
}

export async function runOrdersPreview(bookId: string, deps: OrdersCommandDeps = {}): Promise<string> {
  return previewBrief(await requireBook(panDirFor(deps), bookId));
}

/** D8: resolves the project key on the CLI side (the same rule as every other verb) and always sends it. */
function resolveCheckProjectKey(deps: OrdersCheckDeps): string {
  if (deps.projectKey !== undefined) return deps.projectKey;
  const cwd = deps.cwd ?? process.cwd();
  const project = findProjectByPath(cwd);
  const key = project ? listProjectsSync().find((entry) => entry.config.path === project.path)?.key : undefined;
  if (!key) throw new Error(`No configured project contains ${cwd}`);
  return key;
}

/** PAN-6935: the read route waits at most 3 s for tracker lookups, so 15 s means the dashboard is stuck. */
const ORDERS_CHECK_TIMEOUT_MS = 15_000;

/** One GET to the running dashboard, scoped to the project, that fails with a text a person can act on. */
async function readDashboard<T>(path: string, deps: OrdersCheckDeps, timeoutMs: number): Promise<T> {
  const projectKey = resolveCheckProjectKey(deps);
  const call = deps.callDashboard ?? callDashboard;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await call(
      `${path}${path.includes('?') ? '&' : '?'}project=${encodeURIComponent(projectKey)}`,
      { method: 'GET', signal: controller.signal },
    );
    if (!response.ok) throw new Error(await errorText(response));
    return await response.json() as T;
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`The dashboard did not answer within ${timeoutMs / 1000} seconds.`);
    if (isDashboardUnreachable(error)) throw new Error('The dashboard is not reachable. Start it with pan up, then retry.');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function runOrdersCheck(
  bookId: string,
  deps: OrdersCheckDeps = {},
): Promise<{ blocks: readonly OrderBookFinding[]; warns: readonly OrderBookFinding[]; closed: readonly string[] }> {
  const body = await readDashboard<{
    validation?: { blocks?: OrderBookFinding[]; warns?: OrderBookFinding[] };
    progress?: { items?: Array<{ issue: string; closed: boolean }> };
  }>(`/api/orders/${encodeURIComponent(bookId)}`, deps, ORDERS_CHECK_TIMEOUT_MS);
  const closed = (body.progress?.items ?? []).filter((item) => item.closed).map((item) => item.issue);
  return { blocks: body.validation?.blocks ?? [], warns: body.validation?.warns ?? [], closed };
}

/** What the dashboard says about the prerequisites of a book. An item the caller cannot read has no `prereqs`. */
interface PrerequisiteFacts {
  items?: Array<{ issue: string; prereqs?: string[] }>;
  progress?: { items?: Array<{ issue: string; closed?: boolean; parked?: boolean; terminal?: boolean; merged?: boolean }> };
  prerequisiteTerminal?: Record<string, boolean>;
  prerequisiteLandings?: Record<string, BlockerLanding>;
}

/** One line for each issue of the book that waits for another. One that started, as the start door judges it, does not wait. */
function waitLines(book: PrerequisiteFacts): string[] {
  const rows = new Map((book.progress?.items ?? []).map((row) => [row.issue.toUpperCase(), row]));
  const releases = (id: string): boolean => {
    const row = rows.get(id);
    return row?.terminal === true || row?.merged === true || book.prerequisiteTerminal?.[id] === true;
  };
  return (book.items ?? []).flatMap(({ issue, prereqs = [] }) => {
    const row = rows.get(issue.toUpperCase());
    const unmet = prereqs.map((prereq) => prereq.toUpperCase()).filter((id) => !releases(id));
    if (unmet.length === 0 || row?.closed || row?.parked || row?.merged || getAgentState(`agent-${issue.toLowerCase()}`)) return [];
    return [`${issue}: not startable yet: ${blockerClauses(unmet, book.prerequisiteLandings ?? {})}.`];
  });
}

/** `pan orders show` prints the book from its file, so it waits only this long for the words about it. */
const ORDERS_WORK_TIMEOUT_MS = 3_000;

/**
 * PAN-7627: what the order book page says about the book, one line per fact: what is left to do,
 * then each problem to fix, then each issue that waits for another (PAN-8314). Never throws: without a dashboard, one
 * line says that this is missing.
 */
export async function runOrdersWorkLines(bookId: string, deps: OrdersCheckDeps = {}): Promise<string[]> {
  try {
    const book = await readDashboard<PrerequisiteFacts & {
      work?: { sentence: string | null };
      validation?: { blocks?: OrderBookFinding[] };
    }>(`/api/orders/${encodeURIComponent(bookId)}`, deps, ORDERS_WORK_TIMEOUT_MS);
    const toFix = (book.validation?.blocks ?? []).map((block) => `To fix: ${block.issue} ${block.message}`);
    return [...(book.work?.sentence ? [book.work.sentence] : []), ...toFix, ...waitLines(book)];
  } catch {
    return ['The dashboard did not answer, so what is left to do is not shown.'];
  }
}

/** PAN-7627: asks the dashboard, because only it knows which backlog issues are open and which ones somebody works on. */
export async function runOrdersCandidates(
  limit: number,
  deps: OrdersCheckDeps = {},
): Promise<Array<SequenceNode & { position: number }>> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('--limit must be an integer from 1 to 100');
  const answer = await readDashboard<{ candidates?: Array<SequenceNode & { position: number }>; loading?: boolean }>(
    `/api/orders/backlog-candidates?limit=${limit}`, deps, ORDERS_CHECK_TIMEOUT_MS,
  );
  if (answer.loading) throw new Error('Overdeck is still loading the issues. Try again in a few seconds.');
  return answer.candidates ?? [];
}

/**
 * PAN-6923: the `WARN <issue> <message>` lines `pan orders add` prints to
 * stderr for the issues it just added — never throws. `runOrdersCheck` needs
 * the running dashboard; when it fails, one line says the check did not run.
 */
export async function runOrdersAddWarnings(
  bookId: string,
  issueIds: readonly string[],
  deps: OrdersCheckDeps = {},
): Promise<string[]> {
  try {
    const panDir = panDirFor(deps);
    const normalizedIds = issueIds.map((issue) => normalizeOrderIssueId(panDir, issue).toUpperCase());
    const { blocks, warns, closed } = await runOrdersCheck(bookId, deps);
    const findings = addedIssueWarnings({ blocks: [...blocks], warns: [...warns] }, normalizedIds, closed);
    return findings.map((finding) => `WARN ${finding.issue} ${finding.message}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const project = deps.projectKey === undefined ? '' : ` --project ${deps.projectKey}`;
    return [`Could not check the added issues: ${message.replace(/\.$/, '')}. Run pan orders check ${bookId}${project} later.`];
  }
}

export function registerOrdersEditCommands(orders: Command): void {
  orders
    .command('rename <id> <name>')
    .description('Rename an order book')
    .option('--project <key>', 'Resolve the order book in another registered project')
    .action((id: string, name: string, options: { project?: string }) => commandAction(async () => {
      console.log(formatBook(await runOrdersRename(id, name, { projectKey: options.project })));
    }));

  orders
    .command('set <id>')
    .description('Change an order book\'s parallel limit, extra instructions file or hard budget')
    .option('--parallel <n>', 'How many lane A issues run at once (1-8)', parseParallel)
    .option('--brief <path>', 'A repo-relative .md path added to every issue\'s kickoff brief')
    .option('--no-brief', 'Clear the extra instructions file')
    .option('--max-usd <n>', 'Hard spend limit for the running book, in US dollars (PAN-6517)', parseMaxUsd)
    .option('--max-minutes <n>', 'Hard elapsed-time limit for the running book, in minutes', parseMaxMinutes)
    .option('--max-retries <n>', 'Hard limit on work-agent retries across the book', parseMaxRetries)
    .option('--no-budget', 'Remove the book\'s hard budget')
    .option('--project <key>', 'Resolve the order book in another registered project')
    .action((id: string, options: OrdersSetOptions) => commandAction(async () => {
      console.log(formatBook(await runOrdersSet(id, options, { projectKey: options.project })));
    }));

  orders
    .command('pause <id>')
    .description('Pause new pickup for an order book')
    .option('--reason <text>', 'Why pickup is paused')
    .option('--project <key>', 'Resolve the order book in another registered project')
    .action((id: string, options: OrdersPostureOptions) => commandAction(async () => {
      console.log(formatBook(await runOrdersPause(id, options, { projectKey: options.project })));
    }));

  orders
    .command('resume <id>')
    .description('Resume pickup for an order book')
    .option('--reason <text>', 'Why pickup is resumed')
    .option('--project <key>', 'Resolve the order book in another registered project')
    .action((id: string, options: OrdersPostureOptions) => commandAction(async () => {
      console.log(formatBook(await runOrdersResume(id, options, { projectKey: options.project })));
    }));

  orders
    .command('item <id> <issue>')
    .description('Change an issue\'s prerequisites, re-verify or plan-at-pickup requirement, member projects or release waits')
    .option('--prereqs <issues>', 'Comma-separated issues that must land first; "" clears the list')
    .option('--reverify', 'Require PRD re-verification before pickup')
    .option('--no-reverify', 'Do not require PRD re-verification before pickup')
    .option('--plan-at-pickup', 'Write the plan when the issue starts')
    .option('--no-plan-at-pickup', 'Do not write the plan when the issue starts')
    .option('--wait-for-release <project:issue:tag>', 'Replace the release waits (repeatable; "" clears)', collectValues)
    .option('--member-project <key>', 'Replace the member projects (repeatable; "" clears)', collectValues)
    .option('--project <key>', 'Resolve the order book in another registered project')
    .action((id: string, issue: string, options: OrdersItemOptions) => commandAction(async () => {
      console.log(formatBook(await runOrdersItem(id, issue, options, { projectKey: options.project })));
    }));

  orders
    .command('preview <id>')
    .description('Print the brief the Flywheel receives for an order book')
    .option('--project <key>', 'Resolve the order book in another registered project')
    .action((id: string, options: { project?: string }) => commandAction(async () => {
      console.log(await runOrdersPreview(id, { projectKey: options.project }));
    }));

  orders
    .command('candidates')
    .description('List the top backlog issues that are in no order book')
    .option('--limit <n>', 'Max candidates to print (1-100); default 10', parseCandidatesLimit)
    .option('--project <key>', 'Resolve the backlog sequence in another registered project')
    .action((options: { limit?: number; project?: string }) => commandAction(async () => {
      const candidates = await runOrdersCandidates(options.limit ?? 10, { projectKey: options.project });
      if (candidates.length === 0) {
        console.log('No backlog candidates.');
        return;
      }
      for (const candidate of candidates) console.log(`${candidate.position}  ${candidate.issue}  ${candidate.why}`);
    }));

  orders
    .command('check <id>')
    .description('Print the problems that block an order book from starting')
    .option('--project <key>', 'Resolve the order book in another registered project')
    .action((id: string, options: { project?: string }) => commandAction(async () => {
      const { blocks, warns } = await runOrdersCheck(id, { projectKey: options.project });
      if (blocks.length === 0 && warns.length === 0) {
        console.log('No problems.');
      } else {
        for (const block of blocks) console.log(`BLOCK ${block.issue} ${block.message}`);
        for (const warn of warns) console.log(`WARN ${warn.issue} ${warn.message}`);
      }
      if (blocks.length > 0) process.exitCode = 1;
    }));
}
