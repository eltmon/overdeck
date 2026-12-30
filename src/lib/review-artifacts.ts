import { exec } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { findPlanSync } from './xbrief/io.js';
import { externalReviewPlanPath } from './xbrief/external-review-plan.js';
import { promisify } from 'node:util';
import { getForgeAdapter } from './forge.js';
import { workspaceRootGitEnv } from './git/trusted-git-env.js';
import {
  ensureMergeSetForIssue,
  memberWorkspaceRoot,
  upsertMergeSet,
  withRepoArtifactUrl,
  withRepoState,
  type MergeSet,
  type MergeSetRepoState,
} from './merge-set.js';
import { emitActivityEntry } from './activity-logger.js';
import { linkCreatedPullRequestToIssueConversations } from './overdeck/conversation-pull-requests.js';
import { issuePushPolicy } from './projects/push-policy.js';
import { assertTicketNotHeld } from './projects/separate-tickets-hold.js';
import { buildPullRequestText, type PullRequestText } from './pull-request-text.js';

const execAsync = promisify(exec);

export interface ReviewArtifactCreationResult {
  mergeSet: MergeSet | null;
  artifacts: Array<{
    repoKey: string;
    created: boolean;
    skipped: boolean;
    url?: string;
    id?: string;
  }>;
}

function getRepoWorkspacePath(workspacePath: string, mergeSet: MergeSet, repo: MergeSetRepoState): string {
  return mergeSet.workspaceType === 'polyrepo'
    ? join(workspacePath, repo.repoKey)
    : workspacePath;
}

async function repoHasChanges(repoWorkspacePath: string, targetBranch: string, env: NodeJS.ProcessEnv): Promise<boolean> {

  try {
    await execAsync(`git fetch origin ${targetBranch}`, {
      cwd: repoWorkspacePath,
      encoding: 'utf-8',
      timeout: 30000,
      env,
    });
  } catch {
    // Non-fatal. Diff may still work from local refs.
  }

  try {
    await execAsync(`git diff --quiet origin/${targetBranch}...HEAD`, {
      cwd: repoWorkspacePath,
      encoding: 'utf-8',
      timeout: 15000,
      env,
    });
    return false;
  } catch (err: any) {
    if (typeof err?.code === 'number' && err.code === 1) return true;
    return true;
  }
}

/** Create or update the review artifacts (PRs/MRs) for every repo in an issue's merge set. */
export async function createReviewArtifactsForIssue(
  issueId: string,
  workspacePath: string
): Promise<ReviewArtifactCreationResult> {
  assertTicketNotHeld(issueId); // PAN-8020
  let mergeSet = ensureMergeSetForIssue(issueId);
  if (!mergeSet) {
    return { mergeSet: null, artifacts: [] };
  }

  const planPath = externalReviewPlanPath(issueId, workspacePath) ?? findPlanSync(workspacePath);
  const artifacts: ReviewArtifactCreationResult['artifacts'] = [];
  const refusals: unknown[] = [];

  // getMergeSet and ensureMergeSetForIssue always set the layout of a stored set.
  const members = mergeSet.layout === 'members';
  // PAN-7128: only the operator opens an operator-push issue's pull request; Overdeck only finds it.
  const operatorPush = issuePushPolicy(issueId) === 'operator';
  // Every member's pull request has the same text, from the home, which comes first.
  let memberText: PullRequestText | undefined;
  for (const repo of mergeSet.repos) {
    let repoWorkspacePath = getRepoWorkspacePath(workspacePath, mergeSet, repo);
    // PAN-6850: git and the forge CLI run through the registered git dir. A checkout that has none
    // fails the call, after the other repositories' artifacts are made and stored. PAN-6944: a member
    // is found by exact key, and a missing member worktree is a refusal, never a skipped row.
    let env: NodeJS.ProcessEnv | undefined;
    if (members || existsSync(join(repoWorkspacePath, '.git'))) {
      try {
        const root = members
          ? memberWorkspaceRoot(issueId, workspacePath, repo.repoKey)
          : { repoKey: repo.repoKey, dir: repoWorkspacePath };
        repoWorkspacePath = root.dir;
        env = await workspaceRootGitEnv(issueId, root);
      } catch (error) {
        refusals.push(error);
        continue;
      }
    }
    const hasChanges = env !== undefined && await repoHasChanges(repoWorkspacePath, repo.targetBranch, env);

    if (!hasChanges) {
      mergeSet = withRepoState(mergeSet, repo.repoKey, {
        repoReview: 'skipped',
        repoTests: 'skipped',
        rebaseStatus: 'skipped',
        repoVerification: 'skipped',
        repoMerge: 'skipped',
      });
      artifacts.push({ repoKey: repo.repoKey, created: false, skipped: true });
      continue;
    }

    const text = memberText ?? await buildPullRequestText(issueId, { workspacePath, dir: repoWorkspacePath, targetBranch: repo.targetBranch, env, planPath });
    if (members) memberText = text;
    const adapter = getForgeAdapter(repo.forge);
    const artifact = operatorPush
      ? await adapter.discoverArtifact({ sourceBranch: repo.sourceBranch, cwd: repoWorkspacePath, env })
      : await adapter.createReviewArtifact({
        ...text,
        sourceBranch: repo.sourceBranch,
        targetBranch: repo.targetBranch,
        cwd: repoWorkspacePath,
        env,
      });
    if (!artifact) {
      artifacts.push({ repoKey: repo.repoKey, created: false, skipped: true });
      continue;
    }

    if (artifact.url) {
      mergeSet = withRepoArtifactUrl(mergeSet, repo.repoKey, artifact.url, artifact.id);
      linkCreatedPullRequestToIssueConversations(issueId, artifact.url, workspacePath);
    }
    mergeSet = withRepoState(mergeSet, repo.repoKey, {
      artifactId: artifact.id,
      repoReview: 'pending',
      repoTests: 'pending',
      rebaseStatus: 'pending',
      repoVerification: 'pending',
      repoMerge: 'pending',
    });
    if (artifact.created) {
      const repoSuffix = mergeSet.repos.length > 1 ? ` (${repo.repoKey})` : '';
      emitActivityEntry({
        source: 'ship',
        level: 'info',
        audience: 'timeline',
        message: `Merge request created for ${issueId}${repoSuffix}`,
        details: artifact.url,
        issueId,
      });
    }
    artifacts.push({
      repoKey: repo.repoKey,
      created: artifact.created,
      skipped: false,
      url: artifact.url,
      id: artifact.id,
    });
  }

  mergeSet = {
    ...mergeSet,
    status: 'reviewing',
    updatedAt: new Date().toISOString(),
  };
  upsertMergeSet(mergeSet);
  if (refusals.length > 0) throw refusals[0];

  return { mergeSet, artifacts };
}
