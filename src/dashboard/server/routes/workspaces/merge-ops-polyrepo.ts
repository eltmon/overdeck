/**
 * Polyrepo merge-set merge path of `runMerge` (merge-ops.ts), extracted for
 * PAN-6944. It owns everything a polyrepo merge does once runMerge holds the
 * project's merge slot: resolve the merge set, check every member against its
 * reviewed head, bring members up to date, run per-repo gates, wait until all
 * members can merge, then merge each member's review artifact.
 *
 * The caller's closures (`setStatus`, `refuseMerge`, `advanceQueue`) and
 * `completePendingOperation` are passed in, so status writes and queue
 * advancement behave as before and no import cycle is added.
 */
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { waitForGitLab } from '../../../../lib/gitlab-quota/gate.js';
import { acceptanceMergeRefusal } from '../../../../lib/cloister/factory-proof-load.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import { reviewedHeadsForMerge } from '../../../../lib/cloister/reviewed-heads-record.js';
import { workspaceRootGitEnv } from '../../../../lib/git/trusted-git-env.js';
import { toFeatureIdent } from '../../../../lib/workspace-config.js';
import { loadWorkspaceEnvForProject } from '../../../../lib/workspace-env.js';
import { restoreReclaimedStack } from '../../../../lib/workspace/stack-restore.js';
import type { MergeRunPatch } from '../../services/merge-queue-service.js';
import { bringMembersUpToDate, doorMemberGit, doorMergeChainRefusal, memberConflictMessage, type MemberToUpdate } from './polyrepo-member-update.js';
import { awaitPolyrepoMergeReady, disarmPolyrepoMembers, disarmPolyrepoMembersOutcome, type PolyrepoMember } from './polyrepo-merge-readiness.js';
import { mergeSetHead, mergeSetHeadChanged, resolveMergeSetMembers, unknownReviewedRepos } from './polyrepo-merge-members.js';
import { dirtyTreeRefusal, polyrepoHeadMoved, polyrepoMergeHeads, polyrepoMergeStart, readRepoHeads, readWorkspaceHead } from './merge-target.js';
import { ensureAgentReadyForMerge, type TriggerMergeResult } from './merge-strike.js';

type ProjectWorkspace = NonNullable<ProjectConfig['workspace']>;
/** A project config whose workspace is a polyrepo with its repos listed (runMerge's guard). */
export type PolyrepoProjectConfig = ProjectConfig & { workspace: ProjectWorkspace & { repos: NonNullable<ProjectWorkspace['repos']> } };

export interface PolyrepoMergeContext {
  issueId: string;
  approvedHead: string | null;
  workspacePath: string;
  projectPath: string;
  projectConfig: PolyrepoProjectConfig;
  setStatus: (issueId: string, patch: MergeRunPatch) => void;
  refuseMerge: (error: string) => TriggerMergeResult;
  advanceQueue: () => void;
  /** `completePendingOperation` from ../workspaces.js, passed in so this module adds no import cycle. */
  completePendingOperation: (issueId: string, error: string | null) => void;
}

export async function runPolyrepoMerge(ctx: PolyrepoMergeContext): Promise<TriggerMergeResult> {
  const { issueId, approvedHead, workspacePath, projectPath, projectConfig, setStatus, refuseMerge, advanceQueue, completePendingOperation } = ctx;
  console.log(`[merge] Polyrepo detected for ${issueId}, coordinating merge set...`);
  const { upsertMergeSet, withRepoState } = await import('../../../../lib/merge-set.js');
  const { runQualityGates } = await import('../../../../lib/cloister/validation.js');
  const { getForgeAdapter } = await import('../../../../lib/forge.js');
  const { messageAgent } = await import('../../../../lib/agents.js');
  // PAN-3917: which repos still need merging is asked of the forge and git HERE, on every attempt (PAN-6070: shared with the merge-set gate).
  const preflight = await waitForGitLab(() => resolveMergeSetMembers(issueId));
  if ('missing' in preflight) {
    setStatus(issueId, { phase: 'failed', notes: preflight.missing });
    completePendingOperation(issueId, preflight.missing);
    return { success: false, statusCode: 400, error: preflight.missing };
  }
  let mergeSet = preflight.mergeSet;
  // PAN-5963 backstop: a reviewed repo outside the set would be skipped and the set called merged.
  const reviewedForSet = await reviewedHeadsForMerge(issueId);
  const unknownRepos = unknownReviewedRepos(reviewedForSet, mergeSet);
  if (unknownRepos.length > 0) return refuseMerge(`Cannot merge: the review approved ${unknownRepos.join(', ')}, which the merge set for ${issueId} does not include, so the merge would skip it`);
  // PAN-6070 review: on the preflight this merge acts on, a skipped member whose reviewed change its target lacks holds an automatic merge.
  const vanished = approvedHead && 'heads' in reviewedForSet ? await (await import('../../services/merge-set-gate.js')).vanishedReviewedChange(preflight, reviewedForSet.heads) : null;
  if (vanished) return { ...refuseMerge(`Cannot merge: ${vanished}`), refused: true };

  if (preflight.blockers.length > 0) {
    const error = preflight.blockers.join('; ');
    mergeSet = { ...mergeSet, status: 'failed', updatedAt: new Date().toISOString() };
    upsertMergeSet(mergeSet);
    setStatus(issueId, { phase: 'failed', notes: error });
    completePendingOperation(issueId, error);
    return { success: false, statusCode: 409, error };
  }
  upsertMergeSet(mergeSet);
  const activeRepos = preflight.activeRepos;

  if (activeRepos.length === 0) {
    mergeSet = { ...mergeSet, status: 'merged', updatedAt: new Date().toISOString() };
    upsertMergeSet(mergeSet);
    setStatus(issueId, {
      phase: 'merged', notes: null
    });
    completePendingOperation(issueId, null);
    const { postMergeLifecycle } = await import('../../../../lib/cloister/merge-agent.js');
    advanceQueue();
    await postMergeLifecycle(issueId, projectPath);
    return {
      success: true, statusCode: 200, message: `No changed repos remain for ${issueId}`,
      outcome: 'merged', repos: [],
    };
  }

  // PAN-5782, PAN-5786: each repo merges only the head the server recorded for its approval (or its checked rebase).
  const reviewed = await reviewedHeadsForMerge(issueId);
  // PAN-6070 (D6): an automatic merge whose approval is gone or changed is refused (its row blocks), not failed.
  if ('refusal' in reviewed) return approvedHead ? { ...refuseMerge(reviewed.refusal), refused: true } : refuseMerge(reviewed.refusal);
  if (approvedHead && mergeSetHead(reviewed.anchor) !== approvedHead) return { ...refuseMerge(mergeSetHeadChanged(mergeSetHead(reviewed.anchor), approvedHead)), refused: true };
  // PAN-5963: check membership again on the read the merge acts on; an approval can land between the reads.
  const unknownAfterReview = unknownReviewedRepos(reviewed, mergeSet);
  if (unknownAfterReview.length > 0) return refuseMerge(`Cannot merge: the review approved ${unknownAfterReview.join(', ')}, which the merge set for ${issueId} does not include, so the merge would skip it`);
  const agentId = `agent-${issueId.toLowerCase()}`;

  mergeSet = {
    ...mergeSet,
    status: 'merging',
    updatedAt: new Date().toISOString(),
  };
  upsertMergeSet(mergeSet);

  const mergeResults: Array<{
    repo: string;
    success: boolean;
    message: string;
    testsStatus?: string;
  }> = [];
  // PAN-5815: the door's push runs the repo's pre-push hook, which may take minutes. PAN-5814: no replace refs.
  // PAN-6735: each member's git and gh/glab run through the git dir its registered checkout records, never the member's .git file.
  const memberEnvs = new Map<string, NodeJS.ProcessEnv>();
  const memberEnv = (repoKey: string): NodeJS.ProcessEnv => {
    const env = memberEnvs.get(repoKey);
    if (!env) throw new Error(`Refused to run git in ${repoKey}: it has no trusted git environment`);
    return env;
  };
  const repoGit = (repoKey: string) => async (args: string) => doorMemberGit(join(workspacePath, repoKey), memberEnv(repoKey))(args);
  // PAN-5815: the head each repo's review approval recorded; every check of what merges compares with it.
  const reviewedHeads = new Map<string, string>();
  const doorMembers: MemberToUpdate[] = [];

  for (const repo of activeRepos) {
    const repoWorkspacePath = join(workspacePath, repo.repoKey);
    if (!existsSync(repoWorkspacePath) || !existsSync(join(repoWorkspacePath, '.git'))) {
      const error = `Workspace repo ${repo.repoKey} is missing`;
      mergeResults.push({ repo: repo.repoKey, success: false, message: error });
      continue;
    }
    try {
      memberEnvs.set(repo.repoKey, await workspaceRootGitEnv(issueId, { repoKey: repo.repoKey, dir: repoWorkspacePath }));
    } catch (envErr) {
      return refuseMerge(envErr instanceof Error ? envErr.message : String(envErr));
    }

    // PAN-5780, PAN-5782, PAN-5815, PAN-5814: every repo must be at its recorded reviewed head, or that head plus clean merges of the target and bookkeeping-only commits.
    const start = await polyrepoMergeStart(repoGit(repo.repoKey), repo, issueId, reviewed.heads);
    if ('refusal' in start) return refuseMerge(`${repo.repoKey}: ${start.refusal}`);
    reviewedHeads.set(repo.repoKey, start.reviewedHead);
    doorMembers.push({ repoKey: repo.repoKey, sourceBranch: repo.sourceBranch, targetBranch: repo.targetBranch, reviewedHead: start.reviewedHead, pushedHead: start.head, workspaceHead: start.workspace, unpushed: start.unpushed });
  }

  if (mergeResults.some(result => !result.success)) {
    const failedDetails = mergeResults.filter(r => !r.success).map(r => `${r.repo}: ${r.message}`).join('; ');
    const error = `Polyrepo merge prerequisites failed for ${issueId}: ${failedDetails}`;
    setStatus(issueId, { phase: 'failed', notes: error });
    completePendingOperation(issueId, error);
    return { success: false, statusCode: 400, error, repos: mergeResults };
  }

  // PAN-5815: the door merges the target into every repo that is behind, itself; the work agent is never asked to rebase.
  setStatus(issueId, { step: 'rebasing', notes: 'Bringing every repo up to date with its target branch…' });
  const update = await bringMembersUpToDate(doorMembers, repoGit, repoKey => dirtyTreeRefusal(repoGit(repoKey), `${repoKey}'s workspace`));
  if ('refusal' in update) return refuseMerge(update.refusal);
  if ('conflicts' in update) {
    for (const { repoKey } of update.conflicts) mergeSet = withRepoState(mergeSet, repoKey, { rebaseStatus: 'failed' });
    upsertMergeSet(mergeSet);
    const conflicted = update.conflicts.map(({ repoKey, files }) => `${repoKey} (${files.slice(0, 5).join(', ') || 'unnamed paths'})`).join(', ');
    let told: string;
    try {
      told = (await ensureAgentReadyForMerge(issueId, workspacePath, memberConflictMessage(issueId, update.conflicts), { agentId })).detail;
    } catch (agentErr) {
      told = `The work agent could not be told (${agentErr instanceof Error ? agentErr.message : String(agentErr)}).`;
    }
    return refuseMerge(`Cannot merge: merging the target branch conflicts in ${conflicted}; no repo was changed. `
      + `Resolve it with \`pan sync-main ${issueId}\`, push, and re-request review. ${told}`);
  }
  for (const repo of activeRepos) mergeSet = withRepoState(mergeSet, repo.repoKey, { rebaseStatus: 'passed' });
  upsertMergeSet(mergeSet);
  if (update.merged.length > 0) console.log(`[merge] ${issueId}: merged the target branch into ${update.merged.join(', ')} and pushed`);

  // PAN-5773: each repo merges, pinned, the workspace HEAD its gates verify (re-checked after them).
  const polyHeads = await polyrepoMergeHeads(activeRepos, repo => readRepoHeads(repoGit(repo.repoKey), repo.sourceBranch, `${repo.repoKey}'s workspace`));
  if ('refusal' in polyHeads) return refuseMerge(polyHeads.refusal);
  // PAN-5815: every head that merges is checked again, after the last push, against its reviewed head.
  for (const repo of activeRepos) {
    const refusal = await doorMergeChainRefusal(repoGit(repo.repoKey), {
      repoKey: repo.repoKey, reviewedHead: reviewedHeads.get(repo.repoKey)!, head: polyHeads.heads.get(repo.repoKey)!, targetBranch: repo.targetBranch,
    });
    if (refusal) return refuseMerge(refusal);
  }
  setStatus(issueId, { phase: 'verifying', notes: null });
  // PAN-2461: gates must run with rendered placeholders and the workspace ROOT.
  // The previous call passed the repo subdir (doubling gate.path → <ws>/fe/fe)
  // and no placeholders (docker exec hit the literal "myn-{{FEATURE_FOLDER}}-fe-1").
  const featureFolder = basename(workspacePath);
  const gatePlaceholders = {
    FEATURE_NAME: featureFolder.replace(/^feature-/, ''),
    FEATURE_IDENT: toFeatureIdent(featureFolder.replace(/^feature-/, '')),
    FEATURE_FOLDER: featureFolder,
    BRANCH_NAME: `feature/${featureFolder.replace(/^feature-/, '')}`,
    COMPOSE_PROJECT: `${basename(projectPath)}-${featureFolder}`,
    DOMAIN: projectConfig?.workspace?.dns?.domain || 'localhost',
    PROJECT_NAME: basename(projectPath),
    PROJECT_PATH: projectPath,
    PROJECTS_DIR: dirname(projectPath),
    WORKSPACE_PATH: workspacePath,
  };

  for (const repo of activeRepos) {
    const repoConfig = projectConfig.workspace.repos.find(configRepo => configRepo.name === repo.repoKey);
    const gateIdentifiers = new Set<string>([
      repo.repoKey,
      repoConfig?.path || '',
    ].filter(Boolean));
    const gates = Object.fromEntries(
      Object.entries(projectConfig.quality_gates || {}).filter(
        ([, gate]) => gate.path && gateIdentifiers.has(gate.path)
      )
    );

    mergeSet = withRepoState(mergeSet, repo.repoKey, { repoVerification: 'running' });
    upsertMergeSet(mergeSet);

    if (Object.keys(gates).length === 0) {
      mergeSet = withRepoState(mergeSet, repo.repoKey, { repoVerification: 'skipped' });
      upsertMergeSet(mergeSet);
      continue;
    }

    await restoreReclaimedStack({ issueId, workspacePath, trigger: 'verification' }); // PAN-5250: container gates exec into the stack
    const gateResults = await runQualityGates(gates, workspacePath, 'pre_push', {
      placeholders: { ...gatePlaceholders, CHANGED_BASE: `origin/${repo.targetBranch}` },
      workspaceEnv: loadWorkspaceEnvForProject(projectConfig, workspacePath),
    });
    const failedGate = gateResults.find(result => !result.passed && result.required !== false);
    if (failedGate) {
      // PAN-5809: name an infra-unavailable gate's reason (e.g. its workspace container is not running).
      const error = `Polyrepo post-rebase verification failed for ${repo.repoKey} at ${failedGate.name}${failedGate.infraUnavailable && failedGate.error ? `: ${failedGate.error}` : ''}`;
      mergeSet = withRepoState(mergeSet, repo.repoKey, { repoVerification: 'failed' });
      upsertMergeSet(mergeSet);
      // PAN-6070 (D6): infrastructure that is down (a stopped container) is retried by an automatic merge.
      const retryable = !!approvedHead && !!failedGate.infraUnavailable;
      setStatus(issueId, { phase: retryable ? 'queued' : 'failed', notes: error });
      completePendingOperation(issueId, error);
      return { success: false, statusCode: 500, error, ...(retryable ? { retryable: true } : {}) };
    }

    mergeSet = withRepoState(mergeSet, repo.repoKey, { repoVerification: 'passed' });
    upsertMergeSet(mergeSet);
  }

  const polyMoved = await polyrepoHeadMoved(polyHeads.heads, repoKey => readWorkspaceHead(repoGit(repoKey)));
  if (polyMoved) return refuseMerge(polyMoved);
  // PAN-6514: re-check acceptance evidence at every repo's reviewed head before any member is armed.
  const acceptanceRefusal = await acceptanceMergeRefusal(issueId, [...reviewedHeads].map(([repoKey, sha]) => ({ repoKey, sha })));
  if (acceptanceRefusal) return { ...refuseMerge(acceptanceRefusal), refused: true };
  setStatus(issueId, { phase: 'merging' });
  // PAN-5826: merge no member until every member can merge now; on a failure, disarm and report.
  // PAN-6070: an automatic merge needs a pipeline that ran, except on a member that declares `ci: none`, as the gate allows.
  const strictPipeline = (repoKey: string) => !!approvedHead && projectConfig?.workspace?.repos?.find(configRepo => configRepo.name === repoKey)?.ci !== 'none';
  const members: PolyrepoMember[] = activeRepos.map(repo => ({
    repoKey: repo.repoKey, forge: repo.forge, artifactUrl: repo.artifactUrl, artifactId: repo.artifactId,
    cwd: join(workspacePath, repo.repoKey), env: memberEnv(repo.repoKey), head: polyHeads.heads.get(repo.repoKey), ...(strictPipeline(repo.repoKey) ? { requirePipelineRun: true } : {}),
  }));
  // PAN-6070 review: an automatic attempt checks once, unless it just pushed a target merge, which it must land in this attempt (D9).
  const notReady = await awaitPolyrepoMergeReady(members, getForgeAdapter, approvedHead && update.merged.length === 0 ? { timeoutMs: 0 } : {});
  if (notReady) {
    const disarmed = await disarmPolyrepoMembersOutcome(members, new Set(), getForgeAdapter);
    const error = `${notReady} (${disarmed.report})`;
    // PAN-6070 (D6): members still pending when the wait ran out defer an automatic merge, unless one landed (or is unknown): a half-landed set fails.
    if (!approvedHead || !notReady.startsWith('Cannot merge: after ') || disarmed.merged.length + disarmed.unknown.length > 0) return refuseMerge(error);
    setStatus(issueId, { phase: 'queued', notes: error });
    completePendingOperation(issueId, error);
    return { success: false, statusCode: 409, error, deferred: true, outcome: 'queued' };
  }
  for (const repo of activeRepos) {
    const repoWorkspacePath = join(workspacePath, repo.repoKey);
    try {
      mergeSet = withRepoState(mergeSet, repo.repoKey, { repoMerge: 'merging' });
      upsertMergeSet(mergeSet);
      await getForgeAdapter(repo.forge).mergeReviewArtifact({
        forge: repo.forge,
        url: repo.artifactUrl,
        id: repo.artifactId,
        cwd: repoWorkspacePath,
        env: memberEnv(repo.repoKey),
        method: 'squash',
        matchHeadCommit: polyHeads.heads.get(repo.repoKey),
        ...(strictPipeline(repo.repoKey) ? { requirePipelineRun: true } : {}),
      });
      mergeSet = withRepoState(mergeSet, repo.repoKey, { repoMerge: 'merged' });
      upsertMergeSet(mergeSet);
      mergeResults.push({
        repo: repo.repoKey,
        success: true,
        message: `Merged via ${repo.forge}`,
      });
    } catch (mergeErr) {
      const error = (mergeErr as { message?: string }).message || 'Artifact merge failed';
      mergeSet = withRepoState(mergeSet, repo.repoKey, { repoMerge: 'failed' });
      upsertMergeSet(mergeSet);
      mergeResults.push({ repo: repo.repoKey, success: false, message: error });
      break;
    }
  }

  const failedRepos = mergeResults.filter(r => !r.success);

  if (failedRepos.length > 0) {
    const landed = new Set(mergeResults.filter(r => r.success).map(r => r.repo));
    const error = `Polyrepo merge failed for: ${failedRepos
      .map(r => `${r.repo} (${r.message})`)
      .join(', ')}. ${await disarmPolyrepoMembers(members, landed, getForgeAdapter)}`;
    mergeSet = {
      ...mergeSet,
      status: 'failed',
      updatedAt: new Date().toISOString(),
    };
    upsertMergeSet(mergeSet);
    setStatus(issueId, { phase: 'failed', notes: error });
    completePendingOperation(issueId, error);
    return { success: false, statusCode: 500, error, repos: mergeResults };
  }

  mergeSet = {
    ...mergeSet,
    status: 'merged',
    updatedAt: new Date().toISOString(),
  };
  upsertMergeSet(mergeSet);
  setStatus(issueId, { phase: 'merged', notes: null });
  completePendingOperation(issueId, null);

  const { postMergeLifecycle } = await import('../../../../lib/cloister/merge-agent.js');
  advanceQueue();
  await postMergeLifecycle(issueId, projectPath);

  return {
    success: true,
    statusCode: 200,
    message: `Polyrepo merge complete for ${issueId}`,
    outcome: 'merged',
    repos: mergeResults,
  };
}
