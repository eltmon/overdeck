/**
 * PAN-5598: project resolution, the write-door commit/push helper, and the
 * command-error wrapper shared by orders.ts and orders-edit.ts. Kept apart
 * from both so neither file imports the other (a circular import the
 * lint:circular guard refuses).
 */
import type { OrderBook, OrderBookItem } from '@overdeck/contracts';
import chalk from 'chalk';
import { dirname, join } from 'node:path';

import { getBookAsync } from '../../lib/orders/resolver.js';
import { parseReleasePrereq } from '../../lib/orders/validate.js';
import type { OrderBookPhaseView } from '../../lib/orders/phase.js';
import type { OrderIssueLookup } from '../../lib/orders/types.js';
import { commitPlanArtifacts, pushPlanArtifacts } from '../../lib/overdeck/plan-artifact-commit.js';
import { surfacePlanArtifactPush } from '../../lib/overdeck/plan-artifact-push-report.js';
import { committedMessage, decideProjectArtifactCommit, keptLocalMessage } from '../../lib/overdeck/project-artifact-policy.js';
import { getProjectPanPaths } from '../../lib/pan-dir/paths.js';
import { findProjectByPath, getProjectSync, resolveProjectPath, type ProjectConfig } from '../../lib/projects.js';
import type { FlywheelRunResult } from './flywheel.js';

export interface ServerOrdersListing {
  bookIds: string[];
  phases: Map<string, OrderBookPhaseView>;
}

export interface OrdersCommandDeps {
  cwd?: string;
  panDir?: string;
  projectKey?: string;
  now?: () => Date;
  actor?: string;
  startOrderBook?: (bookId: string) => Promise<FlywheelRunResult>;
  issueLookup?: OrderIssueLookup;
  /** Test seam over `fetchDashboardOrderPhases` (PAN-5599 D6). */
  fetchServerPhases?: (projectKey: string | undefined) => Promise<ServerOrdersListing | null>;
  /** PAN-6057: near-limit lines printed after `pan orders start`; default reads the dashboard. */
  headroomWarnings?: () => Promise<string[]>;
}

export interface OrdersProjectResolution {
  /** `<planHome>/.pan` — order books are project-level artifacts in the plan home. */
  panDir: string;
  projectConfig?: ProjectConfig;
}

export function resolveOrdersProject(deps: OrdersCommandDeps = {}): OrdersProjectResolution {
  if (deps.panDir) return { panDir: deps.panDir };
  if (deps.projectKey !== undefined) {
    const project = getProjectSync(deps.projectKey);
    if (!project) throw new Error(`Unknown project: ${deps.projectKey}`);
    return { panDir: getProjectPanPaths(resolveProjectPath(project)).panDir, projectConfig: project };
  }
  const cwd = deps.cwd ?? process.cwd();
  const project = findProjectByPath(cwd);
  if (!project) throw new Error(`No configured project contains ${cwd}`);
  return { panDir: getProjectPanPaths(resolveProjectPath(project)).panDir, projectConfig: project };
}

export function panDirFor(deps: OrdersCommandDeps = {}): string {
  return resolveOrdersProject(deps).panDir;
}

/**
 * Order books live in `<planHome>/.pan/orders/`, and the verb that writes one
 * commits and pushes it (PAN-3917: no daemon commits .pan/ behind your back)
 * only when `decideProjectArtifactCommit` allows it (PAN-6945); otherwise the
 * write stays local and the reason goes to stderr. The project the verb
 * resolved decides, not whichever project is registered at the plan home
 * (PAN-6961); an undefined `projectConfig` keeps the policy's path lookup.
 */
export async function commitOrders({ panDir, projectConfig }: OrdersProjectResolution, subject: string): Promise<void> {
  const planHome = dirname(panDir);
  const ordersDir = join(panDir, 'orders');
  const decision = await decideProjectArtifactCommit(planHome, { project: projectConfig });
  if (!decision.commit) {
    console.error(chalk.yellow(keptLocalMessage('Order book', ordersDir, decision)));
    return;
  }
  const commit = await commitPlanArtifacts({ cwd: planHome, paths: [ordersDir], message: subject });
  if (!commit.committed && commit.reason !== 'nothing to commit') {
    console.error(chalk.yellow(`⚠ Could not commit the order book: ${commit.reason}`));
    return;
  }
  const push = await pushPlanArtifacts(planHome);
  const description = await surfacePlanArtifactPush(push, { planHome, command: 'pan orders' });
  if (commit.committed) {
    console.error(committedMessage('Order book', decision.branch, push.pushed ? push.sha : commit.sha, push.pushed ? decision.upstream : undefined));
  }
  if (description) console.error(chalk.yellow(`⚠ Order book push: ${description.message}`));
}

export async function requireBook(panDir: string, bookId: string): Promise<OrderBook> {
  const book = await getBookAsync(panDir, bookId);
  if (!book) throw new Error(`Order book not found: ${bookId}`);
  return book;
}

export function formatBook(book: OrderBook): string {
  return JSON.stringify(book, null, 2);
}

export async function commandAction(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    console.error(chalk.red(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}

/** Commander's collector for a repeatable flag. It has no default, so an omitted flag stays undefined. */
export function collectValues(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

export interface ItemListFlags {
  memberProject?: string[];
  waitForRelease?: string[];
}

/**
 * PAN-6944: the item lists named by `--member-project` and `--wait-for-release`. An omitted flag
 * gives no key (keep the stored list); a flag given only as `""` gives `[]` (clear the list).
 */
export function itemListsFromFlags(options: ItemListFlags): Pick<OrderBookItem, 'memberProjects' | 'releasePrereqs'> {
  const values = (raw?: string[]) => raw?.map((value) => value.trim()).filter((value) => value.length > 0);
  const members = values(options.memberProject);
  const releases = values(options.waitForRelease)?.map(parseReleasePrereq);
  return {
    ...(members ? { memberProjects: members } : {}),
    ...(releases ? { releasePrereqs: releases } : {}),
  };
}
