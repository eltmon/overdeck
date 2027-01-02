/**
 * PAN-8021: what happens by itself to an approved issue of a project that stays
 * on this computer (`push_policy: never`). It has no pull request, so the
 * auto-merge scheduler and the conflict-repair patrol, which both start from
 * one, never see it. One tick a minute, next to theirs:
 *
 * - A `ready` issue merges through `triggerMerge`, bound to the reviewed commit,
 *   under the settings every automatic merge follows: `auto_merge_default`, the
 *   `auto-merge` / `hold-for-uat` and blocker labels, the wait after the
 *   approval, a pause, and `OVERDECK_DISABLE_AUTO_MERGE=1`. It writes no
 *   `pending_auto_merges` row: there is no pull request such a row could name.
 * - An approved branch that conflicts since the target moved goes back to its
 *   work agent, once for each pair of commits, also when nothing merges by itself.
 *
 * After an answer of "not now" (a refusal, a holding label) the issue is asked
 * again when its branch, the target, the folder that has the target checked out
 * or these settings changed, or after ten minutes. That is kept in memory: after a restart it
 * is asked once more.
 */
import { existsSync } from 'node:fs';

import { getIssuePause } from '../../../lib/agents/agent-state.js';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { AUTO_MERGE_COOLDOWN_MS } from '../../../lib/cloister/auto-merge-config.js';
import { BLOCKER_LABELS, defaultGetIssueLabels, issueHoldsForUat } from '../../../lib/cloister/auto-merge-eligibility.js';
import { buildConflictRepairPrompt, deliverRepair } from '../../../lib/cloister/conflict-repair.js';
import { probeBranchConflictPaths } from '../../../lib/cloister/conflict-gate.js';
import { resolveIssueFeedbackTarget, surfaceIssueFeedbackNeedsYou } from '../../../lib/cloister/feedback-target.js';
import { targetFoldersState } from '../../../lib/cloister/local-merge.js';
import { appendPipelineEntry, readPipelineJournal } from '../../../lib/cloister/pipeline-journal.js';
import { listReviewRunRecords, newestDispatch, newestVerdictFor } from '../../../lib/cloister/review-run-records.js';
import { isDeaconGloballyPaused, isFlywheelRequireUatBeforeMerge } from '../../../lib/overdeck/control-settings.js';
import { localRepositoryOf, localReviewStateOf, readLocalHeads, readLocalReview, type LocalRepository } from '../../../lib/overdeck/derived-local-review.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { isIssueOurs } from '../../../lib/projects/responsible.js';
import { isIssueResting } from '../../../lib/projects/resting-issue.js';
import { issueStaysLocal } from '../../../lib/projects/stays-local.js';
import { listWorkspaces } from '../../../lib/workspaces/resolver.js';
import type { TriggerMergeRequest, TriggerMergeResult } from '../routes/workspaces/merge-strike.js';
import { getDerivedIssueState } from './derived-issue-state.js';

/** How long an unchanged issue rests after an answer of "not now". */
export const LOCAL_MERGE_RETRY_MS = 10 * 60_000;

const SOURCE = 'local-auto-merge';

export interface LocalAutoMergeDeps {
  listWorkspaces?: () => ReadonlyArray<{ issueId?: string | null; path: string }>;
  readLabels?: (issueId: string) => Promise<string[]>;
  /** Whether the ticket is still open; the derived state of the issue by default. */
  isOpen?: (issueId: string) => Promise<boolean>;
  merge?: (issueId: string, request: TriggerMergeRequest) => Promise<TriggerMergeResult>;
  resolveTarget?: typeof resolveIssueFeedbackTarget;
  deliver?: typeof deliverRepair;
  surfaceNeedsYou?: typeof surfaceIssueFeedbackNeedsYou;
}

/** The answer of "not now" per issue: what it was about, and when it came. */
const resting = new Map<string, { state: string; at: number }>();
let activeTick: Promise<string[]> | null = null;

export function __resetLocalAutoMergeForTests(): void {
  resting.clear();
  activeTick = null;
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** A closed ticket ends the issue, whatever its records say. */
async function defaultIsOpen(issueId: string): Promise<boolean> {
  const { state } = await getDerivedIssueState(issueId);
  return state === 'ready' || state === 'in-review';
}

async function defaultMerge(issueId: string, request: TriggerMergeRequest): Promise<TriggerMergeResult> {
  const { triggerMerge } = await import('../routes/workspaces/merge-ops.js');
  return triggerMerge(issueId, request);
}

/** When the newest review approved `head`, or null. */
function approvedAt(issueId: string, head: string): number | null {
  const reviews = listReviewRunRecords(issueId);
  const dispatch = newestDispatch(reviews);
  const verdict = dispatch ? newestVerdictFor(reviews, dispatch.record.runId, dispatch.index) : null;
  return verdict?.verdict === 'APPROVED' && verdict.anchor === head ? verdict.recordedAt : null;
}

interface MergeSettings {
  readonly auto_merge_default?: unknown;
  readonly requireUat: boolean;
}

function mergeSettings(issueId: string): MergeSettings {
  const project = resolveProjectFromIssueSync(issueId);
  return { auto_merge_default: project ? getProjectSync(project.projectKey)?.auto_merge_default : undefined, requireUat: isFlywheelRequireUatBeforeMerge() };
}

/** Why the settings or a label leave this merge to a person, or null. An unreadable label holds: it could be one of these. */
async function heldBy(issueId: string, settings: MergeSettings, readLabels: (issueId: string) => Promise<string[]>): Promise<string | null> {
  try {
    const labels = await readLabels(issueId);
    const blocker = BLOCKER_LABELS.find((label) => labels.includes(label));
    if (blocker) return `the ticket has the label ${blocker}`;
    const holds = await issueHoldsForUat(issueId, settings, settings.requireUat, { getIssueLabels: async () => labels, strict: true });
    return holds ? 'its merge waits for a person' : null;
  } catch (error) {
    return `its labels could not be read: ${messageOf(error)}`;
  }
}

async function mergeReady(issueId: string, repo: LocalRepository, head: string, deps: LocalAutoMergeDeps): Promise<string | null> {
  if (process.env.OVERDECK_DISABLE_AUTO_MERGE === '1') return null;
  const approved = approvedAt(issueId, head);
  if (approved === null || Date.now() - approved < AUTO_MERGE_COOLDOWN_MS) return null;

  const settings = mergeSettings(issueId);
  const stateNow = async () => JSON.stringify([settings, await readLocalHeads(repo), await targetFoldersState(repo)]);
  const last = resting.get(issueId);
  if (last && Date.now() - last.at < LOCAL_MERGE_RETRY_MS && last.state === await stateNow()) return null;
  const rest = async (reason: string): Promise<string> => {
    resting.set(issueId, { state: await stateNow(), at: Date.now() });
    return `not merged: ${reason}`;
  };

  const held = await heldBy(issueId, settings, deps.readLabels ?? defaultGetIssueLabels);
  if (held) return rest(held);
  if (!await (deps.isOpen ?? defaultIsOpen)(issueId)) return null;
  const result = await (deps.merge ?? defaultMerge)(issueId, { kind: 'normal', expectedHeadSha: head });
  if (result.deferred) return null; // Another merge runs; the next tick asks again.
  if (!result.success) return rest(result.error ?? 'the merge gave no reason');
  resting.delete(issueId);
  return `merged ${head.slice(0, 8)}`;
}

/** Send the work agent the repair for this pair of commits, once. The journal keeps that over a restart. */
async function sendConflictRepair(issueId: string, workspacePath: string, repo: LocalRepository, head: string, target: string, deps: LocalAutoMergeDeps): Promise<string | null> {
  if (process.env.OVERDECK_DISABLE_CONFLICT_REPAIR === '1' || isDeaconGloballyPaused()) return null;
  const pair = { head: head.slice(0, 8), target: target.slice(0, 8) };
  const sent = readPipelineJournal(workspacePath).some(({ type, data }) =>
    (type === 'conflict.repair-requested' || type === 'conflict.repair-escalated') && data?.head === pair.head && data?.target === pair.target);
  if (sent || !await (deps.isOpen ?? defaultIsOpen)(issueId)) return null;

  const journal = (type: 'conflict.repair-requested' | 'conflict.repair-escalated', data: Record<string, unknown>) =>
    appendPipelineEntry(workspacePath, { type, issueId, source: SOURCE, data: { ...pair, ...data } });
  const escalate = async (reason: string): Promise<string> => {
    await (deps.surfaceNeedsYou ?? surfaceIssueFeedbackNeedsYou)(issueId, `Its approved branch conflicts with ${repo.targetBranch}, and its work agent could not be reached: ${reason}`, pair);
    journal('conflict.repair-escalated', { reason });
    return `conflict repair not delivered: ${reason}`;
  };

  const to = await (deps.resolveTarget ?? resolveIssueFeedbackTarget)(issueId);
  if ('waitsForMemory' in to) return null; // Nothing is journaled, so the next pass asks again.
  if ('needsYou' in to) return escalate(to.reason);
  const { paths } = await probeBranchConflictPaths(issueId, workspacePath, repo.targetBranch, { targetCommit: target });
  const prompt = buildConflictRepairPrompt({ issueId, head: pair.head, conflictPaths: paths, localTarget: repo.targetBranch });
  try {
    const outcome = await (deps.deliver ?? deliverRepair)(to.agentId, prompt, `conflict-repair:${issueId.toLowerCase()}:${pair.head}:${pair.target}`);
    if (!outcome.delivered && !outcome.queuedToMail) return await escalate(outcome.reason ?? 'the message was not accepted');
  } catch (error) {
    return escalate(messageOf(error));
  }
  journal('conflict.repair-requested', { agentId: to.agentId, conflictPaths: paths });
  return `sent the conflict repair for ${pair.head} to ${to.agentId}`;
}

async function tickIssue(issueId: string, workspacePath: string, deps: LocalAutoMergeDeps): Promise<string | null> {
  const repo = localRepositoryOf(issueId);
  const review = repo ? await readLocalReview(issueId) : undefined;
  if (!repo || !review || review.merged || review.reviewState !== 'approved') return null;
  if (getIssuePause(issueId).status !== 'unpaused') return null;
  if (localReviewStateOf(review) === 'ready') return mergeReady(issueId, repo, review.head, deps);
  if (review.mergeable !== false) return null;
  const { target } = await readLocalHeads(repo);
  return target === null ? null : sendConflictRepair(issueId, workspacePath, repo, review.head, target, deps);
}

async function tick(deps: LocalAutoMergeDeps): Promise<string[]> {
  const actions: string[] = [];
  const seen = new Set<string>();
  for (const workspace of (deps.listWorkspaces ?? listWorkspaces)()) {
    const issueId = workspace.issueId?.toUpperCase();
    if (!issueId || seen.has(issueId) || !issueStaysLocal(issueId) || !existsSync(workspace.path) || isIssueResting(issueId) || !isIssueOurs(issueId)) continue;
    seen.add(issueId);
    try {
      const action = await tickIssue(issueId, workspace.path, deps);
      if (action) actions.push(`${issueId}: ${action}`);
    } catch (error) {
      actions.push(`${issueId}: ${messageOf(error)}`);
    }
  }
  for (const issueId of resting.keys()) if (!seen.has(issueId)) resting.delete(issueId);
  for (const action of actions) console.log(`[local-auto-merge] ${action}`);
  return actions;
}

/** One pass over the stays-local issues, one after the other. A pass that still runs is joined, not doubled. */
export function runLocalAutoMergeTick(deps: LocalAutoMergeDeps = {}): Promise<string[]> {
  if (isPeerDashboardProcess()) return Promise.resolve([]);
  activeTick ??= tick(deps).finally(() => { activeTick = null; });
  return activeTick;
}
