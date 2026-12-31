/**
 * `pan task` — read and update xBRIEF item state for one issue (PAN-3917 FR-10).
 *
 * The xBRIEF spec is immutable; item progress lives in the issue's continue
 * file at `<planHome>/.pan/continues/<ISSUE>.xbrief.json`, on the feature
 * branch, committed by this verb. There is no record, no task door, and no
 * sequence to compare against: `pan task done` is corroborated by git — a
 * commit of the issue branch's own history, not one already on
 * `origin/<target branch>`, carrying the `Item: <id>` trailer on a branch
 * that has been pushed.
 * `pan task done <issue> <item...>` takes one or more ids and records all of
 * them in one continue commit, or none of them if any id's trailer or push
 * check fails (PAN-5118). For an issue that spans registered projects
 * (PAN-6944), each id's evidence must be in the worktree of the repo its item
 * names, and `pan task claim` reports that worktree. A task whose release
 * prerequisites lack verified evidence cannot be claimed or marked done, and
 * `pan task next` hides it (PAN-6944, `release-task-evidence.ts`).
 */

import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { Command } from 'commander';

import { itemBoundaryLines } from '../../../packages/xbrief/ownership.mjs';
import { resolvePlanHome } from '../../lib/pan-dir/paths.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../../lib/projects.js';
import { computeWorkspaceRepoRoots, resolveDefaultBranchForRepo, resolveProjectReposForIssue, type WorkspaceRepoRoot } from '../../lib/project-repos.js';
import { homeWorkspacePath } from '../../lib/workspace-manager/issue-members.js';
import { hasRegisteredMembers } from '../../lib/workspace-manager/issue-members.js';
import { isCommitlessTask, repoForTaskId, type XBriefDocument, type XBriefPlan } from '../../lib/xbrief/types.js';
import { ApprovedPlanUnavailableError, readApprovedPlan } from '../../lib/xbrief/approved-plan.js';
import { createActiveSlice, getDispatchableItems } from '../../lib/xbrief/dag.js';
import { readWorkspacePlanSync } from '../../lib/xbrief/io.js';
import { workflowStageOfItem } from '../../lib/xbrief/factory-recipes.js';
import {
  ItemNotVerifiable,
  markItemsDone,
  readContinueState,
  setItemStatus,
  type ContinueItemEvidence,
  type ContinueItemState,
} from '../../lib/xbrief/continue-state.js';
import {
  claimItemChecked,
  formatClaimRefusal,
  resolveClaimantId,
  type HolderLiveness,
} from '../../lib/xbrief/claim-check.js';
import { taskStateLockPath, withTaskStateLock } from '../../lib/xbrief/task-state-lock.js';
import { commitPlanArtifacts, planArtifactCommitMessage } from '../../lib/overdeck/plan-artifact-commit.js';
import { prepareLocalPlan } from '../../lib/overdeck/local-plan-prepare.js';
import { issuePushPolicy } from '../../lib/projects/push-policy.js';
import { issueStaysLocal } from '../../lib/projects/stays-local.js';
import { isInlineProvisional } from '../../lib/planning/inline-plan.js';
import { hasLocalPlan } from '../../lib/xbrief/local-plan-store.js';
import { formatBlockerRef, parseBlockerRefs } from '../../lib/cloister/blocker-refs.js';
import { appendPipelineEntry } from '../../lib/cloister/pipeline-journal.js';
import { codeRepositoryFor } from '../../lib/lifecycle/code-repository.js';
import { resolveGitHubIssue } from '../../lib/tracker-utils.js';
import type { resolveTaskReleaseEvidence as ResolveTaskReleaseEvidence } from '../../lib/orders/release-task-evidence.js';
import { isOpenItem, NO_RELEASE_EVIDENCE, releaseItemForTaskId, releaseWaitForTask } from '../../lib/xbrief/release-waits.js';

/**
 * Release evidence for task claims and completion. Loaded lazily: it pulls in the order-book and git
 * reading modules, which a task command that touches no release wait never needs.
 */
async function resolveTaskReleaseEvidence(...args: Parameters<typeof ResolveTaskReleaseEvidence>): ReturnType<typeof ResolveTaskReleaseEvidence> {
  const [, doc] = args;
  if (!doc.plan.items.some((item) => isOpenItem(item) && (item.releasePrereqs?.length ?? 0) > 0)) return NO_RELEASE_EVIDENCE;
  return (await import('../../lib/orders/release-task-evidence.js')).resolveTaskReleaseEvidence(...args);
}

interface TaskOptions {
  json?: boolean;
}

interface TaskReadOptions extends TaskOptions {
  /** `show` only: print the generated worker brief of the item. */
  brief?: boolean;
}

async function taskAction(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

interface TaskContext {
  issueId: string;
  workspacePath: string;
  planHome: string;
  doc: ReturnType<typeof readWorkspacePlanSync>;
}

function resolveTaskContext(issue: string): TaskContext & { doc: NonNullable<TaskContext['doc']> } {
  const issueId = issue.toUpperCase();
  const resolved = resolveProjectFromIssueSync(issueId);
  const configured = resolved && getProjectSync(resolved.projectKey);
  if (!resolved || !configured) throw new Error(`Could not resolve a registered project for ${issueId}.`);
  // PAN-6944: a spanning issue uses its registered home workspace (honours workspace.workspaces_dir);
  // an ordinary issue keeps the routed project path it always used.
  const workspacePath = hasRegisteredMembers(issueId)
    ? homeWorkspacePath(configured, issueId)
    : join(resolved.projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);
  const doc = readWorkspacePlanSync(workspacePath);
  if (!doc) throw new Error(`The xBRIEF for ${issueId} is missing or unreadable. Return the issue to planning before reading task state.`);
  return { issueId, workspacePath, planHome: resolvePlanHome(workspacePath), doc };
}

/**
 * PAN-7128: an operator-push issue moves its plan and status into the local plan store before any
 * task verb reads or writes state; an ordinary issue with no store returns at once.
 */
async function prepareTaskState(ctx: Pick<TaskContext, 'issueId' | 'workspacePath'>): Promise<void> {
  await prepareLocalPlan({ issueId: ctx.issueId, workspacePath: ctx.workspacePath });
}

/** PAN-7128: each evidence root's issue branch, for an operator-push close that accepts a local commit. */
function localBranchByRoot(issueId: string, workspacePath: string, roots: readonly string[]): Map<string, string> {
  const sourceByDir = new Map(computeWorkspaceRepoRoots(resolveProjectReposForIssue(issueId), issueId, workspacePath)
    .map((root) => [root.dir, root.sourceBranch]));
  return new Map(roots.map((dir) => [dir, sourceByDir.get(dir) ?? `feature/${issueId.toLowerCase()}`]));
}

function print(value: unknown, json: boolean | undefined): void {
  if (json) console.log(JSON.stringify(value, null, 2));
  else if (Array.isArray(value)) {
    for (const item of value as Array<{ id: string; status: string }>) {
      console.log(`${item.id}\t${item.status}`);
    }
  } else {
    const result = value as { itemId?: string; id?: string; status?: string };
    console.log(`${result.itemId ?? result.id}\t${result.status}`);
  }
}

/**
 * Commit the continue file on the branch that owns it. A clean tree is not a
 * failure; anything else is — the continue file IS the item state, and an
 * uncommitted one is invisible to everyone but this checkout.
 */
async function commitContinue(planHome: string, issueId: string): Promise<void> {
  // PAN-7128: an operator-push issue keeps its status in the local plan store, outside every repository.
  if (hasLocalPlan(issueId)) return;
  const result = await commitPlanArtifacts({
    cwd: planHome,
    paths: [join('.pan', 'continues')],
    message: planArtifactCommitMessage(issueId),
  });
  if (!result.committed && result.reason !== 'nothing to commit') {
    throw new Error(
      `The continue file for ${issueId} was written but could not be committed: ${result.reason}.\n`
      + `Commit ${join(planHome, '.pan', 'continues')} yourself, then run this again.`,
    );
  }
}

export async function runTaskRead(
  command: 'next' | 'show',
  issue: string,
  itemId: string | undefined,
  options: TaskReadOptions,
): Promise<void> {
  if (options.brief && options.json) throw new Error('Pass --brief or --json, not both.');
  const { issueId, planHome, workspacePath, doc } = resolveTaskContext(issue);
  if (command === 'show') {
    const item = doc.plan.items.find(({ id }) => id === itemId);
    if (!item) throw new Error(`Task ${itemId} does not exist in the immutable xBRIEF for ${issueId}. Return the issue to planning to change scope.`);
    if (options.brief) {
      console.log(createActiveSlice(doc, { issueId, itemId: item.id }).prompt);
      return;
    }
    const state = readContinueState(planHome, issueId)?.items?.[item.id];
    print({ ...item, claimedBy: state?.claimedBy, claimedAt: state?.claimedAt, doneAt: state?.doneAt, ...(state?.evidence ? { evidence: state.evidence } : {}) }, options.json);
    return;
  }
  const releases = await resolveTaskReleaseEvidence(issueId, doc, { workspacePath });
  print(getDispatchableItems(doc, new Set(), releases.evidence), options.json);
}

/** PAN-7326: on the small path no item is worked before the agent has finalized its own plan. */
function refuseProvisionalPlan(doc: XBriefDocument): void {
  if (!isInlineProvisional(doc)) return;
  throw new Error("This issue's plan is still a provisional spec. Write .overdeck/spec.vbrief.json and run pan plan finalize first.");
}

export interface TaskClaimOptions extends TaskOptions {
  steal?: boolean;
}

export interface TaskClaimDeps {
  /** Holder liveness probe. Injected by the test; defaults to {@link probeHolder}. */
  readonly probe?: (holder: string) => Promise<HolderLiveness>;
}

/**
 * Refuses the claim (FR-1..FR-5) unless the item's holder is dead or the
 * claimant itself, or the target's `files_scope` overlaps an active claim
 * held live/indeterminate. `--steal` overrides both refusal kinds (FR-9). The
 * whole check-and-write runs under the task-state lock (FR-10) so a
 * concurrent `pan task claim` can't race the read.
 */
export async function runTaskClaim(
  issue: string,
  itemId: string,
  options: TaskClaimOptions,
  deps: TaskClaimDeps = {},
): Promise<{ itemId: string; state: ContinueItemState; checkout: string }> {
  const { issueId, planHome, workspacePath, doc } = resolveTaskContext(issue);
  refuseProvisionalPlan(doc);
  await prepareTaskState({ issueId, workspacePath });
  const members = memberRoots(issueId, workspacePath);
  const checkout = members ? assignedRoot(issueId, doc, members, itemId) : workspacePath;
  const claimant = resolveClaimantId();
  // PAN-6944: the release read fetches from a remote, so it runs before the lock; claimItemChecked refuses on it.
  const releaseItem = releaseItemForTaskId(doc.plan, itemId);
  const releases = await resolveTaskReleaseEvidence(issueId, doc, { itemIds: releaseItem ? [releaseItem.id] : [], pin: true, workspacePath });
  const lockPath = await taskStateLockPath(planHome);
  const { state, overridden } = await withTaskStateLock(lockPath, async () => {
    const result = await claimItemChecked(planHome, issueId, itemId, claimant, {
      items: doc.plan.items,
      probe: deps.probe,
      steal: options.steal,
      releases,
    });
    await commitContinue(planHome, issueId);
    return result;
  });
  for (const refusal of overridden) {
    console.error(`--steal overrode: ${formatClaimRefusal(itemId, refusal)}`);
  }
  const boundaries = itemBoundaryLines(doc, itemId);
  const stated = boundaries.length > 0 ? { boundaries } : {};
  if (options.json) print({ itemId, ...state, ...(members ? { checkout } : {}), ...stated }, true);
  else {
    if (members) console.log(`${itemId}\t${state.status}\t${checkout}`);
    else print({ itemId, ...state }, false);
    for (const line of boundaries) console.log(line);
  }
  return { itemId, state, checkout };
}

/** PAN-6944: the issue's member roots (home first), or null when the issue does not span registered projects. */
function memberRoots(issueId: string, workspacePath: string): WorkspaceRepoRoot[] | null {
  const roots = computeWorkspaceRepoRoots(resolveProjectReposForIssue(issueId), issueId, workspacePath);
  return roots[0]?.layout === 'members' ? roots : null;
}

/**
 * PAN-6944: the worktree of the repo a task id names (acceptance criteria inherit
 * their parent's repo; absent means the home, the first root). Throws for an id
 * that is not in the plan or a repo that is not a member of the issue.
 */
function assignedRoot(issueId: string, doc: XBriefDocument, roots: readonly WorkspaceRepoRoot[], taskId: string): string {
  const repo = repoForTaskId(doc.plan, taskId);
  if (repo === null) throw new Error(`Task ${taskId} does not exist in the immutable xBRIEF for ${issueId}. Nothing was written.`);
  const root = repo === undefined ? roots[0] : roots.find((candidate) => candidate.repoKey === repo);
  if (!root) {
    throw new Error(`Task ${taskId} names repo ${repo}, which is not a member project of ${issueId} (members: ${roots.map((r) => r.repoKey).join(', ')}). Nothing was written.`);
  }
  return root.dir;
}

export interface IssueEvidenceRoots {
  /** Every root evidence may come from, for messages and for ordinary issues. */
  roots: string[];
  /** PAN-6944: for an issue spanning registered projects, the one root each id's evidence must come from. */
  rootById?: Map<string, string>;
  /** PAN-6987: each root's target branch, whose commits are never evidence. */
  targetBranchByRoot: Map<string, string>;
}

/**
 * Every repository root of the issue workspace, plus the plan home. A polyrepo
 * issue commits its work in whichever repo the item touched, and the plan home
 * may be none of them, so the corroborating commit is looked for in all of them.
 * PAN-6944: an issue spanning registered projects instead maps each id to the
 * one member worktree its item names; an id that maps nowhere throws.
 * PAN-6987: every returned root carries its target branch, so a commit
 * already on it is never mistaken for this issue's own evidence.
 */
export function issueRepoRoots(
  issueId: string,
  workspacePath: string,
  planHome: string,
  doc?: XBriefDocument,
  itemIds: readonly string[] = [],
): IssueEvidenceRoots {
  const members = doc ? memberRoots(issueId, workspacePath) : null;
  if (members && doc) {
    const rootById = new Map(itemIds.map((id) => [id, assignedRoot(issueId, doc, members, id)]));
    return { roots: members.map((root) => root.dir), rootById, targetBranchByRoot: new Map(members.map((root) => [root.dir, root.targetBranch])) };
  }
  const repos = resolveProjectReposForIssue(issueId);
  const targetBranchByRoot = new Map(computeWorkspaceRepoRoots(repos, issueId, workspacePath).map((root) => [root.dir, root.targetBranch]));
  if (!targetBranchByRoot.has(planHome)) targetBranchByRoot.set(planHome, resolveDefaultBranchForRepo(planHome, repos?.[0]?.projectKey));
  return { roots: [...targetBranchByRoot.keys()], targetBranchByRoot };
}

/**
 * The refusal for ids git cannot corroborate. One id keeps the pre-PAN-5118
 * wording exactly. Several ids put every missing-trailer id on one line, so a
 * large refusal stays inside the self-job runner's 16 KiB stderr tail.
 */
function notDoneMessage(itemIds: readonly string[], evidence: IssueEvidenceRoots, error: ItemNotVerifiable, staysLocal: boolean): string {
  const push = staysLocal ? '' : ', push it with `pan task push <issue>`';
  const noCommitHint = staysLocal ? KIND_HINT : `${KIND_HINT} ${OPERATOR_PUSH_HINT}`;
  if (itemIds.length === 1) {
    const [itemId] = itemIds;
    const reason = error.failures[0]?.reason ?? error.message;
    if (error.failures[0]?.kind === 'no-base') {
      return `${itemId} is not done yet: ${reason}.\nNothing was written.`;
    }
    return `${itemId} is not done yet: ${reason}.\n`
      + `Nothing was written. Commit the work with a body line "Item: ${itemId}"${push}, then run this again.`
      + (error.failures[0]?.kind === 'missing-trailer' ? ` ${noCommitHint}` : '');
  }
  const missing = error.failures.filter((failure) => failure.kind === 'missing-trailer').flatMap((failure) => failure.itemIds);
  const others = error.failures.filter((failure) => failure.kind !== 'missing-trailer');
  const failing = new Set(error.failures.flatMap((failure) => failure.itemIds));
  const onlyNoBase = error.failures.length > 0 && error.failures.every((failure) => failure.kind === 'no-base');
  return [
    `${failing.size} of ${itemIds.length} items are not done yet. Nothing was written.`,
    ...(missing.length === 0 ? [] : evidence.rootById
      ? [`  - No commit in its assigned repository carries the line "Item: <id>" for: ${missing.map((id) => `${id} (${evidence.rootById?.get(id) ?? 'no repository'})`).join(', ')}`]
      : [`  - No commit in ${evidence.roots.join(', ')} carries the line "Item: <id>" for: ${missing.join(', ')}`]),
    ...others.map((failure) => `  - ${failure.reason}`),
    ...(error.failures.length === 0 ? [`  - ${error.message}`] : []),
    ...(onlyNoBase ? [] : [`Commit the missing work with one body line "Item: <id>" per id${push}, then run this again.`]),
    ...(missing.length > 0 ? [noCommitHint] : []),
  ].join('\n');
}

/** PAN-7128: the last sentences of a refusal for an id with no commit. */
const KIND_HINT = 'If this item makes no commit, its kind must be research or decision in the plan.';
const OPERATOR_PUSH_HINT = 'If the operator does the pushing, they set push_policy: operator for this project.';

export interface TaskDoneOptions extends TaskOptions {
  /** PAN-7128: a document that closes the research or decision ids. */
  evidence?: string;
  /** PAN-7128: the written result that closes the research or decision ids. */
  result?: string;
}

/** PAN-7128: the kind of a task id, a sub-item taking its parent's kind; 'backend' when unset. */
function kindOfTask(plan: Pick<XBriefPlan, 'items'>, taskId: string): string {
  const item = plan.items.find((candidate) => candidate.id === taskId)
    ?? plan.items.find((candidate) => candidate.id === taskId.slice(0, Math.max(taskId.indexOf('.'), 0)));
  return item?.metadata?.kind ?? 'backend';
}

/** PAN-7128: the evidence a --evidence or --result flag gives, validated; null when neither flag was passed. */
async function flagEvidence(options: TaskDoneOptions, workspacePath: string): Promise<ContinueItemEvidence | null> {
  if (options.evidence !== undefined && options.result !== undefined) {
    throw new Error('Pass --evidence or --result, not both. Nothing was written.');
  }
  if (options.result !== undefined) {
    const text = options.result.trim();
    if (text.length < 1 || text.length > 4000) throw new Error(`--result must be 1 to 4000 characters after trimming (got ${text.length}). Nothing was written.`);
    return { kind: 'result', text };
  }
  if (options.evidence === undefined) return null;
  for (const path of [resolve(process.cwd(), options.evidence), resolve(workspacePath, options.evidence)]) {
    const info = await stat(path).catch(() => null);
    if (!info) continue;
    if (!info.isFile() || info.size === 0) {
      throw new Error(`--evidence ${options.evidence} must be a regular file larger than 0 bytes; ${path} is ${info.isFile() ? 'empty' : 'not a regular file'}. Nothing was written.`);
    }
    return { kind: 'file', path };
  }
  throw new Error(`--evidence ${options.evidence} does not exist in the current directory or in ${workspacePath}. Nothing was written.`);
}

/**
 * PAN-7128: the ids that close without a commit, with their evidence. The kind comes from the
 * approved plan (D-8), read only when a flag was passed or the workspace plan marks an id
 * commitless, so an ordinary close starts no new git process.
 */
async function commitlessEvidence(
  ctx: { issueId: string; planHome: string; workspacePath: string; doc: XBriefDocument },
  ids: readonly string[],
  options: TaskDoneOptions,
  targetBranch: string,
): Promise<Map<string, ContinueItemEvidence>> {
  const flag = await flagEvidence(options, ctx.workspacePath);
  if (!flag && !ids.some((id) => isCommitlessTask(ctx.doc.plan, id))) return new Map();
  let approved: XBriefDocument;
  try {
    approved = await readApprovedPlan({ issueId: ctx.issueId, planHome: ctx.planHome, targetBranch });
  } catch (error) {
    if (error instanceof ApprovedPlanUnavailableError) throw new Error(`${error.message} Nothing was written.`);
    throw error;
  }
  const commitless = ids.filter((id) => isCommitlessTask(approved.plan, id));
  if (!flag && commitless.length > 0) {
    const [id] = commitless;
    throw new Error(`${id} is a ${kindOfTask(approved.plan, id!)} item and makes no commit. Close it with --evidence <path to the document> or --result "<what was decided>". Nothing was written.`);
  }
  if (flag && commitless.length === 0) {
    const [id] = ids;
    throw new Error(`${id} is a ${kindOfTask(approved.plan, id!)} item in the approved plan, so it needs a commit. --evidence and --result apply only to research and decision items; the kind is set in planning. Nothing was written.`);
  }
  return new Map(commitless.map((id) => [id, flag!]));
}

export async function runTaskDone(issue: string, itemIds: readonly string[], options: TaskDoneOptions): Promise<void> {
  const { issueId, planHome, workspacePath, doc } = resolveTaskContext(issue);
  refuseProvisionalPlan(doc);
  await prepareTaskState({ issueId, workspacePath });
  const ids = [...new Set(itemIds)];
  const releaseItems = ids.flatMap((id) => releaseItemForTaskId(doc.plan, id)?.id ?? []);
  const releases = await resolveTaskReleaseEvidence(issueId, doc, { itemIds: releaseItems, workspacePath });
  for (const id of ids) {
    const wait = releaseWaitForTask(doc.plan.items, id, releases, 'done');
    if (wait) throw wait;
  }
  const evidence = issueRepoRoots(issueId, workspacePath, planHome, doc, ids);
  const commitless = await commitlessEvidence({ issueId, planHome, workspacePath, doc }, ids, options,
    evidence.targetBranchByRoot.get(planHome) ?? 'main');
  const operatorPush = issuePushPolicy(issueId) === 'operator';
  const markOptions = {
    requirePushed: true,
    repoRoots: evidence.roots,
    targetBranchByRoot: evidence.targetBranchByRoot,
    ...(evidence.rootById ? { rootById: evidence.rootById } : {}),
    // PAN-8021: a project that stays on this computer has only its local target branch.
    ...(issueStaysLocal(issueId)
      ? { baseRefByRoot: new Map([...evidence.targetBranchByRoot].map(([root, branch]) => [root, `refs/heads/${branch}`])) } : {}),
    ...(operatorPush ? { localBranchByRoot: localBranchByRoot(issueId, workspacePath, evidence.roots) } : {}),
    ...(commitless.size > 0 ? { commitless } : {}),
  };
  const lockPath = await taskStateLockPath(planHome);
  let states: Record<string, ContinueItemState>;
  try {
    states = await withTaskStateLock(lockPath, async () => {
      const result = await markItemsDone(planHome, issueId, ids, markOptions);
      await commitContinue(planHome, issueId);
      return result;
    });
  } catch (error) {
    if (error instanceof ItemNotVerifiable) throw new Error(notDoneMessage(ids, evidence, error, issueStaysLocal(issueId)));
    throw error;
  }
  const results = ids.map((itemId) => ({ itemId, ...states[itemId] }));
  if (options.json) console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
  else if (operatorPush || commitless.size > 0) {
    for (const result of results) {
      const note = result.evidence?.kind === 'commit' ? '\tdone, not pushed' : result.evidence ? `\tclosed with ${result.evidence.kind}` : '';
      console.log(`${result.itemId}\t${result.status}${note}`);
    }
  } else if (results.length === 1) print(results[0], false);
  else for (const result of results) console.log(`${result.itemId}\t${result.status}`);
}

export async function runTaskStatus(
  status: 'blocked' | 'pending' | 'cancelled',
  issue: string,
  itemId: string,
  options: TaskOptions,
): Promise<void> {
  const { issueId, planHome, workspacePath, doc } = resolveTaskContext(issue);
  await prepareTaskState({ issueId, workspacePath });
  const stage = status === 'cancelled' ? workflowStageOfItem(doc, itemId) : null; // PAN-6516: a workflow stage cannot be skipped
  if (stage) throw new Error(`${itemId} is the workflow's "${stage}" stage and cannot be cancelled. Complete it, or return the issue to planning to change the workflow.`);
  const lockPath = await taskStateLockPath(planHome);
  await withTaskStateLock(lockPath, async () => {
    setItemStatus(planHome, issueId, itemId, status);
    await commitContinue(planHome, issueId);
  });
  print({ itemId, status }, options.json);
}

/** Where `--on #44` is looked up: it names a pull request, so in the code repository (PAN-8020). */
export function pullRequestRepositoryOf(issueId: string): string | null {
  const resolved = resolveGitHubIssue(issueId);
  const code = resolved.isGitHub ? codeRepositoryFor({ issueId, github: resolved }) : null;
  return code && `${code.owner}/${code.repo}`;
}

export interface TaskBlockOptions extends TaskOptions {
  on?: string[];
}

/**
 * PAN-4451: `pan task block`. With `--on`, the refs are validated before
 * anything is written, and the declaration is journaled as
 * `blocked.declared` so the blocker-wake patrol can wake the agent once every
 * blocker has merged. Without `--on` it is the plain status write.
 */
export async function runTaskBlock(issue: string, itemId: string, options: TaskBlockOptions): Promise<void> {
  if (!options.on) return runTaskStatus('blocked', issue, itemId, options);
  const { issueId, planHome, workspacePath } = resolveTaskContext(issue);
  await prepareTaskState({ issueId, workspacePath });
  const refs = parseBlockerRefs(options.on, {
    blockedIssueId: issueId,
    isKnownIssue: (id) => resolveProjectFromIssueSync(id) !== null,
    blockedIssueRepo: () => pullRequestRepositoryOf(issueId),
  });
  const lockPath = await taskStateLockPath(planHome);
  await withTaskStateLock(lockPath, async () => {
    setItemStatus(planHome, issueId, itemId, 'blocked');
    await commitContinue(planHome, issueId);
  });
  const blockers = refs.map(formatBlockerRef);
  appendPipelineEntry(workspacePath, {
    type: 'blocked.declared',
    issueId,
    source: 'pan-task-block',
    data: { item: itemId, blockers },
  });
  if (options.json) print({ itemId, status: 'blocked', blockers }, true);
  else console.log(`${itemId}\tblocked\twaits on ${blockers.join(', ')}`);
}

export function registerTaskCommands(program: Command): void {
  const task = program.command('task').description('Read and update xBRIEF item state for one issue');
  task.command('next <issue>').option('--json', 'Print JSON')
    .action(async (issue, options) => taskAction(() => runTaskRead('next', issue, undefined, options)));
  task.command('show <issue> <item>').option('--json', 'Print JSON')
    .option('--brief', 'Print the generated worker brief of the item, to paste into a dispatch prompt')
    .action(async (issue, item, options) => taskAction(() => runTaskRead('show', issue, item, options)));
  task.command('claim <issue> <item>').option('--json', 'Print JSON')
    .option('--steal', 'Claim even when a running agent holds this item or an overlapping one (foreman/operator override)')
    .action(async (issue, item, options) => taskAction(async () => { await runTaskClaim(issue, item, options); }));
  task.command('done <issue> <items...>').option('--json', 'Print JSON')
    .option('--evidence <path>', 'Close the research or decision ids with this document (a non-empty file)')
    .option('--result <text>', 'Close the research or decision ids with this written result (1 to 4000 characters)')
    .description('Record one or more items as done in one continue commit. Each id needs a commit carrying "Item: <id>" on a pushed branch (a local one when push_policy is operator or never); a research or decision id closes with --evidence or --result instead. If any id fails, nothing is written.')
    .action(async (issue, items, options) => taskAction(() => runTaskDone(issue, items, options)));
  task.command('push <issue>').option('--json', 'Print JSON')
    .description('Push the issue branch of every repository in this workspace to origin (never main, never forced), so pan task done can verify it. An isolated agent runs it on the host, where ssh works.')
    .action(async (issue, options) => taskAction(async () => (await import('./task-push.js')).runTaskPush(issue, options)));
  task.command('block <issue> <item>').option('--json', 'Print JSON')
    .option('--on <refs...>', 'Issues or PRs this item waits on (PAN-123, #45, owner/repo#45, PR URL); Overdeck wakes the agent when all have merged')
    .action(async (issue, item, options) => taskAction(() => runTaskBlock(issue, item, options)));
  task.command('unblock <issue> <item>').option('--json', 'Print JSON')
    .action(async (issue, item, options) => taskAction(() => runTaskStatus('pending', issue, item, options)));
  task.command('reopen <issue> <item>').option('--json', 'Print JSON')
    .action(async (issue, item, options) => taskAction(() => runTaskStatus('pending', issue, item, options)));
  task.command('cancel <issue> <item>').option('--json', 'Print JSON')
    .action(async (issue, item, options) => taskAction(() => runTaskStatus('cancelled', issue, item, options)));
}
