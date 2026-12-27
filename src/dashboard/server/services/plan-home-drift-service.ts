/**
 * Plan homes whose planning files no longer reach their upstream, and the repair (PAN-7324).
 *
 * The first look is 3 minutes after the primary dashboard starts, the next one 10 minutes after a look ends. A look reads
 * local refs only (`plan-home-drift.ts`). What it found stands in memory, because git holds the truth; "Needs you" shows one
 * item per plan home. A look that fails keeps what the last one found, because it is no evidence that the drift is over.
 *
 * The repair runs only for a person (`routes/plan-homes.ts`): `pushPlanArtifacts` with `byPerson`, which combines both sides
 * by content, keeps the old tip, and never forces. Two at once for one plan home are one repair. The look right after it
 * takes the item away, or leaves it with the new reason.
 */
import { resolve } from 'node:path';
import type { PlanHomeDrift, PlanHomeDriftSnapshot, PlanHomeRepairResult } from '@overdeck/contracts';

import { pushPlanArtifacts } from '../../../lib/overdeck/plan-artifact-commit.js';
import { surfacePlanArtifactPush } from '../../../lib/overdeck/plan-artifact-push-report.js';
import { readPlanHomeDrift } from '../../../lib/overdeck/plan-home-drift.js';
import { decideProjectArtifactCommit } from '../../../lib/overdeck/project-artifact-policy.js';
import { resolvePlanHome } from '../../../lib/pan-dir/paths.js';
import { listProjectsSync, type ProjectConfig } from '../../../lib/projects.js';

export const PLAN_HOME_FIRST_LOOK_MS = 3 * 60_000;
export const PLAN_HOME_LOOK_EVERY_MS = 10 * 60_000;

interface PlanHome {
  project: string;
  config: ProjectConfig;
}

const drifts = new Map<string, PlanHomeDrift>();
/** The newest look at each plan home. An older one that ends later says nothing. */
const newestLook = new Map<string, symbol>();
const repairs = new Map<string, Promise<PlanHomeRepairResult>>();
let timer: ReturnType<typeof setTimeout> | null = null;
let started = false;

/** Each plan home once, by path: two projects can share one, and the first registered names it. */
function planHomes(): Map<string, PlanHome> {
  const homes = new Map<string, PlanHome>();
  for (const { key, config } of listProjectsSync()) {
    const path = resolve(resolvePlanHome(config.path));
    if (!homes.has(path)) homes.set(path, { project: key, config });
  }
  return homes;
}

async function lookAt(path: string, { project, config }: PlanHome): Promise<void> {
  const look = Symbol(path);
  newestLook.set(path, look);
  try {
    const drift = await readPlanHomeDrift(path, config);
    if (newestLook.get(path) !== look) return;
    if (drift) drifts.set(path, { project, name: config.name, ...drift });
    else drifts.delete(path);
  } catch (error) {
    console.warn(`[plan-home-drift] could not look at ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** One look at every plan home, one after the other. */
export async function lookAtPlanHomes(): Promise<void> {
  const homes = planHomes();
  for (const path of drifts.keys()) if (!homes.has(path)) drifts.delete(path);
  for (const [path, home] of homes) await lookAt(path, home);
}

export function planHomeDriftSnapshot(): PlanHomeDriftSnapshot {
  return { homes: [...drifts.values()] };
}

/** Null for a project nobody registered. */
export async function repairPlanHome(project: string): Promise<PlanHomeRepairResult | null> {
  const config = listProjectsSync().find(({ key }) => key === project)?.config;
  if (!config) return null;
  const path = resolve(resolvePlanHome(config.path));
  const running = repairs.get(path);
  if (running) return running;
  const repair = push(path, config).finally(() => repairs.delete(path));
  repairs.set(path, repair);
  return repair;
}

const NOT_SAVED = 'this project keeps its planning files on this computer';

async function push(path: string, config: ProjectConfig): Promise<PlanHomeRepairResult> {
  const decision = await decideProjectArtifactCommit(path, { project: config });
  if (!decision.commit) return { repaired: false, why: NOT_SAVED, details: decision.reason };
  if (!decision.upstream) return { repaired: false, why: NOT_SAVED, details: `${decision.branch} has no upstream` };
  const result = await pushPlanArtifacts(path, { byPerson: true });
  await lookAt(path, planHomes().get(path)!);
  if (!result.pushed && !result.skipped) return { repaired: false, why: result.plain ?? null, details: result.reason };
  // What a person should still look at. The card goes away soon, so it is also filed in Activity.
  const more = await surfacePlanArtifactPush(result, { planHome: path, command: 'Repair' });
  return { repaired: true, why: null, details: more ? [more.message, more.details].filter(Boolean).join('\n') : null };
}

function schedule(delayMs: number): void {
  timer = setTimeout(() => {
    void lookAtPlanHomes()
      .catch((error: unknown) => console.warn(`[plan-home-drift] look failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { if (started) schedule(PLAN_HOME_LOOK_EVERY_MS); });
  }, delayMs);
  timer.unref?.();
}

/** Idempotent. main.ts starts it in the primary dashboard only. */
export function startPlanHomeDriftService(): void {
  if (started) return;
  started = true;
  schedule(PLAN_HOME_FIRST_LOOK_MS);
}

export function stopPlanHomeDriftService(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  started = false;
  drifts.clear();
  newestLook.clear();
}
