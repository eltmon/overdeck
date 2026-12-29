/**
 * PAN-7128 WI-15: the operator-push patrol's tick.
 *
 * For every workspace whose journal holds an open push wait and whose issue is
 * not paused, each tick:
 *
 * - `push` wait: compares the local tracking refs with the recorded remote
 *   tips (no remote read), and reads the remote at most once per
 *   `OPERATOR_PUSH_REMOTE_READ_MS` per issue. When either may show the push,
 *   `settleOperatorPush` observes it and aligns the workspace.
 * - `pull-request` wait: at most once per `OPERATOR_PUSH_REMOTE_READ_MS`, asks
 *   the forge for the branch's open pull request. When one exists and is not a
 *   draft, the issue's conversations link it and the registered review
 *   starter starts verification with source `operator-push`; its
 *   `review.requested` entry closes the wait.
 *
 * A workspace without a wait, a `nothing-to-push` wait and a paused issue run
 * no git. The GitHub webhook starts review on `opened` through the same
 * starter, so a covered repository does not wait for this tick. The host
 * (`operator-push-patrol.ts`) owns the timer and the process-wide skips;
 * every I/O here is injectable.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { getIssuePause, type IssuePause } from '../agents/agent-state.js';
import { getForgeAdapter } from '../forge.js';
import { resolveTrustedWorkspaceRepoRoots, type TrustedWorkspaceRepoRoot } from '../git/trusted-git-env.js';
import { decisionRead } from '../github-state/decision-read.js';
import { gitHubLocalState } from '../github-state/local-state.js';
import { openOrOwn } from '../github-state/own-part.js';
import { gitHubRepoForListing } from '../overdeck/github-listing-repos.js';
import { linkCreatedPullRequestToIssueConversations } from '../overdeck/conversation-pull-requests.js';
import { resolveProjectReposForIssue } from '../project-repos.js';
import { listOurWorkspaces } from '../workspaces/ours.js';
import type { WorkspaceRow } from '../workspaces/types.js';
import { settleOperatorPush, type SettleOperatorPushResult } from './operator-push-observe.js';
import { readOperatorPushWait, type OperatorPushWait } from './operator-push-wait.js';
import { getRequestReviewStarter } from './request-review-pipeline.js';

const execFileAsync = promisify(execFile);

export const OPERATOR_PUSH_INTERVAL_MS = 60_000;
export const OPERATOR_PUSH_REMOTE_READ_MS = 180_000;

export interface OperatorPullRequest { url: string; draft: boolean }

export interface OperatorPushTickDeps {
  listWorkspaces?: () => Pick<WorkspaceRow, 'issueId' | 'path'>[];
  readWait?: (workspacePath: string) => OperatorPushWait | null;
  getIssuePause?: (issueId: string) => IssuePause;
  /** True when a local tracking ref already differs from a recorded remote tip. Runs no remote read. */
  trackingRefsMoved?: (issueId: string, workspacePath: string, wait: OperatorPushWait) => Promise<boolean>;
  settle?: (issueId: string, workspacePath: string) => Promise<SettleOperatorPushResult>;
  /** The branch's open pull request in any of the issue's repositories, or null. */
  findPullRequest?: (issueId: string, workspacePath: string) => Promise<OperatorPullRequest | null>;
  linkPullRequest?: (issueId: string, url: string, workspacePath: string) => void;
  startReview?: (issueId: string) => Promise<unknown>;
  now?: () => number;
  log?: (message: string) => void;
}

/** When each issue last read its remote. In memory: a restart reads at once, which is harmless. */
const lastRemoteRead = new Map<string, number>();
const inFlight = new Set<string>();

export function __resetOperatorPushTickStateForTests(): void {
  lastRemoteRead.clear();
  inFlight.clear();
}

async function defaultTrackingRefsMoved(issueId: string, workspacePath: string, wait: OperatorPushWait): Promise<boolean> {
  const roots = await resolveTrustedWorkspaceRepoRoots(issueId, workspacePath);
  for (const repo of wait.repos) {
    const root = roots.find((candidate) => candidate.repoKey === repo.repoKey) ?? roots.find((candidate) => candidate.dir === repo.dir);
    if (!root) continue;
    const tip = await execFileAsync('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${repo.branch}`], { cwd: root.dir, env: root.gitEnv, encoding: 'utf-8' })
      .then(({ stdout }) => stdout.trim(), () => '');
    if (tip && tip !== repo.remoteTip) return true;
  }
  return false;
}

/** PAN-7396: the local GitHub state says whether the branch has an open pull request that is no draft; GitHub is asked only about one that is there. */
async function mayHaveReadyPullRequest(root: TrustedWorkspaceRepoRoot): Promise<boolean> {
  const local = gitHubLocalState();
  if (!local) return true;
  const repository = await gitHubRepoForListing(root.dir).catch(() => null);
  if (!repository) return true;
  const open = openOrOwn(local, repository);
  if (!open) {
    void local.refresh({ repository });
    return false; // Not known yet: the next tick looks again.
  }
  return open.value.some((pr) => !pr.fromFork && !pr.isDraft && pr.headBranch === root.sourceBranch);
}

async function defaultFindPullRequest(issueId: string, workspacePath: string): Promise<OperatorPullRequest | null> {
  const forgeByKey = new Map((resolveProjectReposForIssue(issueId) ?? []).map((repo) => [repo.repoKey, repo.forge]));
  const roots: TrustedWorkspaceRepoRoot[] = await resolveTrustedWorkspaceRepoRoots(issueId, workspacePath);
  for (const root of roots) {
    const forge = forgeByKey.get(root.repoKey) ?? 'github';
    if (forge === 'github' && !(await mayHaveReadyPullRequest(root))) continue;
    const adapter = getForgeAdapter(forge);
    const read = async () => {
      const artifact = await adapter.discoverArtifact({ sourceBranch: root.sourceBranch, cwd: root.dir, env: root.gitEnv });
      if (!artifact?.url) return null;
      const readiness = await adapter.readMergeReadiness({ forge: adapter.forge, url: artifact.url, id: artifact.id, cwd: root.dir })
        .catch(() => null);
      return { url: artifact.url, readiness };
    };
    const found = forge === 'github' ? await decisionRead({ kind: 'operator-push', subject: issueId.toUpperCase() }, read) : await read();
    if (!found) continue;
    const { url, readiness } = found;
    const draft = readiness !== null && 'reason' in readiness && readiness.reason === 'is a draft';
    return { url, draft };
  }
  return null;
}

async function defaultStartReview(issueId: string): Promise<unknown> {
  const starter = getRequestReviewStarter();
  if (!starter) throw new Error('no review starter is registered in this process');
  return starter(issueId, { source: 'operator-push' });
}

async function tickWorkspace(issueId: string, workspacePath: string, deps: OperatorPushTickDeps, actions: string[]): Promise<void> {
  const wait = (deps.readWait ?? readOperatorPushWait)(workspacePath);
  if (!wait || wait.status === 'nothing-to-push') return;
  if ((deps.getIssuePause ?? getIssuePause)(issueId).status !== 'unpaused') return;
  const now = (deps.now ?? Date.now)();
  const remoteDue = now - (lastRemoteRead.get(issueId) ?? Number.NEGATIVE_INFINITY) >= OPERATOR_PUSH_REMOTE_READ_MS;

  if (wait.status === 'push') {
    const moved = await (deps.trackingRefsMoved ?? defaultTrackingRefsMoved)(issueId, workspacePath, wait);
    if (!moved && !remoteDue) return;
    lastRemoteRead.set(issueId, now);
    const result = await (deps.settle ?? settleOperatorPush)(issueId, workspacePath);
    // A waiting answer is logged too, so "merge origin/<branch>" or "still waiting" has a surface.
    actions.push(result.kind === 'settled' ? `${issueId}: the operator's push arrived` : `${issueId}: ${result.message}`);
    return;
  }

  if (!remoteDue) return;
  lastRemoteRead.set(issueId, now);
  const pr = await (deps.findPullRequest ?? defaultFindPullRequest)(issueId, workspacePath);
  if (!pr || pr.draft) return;
  (deps.linkPullRequest ?? linkCreatedPullRequestToIssueConversations)(issueId, pr.url, workspacePath);
  const outcome = await (deps.startReview ?? defaultStartReview)(issueId) as { started?: boolean; reason?: string; error?: string } | undefined;
  actions.push(outcome?.started === false
    ? `${issueId}: pull request ${pr.url} found; review not started (${outcome.error ?? outcome.reason ?? 'refused'})`
    : `${issueId}: pull request ${pr.url} found; review started`);
}

/** One patrol pass; returns a line per action taken. Never throws for one workspace. */
export async function tickOperatorPush(deps: OperatorPushTickDeps = {}): Promise<string[]> {
  const log = deps.log ?? console.log;
  const actions: string[] = [];
  let workspaces: Pick<WorkspaceRow, 'issueId' | 'path'>[];
  try {
    workspaces = (deps.listWorkspaces ?? listOurWorkspaces)();
  } catch (error) {
    log(`[operator-push] could not list workspaces: ${error instanceof Error ? error.message : String(error)}`);
    return actions;
  }
  for (const { issueId, path } of workspaces) {
    if (!issueId || !path || inFlight.has(issueId)) continue;
    inFlight.add(issueId);
    try {
      await tickWorkspace(issueId, path, deps, actions);
    } catch (error) {
      log(`[operator-push] ${issueId}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      inFlight.delete(issueId);
    }
  }
  return actions;
}
