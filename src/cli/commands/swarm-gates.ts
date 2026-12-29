import { existsSync } from 'node:fs';
import { join } from 'node:path';
import chalk from 'chalk';
import { Effect } from 'effect';
import { resolveProjectFromIssueSync } from '../../lib/projects.js';
import { refusedForOperatorPush } from './swarm-push-policy.js';
import { findSpecByIssue } from '../../lib/pan-dir/specs.js';
import { createWorkspace } from '../../lib/workspace-manager.js';
import { workspaceNeedsSetup } from '../../lib/workspace-manager/setup-marker.js';
import type { ProjectConfig } from '../../lib/workspace-config.js';
import type { XBriefDocument } from '../../lib/xbrief/types.js';
import { analyzeSwarmReadiness, type SwarmReadinessVerdict } from '../../lib/xbrief/swarm-readiness.js';
import { applyItemStatuses } from '../../lib/xbrief/io.js';
import { resolvePlanHome } from '../../lib/pan-dir/paths.js';
import { readItemStatusesAsync } from '../../lib/xbrief/continue-state.js';
import { readSwarmHold } from '../../lib/cloister/deacon-swarm-record.js';
import {
  classifyInFlightSlots,
  dispatchNextWave,
  getFailedMergeBlock,
  getFailedMergeBlocks,
  mergeReadySlots,
  type ClassifiedSwarmSlot,
} from '../../lib/cloister/deacon-swarm.js';
import { reconcileSlotState } from '../../lib/cloister/swarm-slot-reconcile.js';
import { printOwnershipIssues } from './ownership-report.js';

type ConsoleLike = Pick<typeof console, 'log' | 'error'>;

interface ResolvedProjectLike {
  projectName: string;
  projectPath: string;
}

export interface SwarmGateResult {
  ok: boolean;
  actions: string[];
  workspacePath?: string;
}

interface SwarmGateDeps {
  resolveProjectFromIssueSync: (issueId: string) => ResolvedProjectLike | null;
  findSpecByIssue: typeof findSpecByIssue;
  ensureWorkspace: (issueId: string, project: ResolvedProjectLike) => Promise<string>;
  analyzeSwarmReadiness: typeof analyzeSwarmReadiness;
  readSwarmHold: typeof readSwarmHold;
  reconcileSlotState: typeof reconcileSlotState;
  getFailedMergeBlocks: typeof getFailedMergeBlocks;
  console: ConsoleLike;
}

export interface SwarmDispatchOptions {
  json?: boolean;
}

export interface SwarmDispatchCommandDeps extends SwarmGateDeps {
  dispatchNextWave: typeof dispatchNextWave;
}

export interface SwarmMergeOptions {
  json?: boolean;
}

export interface SwarmMergeCommandDeps extends SwarmGateDeps {
  classifyInFlightSlots: (
    slots: Parameters<typeof classifyInFlightSlots>[0],
    workspacePath: string,
    issueId: string,
  ) => Promise<ClassifiedSwarmSlot[]>;
  getFailedMergeBlock: typeof getFailedMergeBlock;
  mergeReadySlots: typeof mergeReadySlots;
}

const baseDeps: SwarmGateDeps = {
  resolveProjectFromIssueSync,
  findSpecByIssue,
  ensureWorkspace: ensureFeatureWorkspace,
  analyzeSwarmReadiness,
  readSwarmHold,
  reconcileSlotState,
  getFailedMergeBlocks,
  console,
};

const defaultDispatchDeps: SwarmDispatchCommandDeps = {
  ...baseDeps,
  dispatchNextWave,
};

const defaultMergeDeps: SwarmMergeCommandDeps = {
  ...baseDeps,
  classifyInFlightSlots: (slots, workspacePath, issueId) => classifyInFlightSlots(slots, undefined, {
    workspacePath,
    issueId,
  }),
  getFailedMergeBlock,
  mergeReadySlots,
};

export async function swarmDispatchCommand(
  issueId: string,
  options: SwarmDispatchOptions = {},
  deps: SwarmDispatchCommandDeps = defaultDispatchDeps,
): Promise<SwarmGateResult> {
  const issue = issueId.toUpperCase();
  if (refusedForOperatorPush(issue, deps.console)) return { ok: false, actions: [] }; // PAN-7128
  const loaded = await loadSwarmPlan(issue, deps);
  if (!loaded.ok) {
    deps.console.error(chalk.red(loaded.error));
    return { ok: false, actions: [] };
  }

  const workspacePath = await deps.ensureWorkspace(issue, loaded.project);
  const hold = deps.readSwarmHold(workspacePath, issue);
  if (hold) {
    deps.console.error(chalk.red(swarmHoldMessage(issue, hold.reason)));
    return { ok: false, actions: [], workspacePath };
  }

  const itemStatuses = await readItemStatusesAsync(resolvePlanHome(workspacePath), issue);
  const doc = Object.keys(itemStatuses).length > 0
    ? applyItemStatuses(loaded.doc, itemStatuses)
    : loaded.doc;
  const readiness = deps.analyzeSwarmReadiness(doc);
  const reconciled = await deps.reconcileSlotState(issue, workspacePath, doc);
  const failedMergeBlocks = deps.getFailedMergeBlocks(issue, workspacePath);
  printOwnershipIssues(doc, issue, deps.console);
  const actions = await deps.dispatchNextWave(
    issue,
    workspacePath,
    doc,
    reconciled,
    readiness,
    undefined,
    new Set(failedMergeBlocks.map(block => block.slotIndex)),
    new Set(failedMergeBlocks.map(block => block.itemId)),
  );

  if (options.json) deps.console.log(JSON.stringify({ issueId: issue, actions }));
  else if (actions.length === 0) deps.console.log(chalk.yellow(`No swarm slots dispatched for ${issue}.`));
  else for (const action of actions) deps.console.log(action);
  return { ok: true, actions, workspacePath };
}

export async function swarmMergeCommand(
  issueId: string,
  slotIndexText: string,
  options: SwarmMergeOptions = {},
  deps: SwarmMergeCommandDeps = defaultMergeDeps,
): Promise<SwarmGateResult> {
  const issue = issueId.toUpperCase();
  const slotIndex = Number(slotIndexText);
  if (!Number.isInteger(slotIndex) || slotIndex < 1) {
    deps.console.error(chalk.red(`Invalid slot index: ${slotIndexText}`));
    return { ok: false, actions: [] };
  }
  const loaded = await loadSwarmPlan(issue, deps);
  if (!loaded.ok) {
    deps.console.error(chalk.red(loaded.error));
    return { ok: false, actions: [] };
  }
  const workspacePath = await deps.ensureWorkspace(issue, loaded.project);
  const hold = deps.readSwarmHold(workspacePath, issue);
  if (hold) {
    deps.console.error(chalk.red(swarmHoldMessage(issue, hold.reason)));
    return { ok: false, actions: [], workspacePath };
  }

  const itemStatuses = await readItemStatusesAsync(resolvePlanHome(workspacePath), issue);
  const doc = Object.keys(itemStatuses).length > 0
    ? applyItemStatuses(loaded.doc, itemStatuses)
    : loaded.doc;
  const reconciled = await deps.reconcileSlotState(issue, workspacePath, doc, { itemStatuses });
  const slot = reconciled.inFlight.find(candidate => candidate.slotIndex === slotIndex);
  if (!slot) {
    deps.console.error(chalk.red(`No in-flight swarm slot ${slotIndex} exists for ${issue}.`));
    return { ok: false, actions: [], workspacePath };
  }
  const classified = await deps.classifyInFlightSlots([slot], workspacePath, issue);
  const candidate = classified[0];
  if (!candidate || candidate.lifecycle !== 'ready-to-merge') {
    const lifecycle = candidate?.lifecycle ?? 'unknown';
    deps.console.error(chalk.red(
      `Refusing to merge ${issue} slot ${slotIndex}: lifecycle is ${lifecycle}. `
      + 'A live slot needs a durable completion signal before merge.',
    ));
    return { ok: false, actions: [], workspacePath };
  }

  const blocked = deps.getFailedMergeBlock(issue, slotIndex, workspacePath) ? new Set([slotIndex]) : new Set<number>();
  const actions = await deps.mergeReadySlots(issue, workspacePath, doc, [candidate], undefined, blocked);
  const ok = !actions.some(action => action.includes('failed-merge') || action.includes('verify-failed'));
  if (options.json) deps.console.log(JSON.stringify({ issueId: issue, slotIndex, ok, actions }));
  else for (const action of actions) deps.console.log(action);
  return { ok, actions, workspacePath };
}

async function ensureFeatureWorkspace(issueId: string, project: ResolvedProjectLike): Promise<string> {
  const workspacePath = join(project.projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);
  if (!workspaceNeedsSetup(workspacePath)) return workspacePath;
  const projectConfig: ProjectConfig = { name: project.projectName, path: project.projectPath };
  const result = await createWorkspace({
    projectConfig,
    featureName: issueId.toLowerCase(),
    startDocker: false,
  });
  if (!result.success) {
    throw new Error(`Failed to create workspace for ${issueId}: ${result.errors.join('; ') || 'unknown error'}`);
  }
  return result.workspacePath;
}

async function loadSwarmPlan(
  issueId: string,
  deps: Pick<SwarmGateDeps, 'resolveProjectFromIssueSync' | 'findSpecByIssue'>,
): Promise<{ ok: true; project: ResolvedProjectLike; doc: XBriefDocument } | { ok: false; error: string }> {
  const project = deps.resolveProjectFromIssueSync(issueId);
  if (!project) return { ok: false, error: `Could not resolve project for ${issueId}.` };
  const spec = await Effect.runPromise(deps.findSpecByIssue(project.projectPath, issueId));
  if (!spec) return { ok: false, error: `No main-side xBRIEF spec found for ${issueId}.` };
  return { ok: true, project, doc: spec.document };
}

function swarmHoldMessage(issueId: string, reason?: string): string {
  const detail = reason ? ` Reason: ${reason}.` : '';
  return `${issueId} is frozen. Run \`pan swarm resume ${issueId}\` before dispatching or merging.${detail}`;
}

export function swarmIneligibleReasons(readiness: SwarmReadinessVerdict): string[] {
  const reasons: string[] = [];
  if (!readiness.swarmEligible) {
    reasons.push('no dispatchable item is slot-eligible');
  }

  const slotEligibleCount = readiness.items.filter(item => item.slotEligible).length;
  if (slotEligibleCount < 2) {
    reasons.push(`only ${slotEligibleCount} slot-eligible item${slotEligibleCount === 1 ? '' : 's'} found; swarm dispatch requires at least 2`);
  }

  // Per-item lines explain WHY an ineligible plan cannot dispatch. They are
  // diagnostics, not gates: a plan that passes the aggregate checks above may
  // legitimately contain readiness:'sequential' items (the tri-state contract;
  // e.g. PAN-3092 shipped 6 ready + 1 sequential). The Deacon's dispatch gate
  // (deacon-swarm.ts dispatchEligible) checks only the aggregates — refusing
  // here on any non-eligible item made every mixed plan un-swarmable (PAN-3447).
  if (reasons.length === 0) return reasons;

  for (const item of readiness.items.filter(item => !item.slotEligible)) {
    if (item.missingScope) reasons.push(`${item.id}: missing files_scope`);
    else if (item.scopeConfidence === 'low') reasons.push(`${item.id}: files_scope confidence is low`);
    else if (item.readiness !== 'ready') reasons.push(`${item.id}: readiness is ${item.readiness ?? 'unset'}`);
  }

  return reasons;
}
