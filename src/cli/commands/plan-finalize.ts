import { exitCli } from '../exit.js';
import chalk from 'chalk';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { findWorkspaceDraftPlanSync, readPlanSync, serializeXBriefDocument } from '../../lib/xbrief/io.js';
import { canPromoteFrom, resolveFinalizeTarget } from './plan-finalize-target.js';
import { generateXBriefFilename, slugify } from '../../lib/xbrief/lifecycle.js';
import { emitActivityEntry, emitActivityTts } from '../../lib/activity-logger.js';
import { getDashboardApiUrl } from '../../lib/config.js';
import { checkPrdGate, getIssueDraftPath, MIN_PRD_LINES, type PrdGateResult, PAN_DIRNAME, PAN_SPEC_FILENAME, WORKSPACE_RUNTIME_DIRNAME } from '../../lib/pan-dir/index.js';
import { PENDING_PROMOTION_FILENAME } from '../../lib/pan-dir/types.js';
import type { ExpectedBehavior, XBriefDocument } from '../../lib/xbrief/types.js';
import { behaviorRows, formatExpectedBehaviors, mergeCriticBehaviors, type BehaviorRow } from '../../lib/xbrief/expected-behaviors.js';
import { formatQualityIssues, lintNumberedItemIds, lintPlanMembers, lintPlanQuality, type PlanMembershipContext, type QualityIssue, type ScopeKindLookup } from '../../lib/xbrief/quality-lint.js';
import { resolvePlanMembershipContext } from '../../lib/xbrief/plan-membership.js';
import { resolveScopeKinds } from '../../lib/xbrief/files-scope-kinds.js';
import { applyScenarioPins, canonicalJson, collectScenarioRefs } from '../../lib/xbrief/factory-cases.js';
import { checkPlanScenarios } from '../../lib/xbrief/factory-cases-load.js';
import { applyWorkflowPin, type PinnedWorkflowSnapshot } from '../../lib/xbrief/factory-recipes.js';
import { checkPlanWorkflow } from '../../lib/xbrief/factory-recipes-load.js';
import { analyzeSwarmReadiness, type SwarmReadinessVerdict } from '../../lib/xbrief/swarm-readiness.js';
import { findProjectByPath, getProjectSwarmHotspots } from '../../lib/projects.js';
import { getAgentState as readAgentState, type AgentState } from '../../lib/agents/agent-state-read.js';
import { loadConfigSync } from '../../lib/config-yaml.js';
import { resolveModel } from '../../lib/config-yaml/roles.js';
import { evaluateCritiqueGate, type CritiqueGateResult } from '../../lib/planning/plan-critique.js';
import { isPlanFlagged, loadCritiqueGateInput } from '../../lib/planning/plan-critique-io.js';
import { resolvePlanCritic } from '../../lib/planning/plan-critic-model.js';
import { dispatchPlanCritic } from '../../lib/planning/plan-critic-dispatch.js';
import { inlineLimitExcess, inlinePlanPending, stagedOutsidePan } from '../../lib/planning/inline-plan.js';
import { planNeedsNumberedItems } from '../../lib/projects/plan-place.js';
import { isPlainFolderIssue } from '../../lib/projects/plain-folder.js';
import { dashboardFetch } from '../../lib/dashboard-client/agent-credential.js';
import { reviewAcceptanceCriteria } from '../../lib/jev/acceptance-criteria.js';
import { readAutoSpawnOnFinalizeFlagAsync } from '../../lib/planning/auto-spawn-consent.js';
import { resolvePlanningDraftPath } from '../../lib/pan-dir/drafts.js';
import { hasRegisteredMembers, resolveIssueHome, resolveIssueMembers } from '../../lib/workspace-manager/issue-members.js';
import { homeWorkspacePath } from '../../lib/workspace-manager/issue-members.js';

interface PlanFinalizeOptions {
  workspace?: string;
  json?: boolean;
  /** Commander negation: `--no-promote` arrives as `promote: false` (default true). */
  promote?: boolean;
  /** Commander negation: `--no-quality-lint` arrives as `qualityLint: false` (default true). */
  qualityLint?: boolean;
  /** Commander negation: `--no-prd` arrives as `prd: false` (default true) — bypass the PRD-first gate. */
  prd?: boolean;
  /** `--critic`: require a plan critique even without a critic label (PAN-4341). */
  critic?: boolean;
  /** `--issue <id>`: the plan's issue, for a workspace folder not named feature-<issue> (PAN-6991). */
  issue?: string;
}

export interface PendingPromotionMarker {
  version: '1';
  issueId: string;
  canonicalFilename: string;
  noPrd: boolean;
  autoSpawnRequested: boolean;
  finalizedAt: string;
  lastError: string;
  lastAttemptAt: string;
  patrolAttempts: number;
}

export type PlanFinalizeQualityGateResult =
  | { ok: true; skipped: boolean; issues: QualityIssue[] }
  | { ok: false; skipped: false; issues: QualityIssue[] };

export function evaluatePlanFinalizeQualityGate(
  doc: XBriefDocument,
  options: Pick<PlanFinalizeOptions, 'qualityLint'> & { prdText?: string; hotspots?: string[]; issueId?: string; members?: PlanMembershipContext; scopeKind?: ScopeKindLookup; numberedItemIds?: boolean } = {},
): PlanFinalizeQualityGateResult {
  if (options.qualityLint === false) {
    // PAN-6944, PAN-8090: member keys and numbered ids are trust checks, so --no-quality-lint never skips them.
    const memberIssues = [...lintPlanMembers(doc, options), ...lintNumberedItemIds(doc, options)];
    return memberIssues.some(issue => issue.severity === 'error')
      ? { ok: false, skipped: false, issues: memberIssues }
      : { ok: true, skipped: true, issues: [] };
  }
  const issues = lintPlanQuality(doc, { prdText: options.prdText, hotspots: options.hotspots, issueId: options.issueId, members: options.members, scopeKind: options.scopeKind, numberedItemIds: options.numberedItemIds });
  const errors = issues.filter(issue => issue.severity === 'error');
  return errors.length > 0
    ? { ok: false, skipped: false, issues }
    : { ok: true, skipped: false, issues };
}

export function formatReadinessReport(verdict: SwarmReadinessVerdict): string[] {
  const lines: string[] = ['Readiness report:'];
  lines.push('  dependency waves:');
  if (verdict.waves.length === 0) {
    lines.push('    none');
  } else {
    for (const wave of verdict.waves) {
      const ids = wave.items.map(item => item.id).join(', ') || 'none';
      lines.push(`    wave ${wave.index}: ${ids}`);
    }
  }

  lines.push('  file-overlap matrix:');
  const matrixRows = Object.entries(verdict.overlapMatrix);
  if (matrixRows.length === 0) {
    lines.push('    none');
  } else {
    let printed = false;
    for (const [itemId, overlaps] of matrixRows) {
      for (const [otherId, sharedFiles] of Object.entries(overlaps)) {
        if (itemId > otherId) continue;
        printed = true;
        lines.push(`    ${itemId} <-> ${otherId}: ${sharedFiles.length > 0 ? sharedFiles.join(', ') : '(conservative overlap)'}`);
      }
    }
    if (!printed) lines.push('    no cross-item file overlaps');
  }

  lines.push('  conflict groups:');
  if (verdict.conflictGroups.length === 0) {
    lines.push('    none');
  } else {
    for (const group of verdict.conflictGroups) {
      const shared = group.sharedFiles.length > 0 ? ` - ${group.sharedFiles.join(', ')}` : '';
      lines.push(`    ${group.itemIds.join(' + ')} (${group.reason})${shared}`);
    }
  }

  lines.push('  ownership and interfaces:');
  if (verdict.ownership.issues.length > 0) {
    for (const { severity, message } of verdict.ownership.issues) lines.push(`    [${severity}] ${message}`);
  } else {
    lines.push(verdict.ownership.declared ? '    no conflicts' : '    none stated');
  }
  return lines;
}

interface PromotePlanningResult {
  success: boolean;
  message: string | null;
  error: string | null;
  workAgentSpawned: boolean;
  workAgentMessage: string | null;
  workAgentError: string | null;
  workAgentSkipReason: string | null;
  /** PAN-4155: a spawn guardrail refused the start and deacon-lite retries it. */
  workAgentDeferred?: boolean;
  /** PAN-4210: the retry above is held, not actively retrying, because the Deacon is frozen. */
  workAgentRetryHeld?: 'deacon-paused';
}

type AutoPromotePhase = 'completePlanning' | 'terminal';
type AutoPromotePhaseStatus = 'start' | 'success' | 'failure' | 'skipped';

function emitAutoPromotePhase(
  issueId: string,
  phase: AutoPromotePhase,
  status: AutoPromotePhaseStatus,
  reason: string,
  details: Record<string, unknown> = {},
): void {
  const timestamp = new Date().toISOString();
  emitActivityEntry({
    source: 'plan-finalize',
    level: status === 'failure' ? 'error' : 'info',
    audience: 'diagnostic',
    message: `auto-promote.phase=${phase}`,
    issueId,
    details: JSON.stringify({ issueId, timestamp, phase, status, reason, ...details }),
  });
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * PAN-6944: the pinned home workspace and home project a spanning issue
 * finalizes in, or null for an ordinary issue. Throws when `workspacePath` is
 * not the home workspace, so a plan or draft in a member never finalizes.
 */
export function resolveFinalizeHome(workspacePath: string, issueId: string): { workspacePath: string; projectRoot: string } | null {
  if (!hasRegisteredMembers(issueId)) return null;
  const home = resolveIssueHome(issueId);
  const homeWs = homeWorkspacePath(home.config, issueId);
  if (canonicalPath(homeWs) !== canonicalPath(workspacePath)) {
    throw new Error(`${issueId} spans registered projects, so it finalizes in its home workspace ${homeWs}, not ${workspacePath}`);
  }
  return { workspacePath: homeWs, projectRoot: home.config.path };
}

/**
 * The workspace PRD text for the trace-coverage lint: `pan-123.md` (canonical) or legacy `PAN-123.md`.
 * A spanning issue reads the home workspace's draft, then the home plan home's (PAN-6944).
 */
export function readPrdDraftText(workspacePath: string, issueId: string): string | undefined {
  const home = resolveFinalizeHome(workspacePath, issueId);
  if (home) {
    const path = resolvePlanningDraftPath(home.workspacePath, home.projectRoot, issueId);
    try {
      return path ? readFileSync(path, 'utf-8') : undefined;
    } catch {
      return undefined;
    }
  }
  const draftsDir = join(workspacePath, PAN_DIRNAME, 'drafts');
  for (const name of [`${issueId.toLowerCase()}.md`, `${issueId.toUpperCase()}.md`]) {
    const path = join(draftsDir, name);
    try {
      if (existsSync(path)) return readFileSync(path, 'utf-8');
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Format the PRD-first gate failure message (PAN-2234). Exported so tests can
 * assert on the exact text and so both finalize exit paths share one source.
 */
export function formatPrdGateFailureMessage(
  issueId: string,
  result: PrdGateResult,
  draftRootHint: string | null,
): string {
  if (result.reason === 'too-short') {
    return `✗ PRD-first gate: PRD draft too short for ${issueId}. Found ${result.path} (${result.lineCount} lines; minimum is ${MIN_PRD_LINES}). Expand it into a real implementation brief, then re-run finalize. For a genuinely trivial issue use --no-prd.`;
  }
  const canonical = draftRootHint ? getIssueDraftPath(draftRootHint, issueId) : `.pan/drafts/${issueId.toLowerCase()}.md`;
  return `✗ PRD-first gate: no PRD draft found for ${issueId}. Write ${canonical} first (roles/plan.md, Outputs #1), then re-run finalize. For a genuinely trivial issue use --no-prd.`;
}

export function writePendingPromotionMarker(
  workspacePath: string,
  marker: PendingPromotionMarker,
): void {
  const markerPath = join(workspacePath, WORKSPACE_RUNTIME_DIRNAME, PENDING_PROMOTION_FILENAME);
  mkdirSync(dirname(markerPath), { recursive: true });
  const tmp = markerPath + '.tmp';
  writeFileSync(tmp, JSON.stringify(marker, null, 2) + '\n', 'utf-8');
  renameSync(tmp, markerPath);
}

export interface CritiqueStepDeps {
  isPlanFlagged?: typeof isPlanFlagged;
  loadCritiqueGateInput?: typeof loadCritiqueGateInput;
  resolvePlanCritic?: typeof resolvePlanCritic;
  dispatchPlanCritic?: typeof dispatchPlanCritic;
  getAgentState?: (id: string) => AgentState | null;
  loadConfig?: () => ReturnType<typeof loadConfigSync>['config'];
  env?: NodeJS.ProcessEnv;
  exit?: (code: number) => Promise<never>;
}

const ANSWER_GAPS = [
  'Answer each one with "decision" in plan.metadata.expectedBehaviors of .overdeck/spec.vbrief.json:',
  '{"type":"covered","item":"<item>","criterion":"<item>.acN"} or {"type":"excluded","reason":"<why>"}.',
  'If you add a criterion for it, also set "added": true. Do not add scope that the request does not need.',
].join('\n');

/**
 * The plan critique step (PAN-4341 FR-1, FR-8, FR-16). For a flagged plan,
 * evaluate the critique gate; on a missing or stale critique, dispatch one
 * different-family critic and evaluate again in the same run. A refusal
 * prints the reason and exits 5. Nothing is stored: every run derives the
 * gate from the critique files, the draft and git history.
 *
 * PAN-7863: the expected behaviors that a critique reports go into the draft at
 * `planPath`. New ones that nothing covers stop finalize once, together with
 * unanswered findings; the next run finds them recorded and goes on.
 */
export async function runCritiqueStep(
  input: { issueId: string; workspacePath: string; planPath: string; doc: XBriefDocument; forced: boolean; json: boolean },
  deps: CritiqueStepDeps = {},
): Promise<{ proceed: true; required: boolean } | { proceed: false }> {
  const exit = deps.exit ?? ((code: number) => exitCli(code));
  const required = await (deps.isPlanFlagged ?? isPlanFlagged)({
    issueId: input.issueId,
    forced: input.forced,
    warn: (message) => console.error(chalk.yellow(`⚠ ${message}`)),
  });
  if (!required) return { proceed: true, required: false };

  const refuse = async (reason: string | null, critiqueGate: CritiqueGateResult, gaps: readonly BehaviorRow[] = []): Promise<{ proceed: false }> => {
    const found = `the critic found ${gaps.length} expected behaviors that nothing in the plan covers`;
    const message = [reason, ...(gaps.length > 0 ? [found] : [])].filter(Boolean).join('\n');
    if (input.json) {
      console.log(JSON.stringify({
        success: false,
        error: 'Plan critique gate failed',
        message: gaps.length > 0 ? `${message}\n${ANSWER_GAPS}` : message,
        critiqueGate,
        ...(gaps.length > 0 ? { expectedBehaviors: gaps } : {}),
      }));
    } else {
      console.error(chalk.red(`✗ Plan critique gate: ${message}`));
      if (gaps.length > 0) {
        for (const line of formatExpectedBehaviors(gaps).slice(1)) console.error(chalk.red(line));
        console.error(ANSWER_GAPS);
      }
    }
    await exit(5);
    return { proceed: false };
  };
  const importGaps = (behaviors: readonly ExpectedBehavior[]): BehaviorRow[] => {
    if (behaviors.length === 0) return [];
    const current = readPlanSync(input.planPath);
    const merged = mergeCriticBehaviors(current, behaviors);
    if (merged.doc !== current) writePlanAtomic(input.planPath, merged.doc);
    return merged.newlyOpen;
  };

  const load = deps.loadCritiqueGateInput ?? loadCritiqueGateInput;
  const gateArgs = { workspacePath: input.workspacePath, issueId: input.issueId, doc: input.doc, required };
  const { gateInput, prdPath, behaviors } = await load(gateArgs);
  let result = evaluateCritiqueGate(gateInput);
  // Not empty when an earlier run stopped between the critique and the import.
  let gaps = importGaps(behaviors);

  if (gaps.length === 0 && !result.ok && (result.kind === 'missing' || result.kind === 'stale')) {
    if (!prdPath) return refuse(`critique requires the workspace PRD .pan/drafts/${input.issueId.toLowerCase()}.md`, result);
    const plannerId = `planning-${input.issueId.toLowerCase()}`;
    let critic: Awaited<ReturnType<typeof resolvePlanCritic>>;
    try {
      const config = (deps.loadConfig ?? (() => loadConfigSync().config))();
      const plannerModel = (deps.getAgentState ?? readAgentState)(plannerId)?.model ?? resolveModel('plan', undefined, config);
      critic = await (deps.resolvePlanCritic ?? resolvePlanCritic)({ plannerModel, config });
    } catch (error) {
      return refuse(`could not resolve the plan critic: ${error instanceof Error ? error.message : String(error)}`, result);
    }
    if (!critic.ok) return refuse(critic.message, result);

    console.error(chalk.dim(`dispatching plan critic round ${result.nextRound} on ${critic.harness}/${critic.model} (waits up to 9 minutes)…`));
    const dispatched = await (deps.dispatchPlanCritic ?? dispatchPlanCritic)({
      issueId: input.issueId,
      workspacePath: input.workspacePath,
      prdPath,
      doc: mergeCriticBehaviors(input.doc, behaviors).doc,
      round: result.nextRound,
      parentId: (deps.env ?? process.env).OVERDECK_AGENT_ID || plannerId,
      critic,
    });
    if (dispatched.kind !== 'written') return refuse(dispatched.message, result);
    console.error(chalk.dim(`plan critique written: ${dispatched.path}`));
    const reloaded = await load(gateArgs);
    result = evaluateCritiqueGate(reloaded.gateInput);
    gaps = importGaps(reloaded.behaviors);
  }

  if (!result.ok) return refuse(result.reason, result, gaps);
  if (result.kind === 'cap-reached' && result.unresolved.length > 0) {
    console.error(chalk.yellow(`⚠ Plan critique: two rounds used; unresolved blocks-the-design findings go to the PRD for the operator: ${result.unresolved.join('; ')}`));
  }
  if (gaps.length > 0) return refuse(null, result, gaps);
  return { proceed: true, required: true };
}

export async function planFinalizeCommand(options: PlanFinalizeOptions = {}): Promise<void> {
  const startDir = options.workspace ? resolve(options.workspace) : process.cwd();
  const target = resolveFinalizeTarget(startDir, options.issue);
  if (!target.ok) {
    if (options.json) console.log(JSON.stringify({ success: false, error: target.error }));
    else console.error(chalk.red('✗ ' + target.error));
    return exitCli(1);
  }
  const { workspacePath, planPath, issueId } = target;

  const promotable = canPromoteFrom(workspacePath, issueId);
  if (options.promote !== false && !promotable) {
    const msg = `Promotion reads the plan from the workspace folder feature-${issueId.toLowerCase()}, not from ${workspacePath}, so nothing was finalized. Run again with --no-promote to check and stamp this plan, or move the plan and its PRD into feature-${issueId.toLowerCase()} and finalize there.`;
    if (options.json) console.log(JSON.stringify({ success: false, error: msg }));
    else console.error(chalk.red('✗ ' + msg));
    return exitCli(1);
  }

  const refuse = (error: string): Promise<never> => {
    if (options.json) console.log(JSON.stringify({ success: false, error }));
    else console.error(chalk.red('✗ ' + error));
    return exitCli(1);
  };

  // PAN-7326: the small path. The issue's own work agent may finalize while the spec is
  // provisional, and never again; a planner over a leftover provisional spec finalizes as before.
  // For an isolated agent this command is a forwarded job with the dashboard's rights, so these
  // refusals are the only guard; a swarm slot (`agent-<issue>-slot-N`) never finalizes.
  const callerId = process.env.OVERDECK_AGENT_ID ?? '';
  const workAgentId = `agent-${issueId.toLowerCase()}`;
  if (callerId.startsWith(`${workAgentId}-`)) {
    return refuse(`${callerId} may not finalize the plan of ${issueId}; only its planner or its work agent may.`);
  }
  const byWorkAgent = callerId === workAgentId;
  const inline = byWorkAgent && await inlinePlanPending(workspacePath);
  if (byWorkAgent && !inline) {
    return refuse(`The plan of ${issueId} is already finalized. If it is wrong, stop and ask for re-planning.`);
  }
  if (inline) {
    if (!findWorkspaceDraftPlanSync(workspacePath, 'authored-first')) {
      return refuse('Write .overdeck/spec.vbrief.json first; the current spec is only a provisional spec.');
    }
    const staged = await stagedOutsidePan(workspacePath);
    if (staged.length > 0) {
      return refuse(`Files outside .pan/ are staged, and the plan commit would take them: ${staged.join(', ')}. Unstage them, then finalize again.`);
    }
  }

  // PRD-first gate (PAN-2234): refuse to finalize without a non-trivial PRD
  // draft. The prompt in roles/plan.md has always required this; this is the
  // mechanical enforcement. --no-prd bypasses loudly (and propagates noPrd to
  // the complete-planning endpoint so the server doesn't 422 the same run).
  let finalizeHome: ReturnType<typeof resolveFinalizeHome>;
  let members: PlanMembershipContext;
  let planDoc: XBriefDocument;
  try {
    finalizeHome = resolveFinalizeHome(workspacePath, issueId);
    planDoc = readPlanSync(planPath);
    members = resolvePlanMembershipContext(issueId, planDoc);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (options.json) console.log(JSON.stringify({ success: false, error: msg }));
    else console.error(chalk.red('✗ ' + msg));
    return exitCli(1);
  }
  const projectRootHint = finalizeHome?.projectRoot ?? findProjectByPath(workspacePath)?.path ?? null;
  // On the small path the plan's size decides, not --no-prd.
  const inlineExcess = inline ? inlineLimitExcess(planDoc) : null;
  const noPrd = inline ? inlineExcess === null : options.prd === false;
  if (noPrd) {
    if (!options.json && !inline) console.error(chalk.yellow('⚠ PRD gate SKIPPED (--no-prd)'));
  } else {
    const prdGate = checkPrdGate({ projectRoot: projectRootHint, workspacePath, issueId });
    if (!prdGate.ok) {
      const message = [inlineExcess, formatPrdGateFailureMessage(issueId, prdGate, workspacePath)].filter(Boolean).join('\n');
      if (options.json) {
        console.log(JSON.stringify({ success: false, error: 'PRD-first gate failed', message, prdGate }));
      } else {
        console.error(chalk.red(message));
      }
      return exitCli(4);
    }
  }

  if (!options.json) {
    console.log(chalk.dim(`workspace: ${workspacePath}`));
    console.log(chalk.dim('finalizing xBRIEF checklist…'));
  }

  const prdText = readPrdDraftText(workspacePath, issueId);
  const hotspots = getProjectSwarmHotspots(findProjectByPath(workspacePath));
  const scopeKind = await resolveScopeKinds(planDoc, { workspacePath, issueId, home: members.home });
  const qualityGate = evaluatePlanFinalizeQualityGate(planDoc, { ...options, prdText, hotspots, issueId, members, scopeKind, numberedItemIds: planNeedsNumberedItems(issueId) });
  const readinessReport = formatReadinessReport(analyzeSwarmReadiness(planDoc, { hotspots }));
  if (qualityGate.skipped) {
    if (!options.json) {
      console.error(chalk.yellow('⚠ quality lint SKIPPED (--no-quality-lint)'));
    }
  } else {
    if (!qualityGate.ok) {
      if (options.json) {
        console.log(JSON.stringify({ success: false, error: 'xBRIEF quality lint failed', qualityIssues: qualityGate.issues }));
      } else {
        console.error(chalk.red('✗ xBRIEF quality lint failed:'));
        for (const line of formatQualityIssues(qualityGate.issues)) {
          console.error(chalk.red('  ' + line));
        }
        console.error('');
        for (const line of readinessReport) console.error(chalk.dim(line));
        console.error(chalk.dim('Use --no-quality-lint only for an emergency one-run bypass.'));
      }
      return exitCli(3);
    }
    const acReview = await reviewAcceptanceCriteria(planDoc);
    const warnings = [...qualityGate.issues.filter(issue => issue.severity === 'warn'), ...acReview.issues];
    if (warnings.length > 0) {
      if (options.json) {
        console.error(JSON.stringify({ qualityWarnings: warnings }));
      } else {
        console.error(chalk.yellow('⚠ xBRIEF quality warnings:'));
        for (const line of formatQualityIssues(warnings)) {
          console.error(chalk.yellow('  ' + line));
        }
      }
    }
    if (acReview.status === 'failed' && !options.json) {
      console.error(chalk.dim(`ℹ Jev acceptance-criteria review did not run (${acReview.reason})`));
    }
  }
  if (!options.json) {
    for (const line of readinessReport) console.error(chalk.dim(line));
  }

  // PAN-6516: workflow pin. A trust check, so --no-quality-lint never skips it.
  const workflowCheck = await checkPlanWorkflow(workspacePath, planDoc);
  if (workflowCheck.issues.length > 0) {
    if (options.json) console.log(JSON.stringify({ success: false, error: 'xBRIEF workflow check failed', qualityIssues: workflowCheck.issues }));
    else {
      console.error(chalk.red('✗ xBRIEF workflow check failed:'));
      for (const line of formatQualityIssues(workflowCheck.issues)) console.error(chalk.red('  ' + line));
    }
    return exitCli(3);
  }
  if (inline && workflowCheck.stamp?.resolved.operatorStartRequired) {
    return refuse(`This workflow needs an operator to start the work. Use pan start ${issueId} --plan auto.`);
  }
  // PAN-6512: protected scenario references. A trust check, so --no-quality-lint never skips it.
  const scenarioCheck = await checkPlanScenarios(workspacePath, workflowCheck.doc);
  if (scenarioCheck.issues.length > 0) {
    if (options.json) console.log(JSON.stringify({ success: false, error: 'xBRIEF scenario check failed', qualityIssues: scenarioCheck.issues }));
    else {
      console.error(chalk.red('✗ xBRIEF scenario check failed:'));
      for (const line of formatQualityIssues(scenarioCheck.issues)) console.error(chalk.red('  ' + line));
    }
    return exitCli(3);
  }

  const critique = await runCritiqueStep({ issueId, workspacePath, planPath, doc: planDoc, forced: options.critic === true, json: options.json === true });
  if (!critique.proceed) return;

  // PAN-7863: read again, because the critique step can add entries to the draft.
  const expectedBehaviors = behaviorRows(readPlanSync(planPath));
  if (expectedBehaviors.length === 0) {
    if (!inline) console.error(chalk.yellow('⚠ This plan records no expected behaviors, so nothing was compared with the request.'));
  } else if (!options.json) {
    for (const line of formatExpectedBehaviors(expectedBehaviors)) console.log(line);
  }

  const autoSpawnOnFinalize = !inline && await readAutoSpawnOnFinalizeFlagAsync(issueId);

  // PAN-6512: pins are keyed by item and criterion ID, so refuse if the references changed since they were checked.
  if (scenarioCheck.pins.size > 0 && JSON.stringify(collectScenarioRefs(readPlanSync(planPath))) !== JSON.stringify(collectScenarioRefs(planDoc))) {
    const msg = 'xBRIEF scenario references changed while finalize was running; run pan plan finalize again';
    if (options.json) console.log(JSON.stringify({ success: false, error: msg }));
    else console.error(chalk.red('✗ ' + msg));
    return exitCli(3);
  }
  // PAN-6516: the stamp belongs to the checked selection, so refuse if it changed since the check.
  if (workflowCheck.stamp && canonicalJson(workflowSelection(readPlanSync(planPath))) !== canonicalJson(workflowSelection(planDoc))) {
    const msg = 'xBRIEF workflow selection changed while finalize was running; run pan plan finalize again';
    if (options.json) console.log(JSON.stringify({ success: false, error: msg }));
    else console.error(chalk.red('✗ ' + msg));
    return exitCli(3);
  }

  // Stamp the proposed status, canonical filename, and automatic/manual
  // promotion intent onto the xBRIEF. Atomic temp+rename.
  const canonicalFilename = stampPlanForFinalization(
    planPath,
    issueId,
    options.promote === false ? 'manual' : 'automatic',
    scenarioCheck.pins,
    workflowCheck.stamp,
  );
  if (workflowCheck.stamp && !options.json) {
    const { digest, resolved } = workflowCheck.stamp;
    console.log(chalk.dim(`workflow: ${resolved.id}@${resolved.version} (${digest.slice(0, 19)}) stages ${resolved.stages.map(stage => stage.id).join(' → ')}`));
  }
  if (scenarioCheck.pins.size > 0 && scenarioCheck.manifest?.status === 'loaded' && !options.json) {
    console.log(chalk.dim(`scenario references: ${scenarioCheck.pins.size} pinned at ${scenarioCheck.manifest.baseCommit.slice(0, 12)}`));
  }
  const finalizedAt = new Date().toISOString();

  emitActivityEntry({
    source: 'plan',
    level: 'info',
    audience: 'timeline',
    message: autoSpawnOnFinalize
      ? `${issueId} planning finalized — promoting with auto-start`
      : `${issueId} planning finalized — ${inline ? 'its work agent continues' : 'awaiting your approval'}`,
    issueId,
  });
  emitActivityTts({
    utterance: autoSpawnOnFinalize
      ? `${issueId} planning finalized, promoting with auto-start`
      : `${issueId} planning is done, ${inline ? 'its work agent continues' : 'awaiting your approval'}`,
    priority: 1,
    issueId,
    source: 'planning-agent',
    eventType: 'planning.finalized',
  });

  let promoted = false;
  let promoteMessage: string | null = null;
  let promoteError: string | null = null;
  let workAgentSpawned = false;
  let workAgentMessage: string | null = null;
  let workAgentError: string | null = null;
  let workAgentSkipReason: string | null = null;
  let workAgentDeferred = false;
  let workAgentRetryHeld: 'deacon-paused' | undefined;
  let promotionDeferred = false;
  let promotionMarkerError: string | null = null;

  const noPromote = options.promote === false;
  if (!noPromote) {
    emitAutoPromotePhase(issueId, 'completePlanning', 'start', autoSpawnOnFinalize ? 'posting complete-planning autoSpawn request' : 'posting complete-planning request');
    const promotion = await promotePlanning(issueId, { noPrd, critic: critique.required, inline });
    promoted = promotion.success;
    promoteMessage = promotion.message;
    promoteError = promotion.error;
    // PAN-7326: the answer can be lost (a timeout) after the server finalized the plan. The server
    // puts the provisional spec back when it fails, so a spec that is no longer provisional is final.
    if (inline && !promoted && !(await inlinePlanPending(workspacePath))) {
      promoted = true;
      promoteError = null;
    }

    workAgentSpawned = promotion.workAgentSpawned;
    workAgentMessage = promotion.workAgentMessage;
    workAgentError = promotion.workAgentError;
    workAgentSkipReason = promotion.workAgentSkipReason;
    workAgentDeferred = promotion.workAgentDeferred === true;
    workAgentRetryHeld = promotion.workAgentRetryHeld;
    emitAutoPromotePhase(issueId, 'completePlanning', promoted ? 'success' : 'failure', promoted ? 'complete-planning returned success' : (promoteError ?? 'complete-planning failed'), {
      workAgentSpawned,
      workAgentSkipReason,
    });
  } else {
    emitAutoPromotePhase(issueId, 'completePlanning', 'skipped', 'promotion skipped by --no-promote');
  }

  if (!noPromote && !promoted) {
    const now = new Date().toISOString();
    try {
      writePendingPromotionMarker(workspacePath, {
        version: '1',
        issueId,
        canonicalFilename,
        noPrd,
        autoSpawnRequested: autoSpawnOnFinalize,
        finalizedAt,
        lastError: promoteError ?? 'complete-planning failed',
        lastAttemptAt: now,
        patrolAttempts: 0,
      });
      promotionDeferred = true;
    } catch (error) {
      promotionMarkerError = error instanceof Error ? error.message : String(error);
    }

    emitActivityEntry({
      source: 'plan',
      level: 'error',
      audience: 'feed',
      message: `${issueId} plan promotion not confirmed — run pan plan done ${issueId} if it did not reach Planned`,
      issueId,
    });
    emitActivityTts({
      utterance: `${issueId} plan promotion was not confirmed`,
      priority: 1,
      issueId,
      source: 'planning-agent',
      eventType: 'planning.promotion-unconfirmed',
    });
  }

  emitAutoPromotePhase(issueId, 'terminal', promoted || noPromote ? 'success' : 'failure', promoted ? 'planning promoted' : noPromote ? 'promotion skipped' : (promoteError ?? 'promotion failed'), {
    workAgentSpawned,
    workAgentSkipReason,
  });

  if (options.json) {
    console.log(JSON.stringify({
      success: promoted || noPromote,
      count: planDoc.plan.items.length,
      canonicalFilename,
      planStatus: inline && promoted ? 'running' : 'proposed',
      expectedBehaviors,
      promoted,
      promotionDeferred,
      workAgentSpawned,
      ...(promoteMessage ? { promoteMessage } : {}),
      ...(promoteError ? { promoteError } : {}),
      ...(promotionMarkerError ? { promotionMarkerError } : {}),
      ...(workAgentMessage ? { workAgentMessage } : {}),
      ...(workAgentError ? { workAgentError } : {}),
      ...(workAgentSkipReason ? { workAgentSkipReason } : {}),
      ...(workAgentDeferred ? { workAgentDeferred } : {}),
      ...(workAgentRetryHeld ? { workAgentRetryHeld } : {}),
    }));
  } else {
    console.log(chalk.green(`✓ Finalized ${planDoc.plan.items.length} checklist item${planDoc.plan.items.length === 1 ? '' : 's'}`));
    if (!inline) console.log(chalk.green(`✓ Set plan.status=proposed (canonical: ${canonicalFilename})`));
    console.log('');
    if (noPromote) {
      console.log(chalk.cyan('Planning is finalized. Promotion skipped (--no-promote).'));
      console.log(chalk.dim(promotable
        ? 'Run `pan plan done ' + issueId + '` or click Done in the dashboard to promote.'
        : `\`pan plan done ${issueId}\` and the dashboard's Done button read the workspace folder feature-${issueId.toLowerCase()}, not this one. Move the plan and its PRD there before you promote.`));
    } else if (promoted && inline) {
      console.log(chalk.green(`✓ Plan committed. Continue with pan task next ${issueId}.`));
    } else if (inline) {
      console.log(chalk.red(`✗ The plan was not committed: ${promoteError ?? 'complete-planning failed'}. Fix the cause and run pan plan finalize again.`));
    } else if (promoted && isPlainFolderIssue(issueId)) {
      console.log(chalk.green(`✓ Plan saved in ${join(workspacePath, PAN_DIRNAME, 'specs')}. Nothing was committed: this project is a folder without Git.`));
      console.log(chalk.dim('Building needs a Git repository.'));
    } else if (promoted) {
      console.log(chalk.green(`✓ Plan committed on the feature branch (feature/${issueId.toLowerCase()}); it reaches main when the PR merges. Issue is ready for implementation.`));
      if (promoteMessage) console.log(chalk.dim('  ' + promoteMessage));
      if (workAgentSpawned) {
        console.log(chalk.green('✓ Work agent spawned — implementation in progress.'));
        if (workAgentMessage) console.log(chalk.dim('  ' + workAgentMessage));
      } else if (autoSpawnOnFinalize && workAgentDeferred) {
        const deferCause = workAgentSkipReason === 'stack-unhealthy'
          ? 'the workspace docker stack being unhealthy'
          : workAgentSkipReason === 'start-blocked' ? 'a live pane for the work agent' : 'spawn guardrails';
        console.log(chalk.yellow(workAgentRetryHeld === 'deacon-paused'
          ? `⚠ Work agent start deferred by ${deferCause}; the retry is held while the Deacon is frozen. Unfreeze it or run pan start ${issueId}.`
          : `⚠ Work agent start deferred by ${deferCause}; it is retried automatically for up to 2 hours.`));
        if (workAgentError) console.log(chalk.dim('  ' + workAgentError));
      } else if (autoSpawnOnFinalize) {
        console.log(chalk.yellow('⚠ Auto-promoted but work agent spawn was skipped.'));
        if (workAgentMessage) console.log(chalk.dim('  ' + workAgentMessage));
        if (workAgentError) console.log(chalk.dim('  ' + workAgentError));
        console.log(chalk.dim('Run `pan start ' + issueId + '` to retry the work agent spawn.'));
      } else {
        console.log(chalk.dim('Run `pan start ' + issueId + '` or click Start Agent to begin implementation.'));
      }
    } else if (promotionDeferred) {
      console.log(chalk.yellow('⚠ Promotion was not confirmed. Nothing retries it automatically. Once the dashboard is healthy, check whether ' + issueId + ' reached Planned; if it did not, run `pan plan done ' + issueId + '`.'));
      if (promoteError) console.log(chalk.dim('  ' + promoteError));
    } else {
      console.log(chalk.red('✗ Promotion was not confirmed, and the pending-promotion marker could not be written. Nothing retries it automatically. Once the dashboard is healthy, check whether ' + issueId + ' reached Planned; if it did not, run `pan plan done ' + issueId + '`.'));
      if (promoteError) console.log(chalk.dim('  Promotion error: ' + promoteError));
      if (promotionMarkerError) console.log(chalk.dim('  Marker error: ' + promotionMarkerError));
    }
  }

  if (!noPromote && !promoted) {
    return exitCli(1);
  }
}

/**
 * Chain plan-finalize into the dashboard's complete-planning endpoint so the
 * canonical spec and PRD are committed on the issue's feature branch and the
 * issue transitions to Planned without requiring a human Done click. The route defers its session kill
 * until after the response is flushed so callers running inside the planning
 * tmux session still see this response.
 */
// PAN-1972: the complete-planning POST carries the whole finalize handoff —
// promote spec, commit, and transition. The route reads the auto-start
// consent record itself (PAN-5526), so a retry still auto-starts. If it
// lands while the dashboard is momentarily down (e.g. mid-restart), a single
// fetch fails and the work agent never auto-starts. Retry with exponential
// backoff.
const PROMOTE_MAX_ATTEMPTS = 5;
const PROMOTE_BASE_DELAY_MS = 1_000;
// Retry only on transient gateway/unavailable statuses (dashboard up but not
// ready). A real 4xx or app-500 is deterministic and may have partially
// executed — do not blindly retry it.
const PROMOTE_RETRYABLE_STATUS = new Set([502, 503, 504]);

function promoteBackoffMs(completedAttempts: number): number {
  return PROMOTE_BASE_DELAY_MS * 2 ** completedAttempts; // 1s, 2s, 4s, 8s
}

const promoteFailure = (error: string): PromotePlanningResult => ({
  success: false, message: null, error,
  workAgentSpawned: false, workAgentMessage: null, workAgentError: null, workAgentSkipReason: null,
});

export async function promotePlanning(issueId: string, opts: { noPrd?: boolean; critic?: boolean; inline?: boolean } = {}): Promise<PromotePlanningResult> {
  // PAN-6944: the server promotes into the issue's home; a spanning issue whose
  // pinned home no longer resolves is refused before the request.
  try {
    if (hasRegisteredMembers(issueId)) resolveIssueMembers(issueId);
  } catch (error) {
    return promoteFailure(error instanceof Error ? error.message : String(error));
  }
  const path = `/api/issues/${issueId}/complete-planning`;
  let lastError = 'complete-planning failed';

  for (let attempt = 0; attempt < PROMOTE_MAX_ATTEMPTS; attempt++) {
    const hasMoreAttempts = attempt < PROMOTE_MAX_ATTEMPTS - 1;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 90_000);
      let response: Response;
      try {
        // PAN-7326: carries the agent's own token from an isolated session, which plain fetch does not.
        response = await dashboardFetch(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: getDashboardApiUrl() },
          body: JSON.stringify({
            ...(opts.noPrd ? { noPrd: true } : {}),
            ...(opts.critic ? { critic: true } : {}),
            ...(opts.inline ? { inline: true } : {}),
          }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }
      const text = await response.text();
      let parsed: any = null;
      try { parsed = JSON.parse(text); } catch { /* non-JSON */ }
      if (!response.ok) {
        const err = (parsed && (parsed.error || parsed.message)) || text.slice(0, 200) || `HTTP ${response.status}`;
        lastError = String(err);
        if (PROMOTE_RETRYABLE_STATUS.has(response.status) && hasMoreAttempts) {
          const delay = promoteBackoffMs(attempt);
          console.error(chalk.dim(`complete-planning HTTP ${response.status}; retrying in ${delay / 1000}s (attempt ${attempt + 1}/${PROMOTE_MAX_ATTEMPTS})…`));
          await new Promise<void>((r) => setTimeout(r, delay));
          continue;
        }
        return promoteFailure(lastError);
      }
      const workAgentSpawned = parsed?.workAgentSpawned === true;
      const workAgentSkipReason = typeof parsed?.workAgentSkipReason === 'string' ? parsed.workAgentSkipReason : null;
      const workAgentSession = typeof parsed?.workAgentSession === 'string' ? parsed.workAgentSession : null;
      const workAgentError = typeof parsed?.workAgentError === 'string' ? parsed.workAgentError : null;
      return {
        success: true,
        message: parsed?.message ?? null,
        error: null,
        workAgentSpawned,
        workAgentMessage: workAgentSession ? `Session: ${workAgentSession}` : (workAgentSkipReason ? `Skip reason: ${workAgentSkipReason}` : null),
        workAgentError,
        workAgentSkipReason,
        ...(parsed?.workAgentDeferred === true ? { workAgentDeferred: true } : {}),
        ...(parsed?.workAgentRetryHeld === 'deacon-paused' ? { workAgentRetryHeld: 'deacon-paused' as const } : {}),
      };
    } catch (err: any) {
      // A thrown fetch is a connection-level failure (dashboard unreachable /
      // ECONNREFUSED): the request never reached the server, so retrying is
      // safe. An AbortError is our own 90s timeout — the request may have
      // landed and partially executed, so do NOT retry that one.
      const isTimeout = err?.name === 'AbortError';
      const message = err?.message ? String(err.message) : String(err);
      lastError = isTimeout ? 'complete-planning timed out after 90s' : `Dashboard unreachable: ${message}`;
      if (!isTimeout && hasMoreAttempts) {
        const delay = promoteBackoffMs(attempt);
        console.error(chalk.dim(`complete-planning unreachable (${message}); retrying in ${delay / 1000}s (attempt ${attempt + 1}/${PROMOTE_MAX_ATTEMPTS})…`));
        await new Promise<void>((r) => setTimeout(r, delay));
        continue;
      }
      return promoteFailure(lastError);
    }
  }
  return promoteFailure(lastError);
}

/**
 * Set plan.status to 'proposed' and stamp the canonical filename on the plan,
 * plus any scenario digest pins (PAN-6512, keyed by scenarioPinKey).
 * Atomically writes back via temp+rename. Returns the canonical filename.
 *
 * Preserves an existing canonicalFilename on the plan (date stays immutable
 * once it's been set during a previous finalization).
 *
 * Exported for tests.
 */
/** The planner's workflow selection (`id`, `version`, `owner`), or null when the plan has no pin object. */
function workflowSelection(doc: XBriefDocument): unknown {
  const pin = doc.plan.metadata?.workflow;
  if (pin === null || typeof pin !== 'object' || Array.isArray(pin)) return pin ?? null;
  const { id, version, owner } = pin as Record<string, unknown>;
  return { id, version, owner };
}

export function stampPlanForFinalization(
  planPath: string,
  issueId: string,
  promotionIntent: 'automatic' | 'manual' = 'automatic',
  scenarioPins: ReadonlyMap<string, string> = new Map(),
  workflowStamp: { digest: string; resolved: PinnedWorkflowSnapshot } | null = null,
): string {
  const pinned = applyScenarioPins(readPlanSync(planPath), scenarioPins);
  const doc: XBriefDocument = workflowStamp ? applyWorkflowPin(pinned, workflowStamp) : pinned;
  const slugSource = doc.plan.title || doc.plan.id || issueId;
  const slug = slugify(slugSource);

  const existingFilename = doc.plan.metadata?.canonicalFilename ?? null;
  const canonicalFilename = existingFilename ?? generateXBriefFilename(issueId, slug);

  doc.plan.metadata = { ...(doc.plan.metadata ?? {}), canonicalFilename, promotionIntent };

  const now = new Date().toISOString();
  doc.plan.status = 'proposed';
  doc.plan.sequence = (doc.plan.sequence ?? 0) + 1;
  doc.plan.updated = now;
  doc.xBRIEFInfo.updated = now;

  writePlanAtomic(planPath, doc);

  return canonicalFilename;
}

function writePlanAtomic(planPath: string, doc: XBriefDocument): void {
  const tmp = planPath + '.tmp';
  writeFileSync(tmp, serializeXBriefDocument(doc), 'utf-8');
  renameSync(tmp, planPath);
}
