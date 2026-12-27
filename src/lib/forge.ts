import { exec, type ExecOptionsWithStringEncoding } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { unlink, writeFile } from 'node:fs/promises';
import { Effect, Data } from 'effect';
import {
  getPullRequestState,
  listPullRequestsForHead,
  mergePullRequestWithApp,
  parsePullRequestRef,
  type GitHubPullRequestRef,
  type GitHubPullRequestState,
} from './github-app.js';
import { appCoversRepo } from './github-app-installations.js';
import { retryTransientForgeOp } from './forge-transient.js';
import { isBurstPause } from './github-quota/pause-gate.js';
import { runGh } from './github-quota/run-gh.js';
import { watchRepository } from './github-state/repository-watch.js';
import { gitLabCall, GitLabRateLimitedError } from './gitlab-quota/gate.js';
import { selectPullRequestForHead } from './github-pr-selection.js';
import { ownProjectMergeRequests, ownRepositoryRows } from './pr-head-repository.js';
import {
  cancelGitLabAutoMerge,
  gitLabMergeReadiness,
  mergeGitLabMrNow,
  urlHost,
  viewGitLabMr,
  type AutoMergeCancel,
  type MergeReadiness,
} from './forge-gitlab-merge.js';

export type { AutoMergeCancel, MergeReadiness } from './forge-gitlab-merge.js';

/** A forge (GitHub or GitLab) review-artifact operation failed. */
class ForgeError extends Data.TaggedError('ForgeError')<{
  readonly forge: 'github' | 'gitlab';
  readonly operation: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

const execAsync = promisify(exec);
const FORGE_OBSERVATION_TIMEOUT_MS = 30000;
export const GITHUB_MERGE_TIMEOUT_MS = 15 * 60 * 1000;

export type ForgeType = 'github' | 'gitlab';

/**
 * Parse a review-artifact URL into its forge type and numeric identifier.
 * Detection is by path pattern (not host) so self-hosted GitLab is supported.
 * Returns `null` for unrecognised input.
 */
export function parseArtifactRef(
  url: string | undefined,
): { forge: ForgeType; number: number } | null {
  if (!url) return null;

  const gitlabMatch = url.match(/\/-\/merge_requests\/(\d+)(?:$|[/?#])/);
  if (gitlabMatch) {
    return { forge: 'gitlab', number: Number.parseInt(gitlabMatch[1], 10) };
  }

  const githubMatch = url.match(/\/pull\/(\d+)(?:$|[/?#])/);
  if (githubMatch) {
    return { forge: 'github', number: Number.parseInt(githubMatch[1], 10) };
  }

  return null;
}

export interface ReviewArtifactRef {
  forge: ForgeType;
  url?: string;
  id?: string;
}

export interface CreateReviewArtifactInput {
  title: string;
  body?: string;
  sourceBranch: string;
  targetBranch: string;
  cwd?: string;
  repository?: string;
  /**
   * PAN-6702: the environment for `gh`/`glab`, which run git in `cwd`: an issue workspace's trusted
   * git environment (`trustedGitEnv`), so the CLI never reads the workspace's `.git` file.
   */
  env?: NodeJS.ProcessEnv;
}

export interface CreateReviewArtifactResult extends ReviewArtifactRef {
  created: boolean;
  /** Merged lookups: the artifact's head commit when the forge reports it. */
  headSha?: string;
  /**
   * Merged lookups (GitHub PAN-5964, GitLab PAN-5990): the PR's or MR's base
   * branch, its merge commit, and whether it came from a fork, when the forge
   * reports them. The closed-issue reaper refuses a merge it cannot prove with
   * all three (`mergedIntoTargetRefusal`, PAN-5979).
   */
  baseRefName?: string;
  mergeCommitOid?: string;
  isCrossRepository?: boolean;
  /** Merged lookups: when the PR or MR merged (PAN-7123). */
  mergedAt?: string;
}

/** `gh` returns `mergeCommit` as `{ oid }`; REST returns the bare sha. */
function ghMergeCommitOid(mergeCommit: unknown): string | undefined {
  if (typeof mergeCommit === 'string') return mergeCommit || undefined;
  const oid = (mergeCommit as { oid?: unknown } | null | undefined)?.oid;
  return typeof oid === 'string' && oid.length > 0 ? oid : undefined;
}

type GhMergedPr = {
  url?: string; number?: number; state?: string; mergedAt?: string | null;
  headRefOid?: string; baseRefName?: string; headRefName?: string;
  mergeCommit?: { oid?: string } | string | null; isCrossRepository?: boolean | null;
};

/** The merged-lookup facts of a `gh` PR row. */
function ghMergedFacts(pr: GhMergedPr): Pick<CreateReviewArtifactResult, 'headSha' | 'baseRefName' | 'mergeCommitOid' | 'isCrossRepository' | 'mergedAt'> {
  return {
    headSha: pr.headRefOid,
    baseRefName: pr.baseRefName,
    mergeCommitOid: ghMergeCommitOid(pr.mergeCommit),
    isCrossRepository: typeof pr.isCrossRepository === 'boolean' ? pr.isCrossRepository : undefined,
    ...(pr.mergedAt ? { mergedAt: pr.mergedAt } : {}),
  };
}

export interface MergeReviewArtifactInput extends ReviewArtifactRef {
  method?: 'merge' | 'squash' | 'rebase';
  cwd?: string;
  repository?: string;
  /**
   * #3983: merge only if the PR head is still this commit. A push after the
   * caller's last read then fails the merge instead of landing unseen code.
   */
  matchHeadCommit?: string;
  /**
   * PAN-6070: an automatic merge needs a pipeline that ran. A GitLab head
   * pipeline that is `manual` or `skipped` then reads as pending, not ready,
   * in `readMergeReadiness` and in the merge's own wait.
   */
  requirePipelineRun?: boolean;
  /** PAN-6735: the environment for `gh`/`glab` (`CreateReviewArtifactInput.env`). */
  env?: NodeJS.ProcessEnv;
}

/** The pinned head as a CLI-safe SHA, or null when none was asked for. */
function pinnedHeadSha(input: MergeReviewArtifactInput): string | null {
  if (!input.matchHeadCommit) return null;
  if (!/^[0-9a-f]{7,40}$/i.test(input.matchHeadCommit)) {
    throw new Error(`Refusing to merge: ${input.matchHeadCommit} is not a commit SHA`);
  }
  return input.matchHeadCommit.toLowerCase();
}

export interface CommentOnArtifactInput extends ReviewArtifactRef {
  body: string;
  cwd?: string;
  repository?: string;
  /** PAN-6735: the environment for `gh`/`glab` (`CreateReviewArtifactInput.env`). */
  env?: NodeJS.ProcessEnv;
}

export interface ApproveReviewArtifactInput extends ReviewArtifactRef {
  cwd?: string;
  repository?: string;
  /** PAN-6735: the environment for `gh`/`glab` (`CreateReviewArtifactInput.env`). */
  env?: NodeJS.ProcessEnv;
}

export interface DiscoverArtifactInput {
  sourceBranch: string;
  cwd?: string;
  repository?: string;
  /** PAN-6772: the environment for `gh`/`glab` (`CreateReviewArtifactInput.env`). */
  env?: NodeJS.ProcessEnv;
}

export interface FindMergedArtifactInput extends DiscoverArtifactInput {
  artifactUrl?: string;
  artifactId?: string;
  targetBranch?: string;
  headSha?: string;
}

export interface ForgeAdapter {
  readonly forge: ForgeType;
  createReviewArtifact(input: CreateReviewArtifactInput): Promise<CreateReviewArtifactResult>;
  /** Merges now or throws; never leaves a deferred (auto) merge armed (PAN-5826). */
  mergeReviewArtifact(input: MergeReviewArtifactInput): Promise<void>;
  /** PAN-5826: whether the artifact can merge right now, read without merging it. */
  readMergeReadiness(input: MergeReviewArtifactInput): Promise<MergeReadiness>;
  /** PAN-5826: cancel a deferred (auto) merge armed on the artifact, and say what was found. */
  cancelAutoMerge(input: ApproveReviewArtifactInput): Promise<AutoMergeCancel>;
  commentOnArtifact(input: CommentOnArtifactInput): Promise<void>;
  approveReviewArtifact(input: ApproveReviewArtifactInput): Promise<void>;
  discoverArtifact(input: DiscoverArtifactInput): Promise<CreateReviewArtifactResult | null>;
  findMergedArtifact(input: FindMergedArtifactInput): Promise<CreateReviewArtifactResult | null>;
}

async function withBodyFile<T>(body: string | undefined, prefix: string, fn: (bodyFile?: string) => Promise<T>): Promise<T> {
  if (!body) return fn(undefined);

  const bodyFile = join(tmpdir(), `${prefix}-${Date.now()}.md`);
  await writeFile(bodyFile, body, 'utf-8');
  try {
    return await fn(bodyFile);
  } finally {
    await unlink(bodyFile).catch(() => {});
  }
}

function buildRepositoryFlag(repository?: string): string {
  return repository ? ` --repo ${repository}` : '';
}

/** `gh` argv for a value the shell command interpolated bare: an empty one adds no argument. */
const optionalArg = (value?: string): string[] => (value ? [value] : []);
const repoArgs = (repository?: string): string[] => (repository ? ['--repo', repository] : []);

function buildGitHubReviewTarget(input: Pick<MergeReviewArtifactInput | CommentOnArtifactInput, 'url' | 'id'>): string {
  return input.url || input.id || '';
}

function buildGitLabReviewTarget(input: Pick<MergeReviewArtifactInput | CommentOnArtifactInput, 'url' | 'id'>): string {
  return input.id || input.url || '';
}

function gitLabMrTarget(input: ReviewArtifactRef & { cwd?: string; repository?: string; env?: NodeJS.ProcessEnv }) {
  return { target: buildGitLabReviewTarget(input), cwd: input.cwd, repository: input.repository, ...(input.env ? { env: input.env } : {}) };
}

function parseRepository(repository: string | undefined): { owner: string; repo: string } | null {
  const [owner, repo] = (repository ?? '').split('/');
  return owner && repo ? { owner, repo } : null;
}

async function getExistingGitHubArtifact(
  branchName: string,
  cwd?: string,
  repository?: string,
  env?: NodeJS.ProcessEnv,
): Promise<CreateReviewArtifactResult | null> {
  const parsedRepo = parseRepository(repository);
  if (parsedRepo && await appCoversRepo(parsedRepo.owner, parsedRepo.repo)) {
    const prs = await listPullRequestsForHead(parsedRepo.owner, parsedRepo.repo, branchName, 'all');
    // Open-only (PAN-4263): the REST list sorts by creation, so prs[0] could be a newer closed PR.
    const pr = selectPullRequestForHead(prs, { includeClosed: false });
    if (!pr) return null;
    return {
      forge: 'github',
      created: false,
      url: pr.url ?? `https://github.com/${parsedRepo.owner}/${parsedRepo.repo}/pull/${pr.number}`,
      id: String(pr.number),
    };
  }

  // PAN-4263: a gh failure (rate limit, network, auth) is not "no PR". Only
  // gh's own "no pull requests found" answer means absence; anything else throws.
  let stdout: string;
  try {
    ({ stdout } = await runGh(
      ['pr', 'view', ...optionalArg(branchName), ...repoArgs(repository), '--json', 'url,number,state'],
      { caller: 'merge', cwd, timeout: FORGE_OBSERVATION_TIMEOUT_MS, env },
    ));
  } catch (err: any) {
    const stderr = String(err?.stderr ?? '');
    if (/no pull requests found for branch/i.test(stderr)) return null;
    if (err?.killed) throw new Error(`gh pr view ${branchName} timed out after ${FORGE_OBSERVATION_TIMEOUT_MS}ms`, { cause: err });
    throw new Error(`gh pr view ${branchName} failed: ${stderr.trim() || err?.message || String(err)}`, { cause: err });
  }
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  const parsed = JSON.parse(trimmed) as { url?: string; number?: number; state?: string };
  // discoverArtifact means "the open artifact"; closed and merged PRs belong to findMergedArtifact.
  if (parsed.state !== 'OPEN') return null;
  return {
    forge: 'github',
    created: false,
    url: parsed.url,
    id: parsed.number ? String(parsed.number) : undefined,
  };
}

/** PAN-5824: run one `glab` command line through the GitLab rate-limit gate. `artifactUrl` names the host when the caller has it. */
function glabExec(
  command: string,
  options: ExecOptionsWithStringEncoding,
  artifactUrl?: string,
): Promise<{ stdout: string; stderr: string }> {
  return gitLabCall({ op: command.split(' ').slice(1, 3).join(' '), host: urlHost(artifactUrl) }, () => execAsync(command, options));
}

async function getExistingGitLabArtifact(
  branchName: string,
  cwd?: string,
  repository?: string,
  env?: NodeJS.ProcessEnv,
): Promise<CreateReviewArtifactResult | null> {
  // PAN-4263: a glab failure is not "no MR"; absence is an empty list.
  let stdout: string;
  try {
    ({ stdout } = await glabExec(
      `glab mr list --source-branch ${branchName}${buildRepositoryFlag(repository)} --output json`,
      { cwd, encoding: 'utf-8', timeout: FORGE_OBSERVATION_TIMEOUT_MS, ...(env ? { env } : {}) },
    ));
  } catch (err: any) {
    if (err instanceof GitLabRateLimitedError) throw err;
    if (err?.killed) throw new Error(`glab mr list timed out after ${FORGE_OBSERVATION_TIMEOUT_MS}ms`, { cause: err });
    throw new Error(`glab mr list failed: ${String(err?.stderr ?? '').trim() || err?.message || String(err)}`, { cause: err });
  }
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  const [existing] = ownProjectMergeRequests(JSON.parse(trimmed) as Array<Pick<GlabMergedMr, 'iid' | 'web_url' | 'source_project_id' | 'target_project_id'>>);
  if (!existing) return null;
  return {
    forge: 'gitlab',
    created: false,
    url: existing.web_url,
    id: existing.iid ? String(existing.iid) : undefined,
  };
}

function matchesCurrentArtifact(
  input: FindMergedArtifactInput,
  artifact: { sourceBranch?: string; targetBranch?: string; headSha?: string },
): boolean {
  return artifact.sourceBranch === undefined || artifact.sourceBranch === input.sourceBranch
    ? (input.targetBranch === undefined || artifact.targetBranch === input.targetBranch)
      && (input.headSha === undefined || artifact.headSha === input.headSha)
    : false;
}

async function findMergedGitHubArtifact(
  input: FindMergedArtifactInput,
): Promise<CreateReviewArtifactResult | null> {
  const parsedRepo = parseRepository(input.repository);
  const parsedId = input.artifactId ? Number.parseInt(input.artifactId, 10) : Number.NaN;
  const parsedUrl = parseArtifactRef(input.artifactUrl);
  const exactNumber = Number.isFinite(parsedId)
    ? parsedId
    : parsedUrl?.forge === 'github' ? parsedUrl.number : undefined;

  if (parsedRepo && await appCoversRepo(parsedRepo.owner, parsedRepo.repo)) {
    if (Number.isFinite(exactNumber)) {
      const state = await getPullRequestState(parsedRepo.owner, parsedRepo.repo, exactNumber!);
      if (!state.merged || !matchesCurrentArtifact(input, {
        sourceBranch: input.sourceBranch,
        targetBranch: state.baseBranch,
        headSha: state.headSha,
      })) return null;
      return {
        forge: 'github',
        created: false,
        url: state.url ?? input.artifactUrl,
        id: String(state.number),
        headSha: state.headSha || undefined,
        baseRefName: state.baseBranch,
        ...(state.mergedAt ? { mergedAt: state.mergedAt } : {}),
      };
    }

    const prs = await listPullRequestsForHead(parsedRepo.owner, parsedRepo.repo, input.sourceBranch, 'all');
    for (const pr of prs.filter((candidate) => candidate.merged === true || candidate.mergedAt != null)) {
      if (input.targetBranch === undefined && input.headSha === undefined) {
        return {
          forge: 'github', created: false,
          url: pr.url ?? `https://github.com/${parsedRepo.owner}/${parsedRepo.repo}/pull/${pr.number}`,
          id: String(pr.number),
          headSha: pr.headSha ?? undefined,
          mergeCommitOid: pr.mergeCommit ?? undefined,
          // `listPullRequestsForHead` drops forks' PRs.
          isCrossRepository: false,
          ...(pr.mergedAt ? { mergedAt: pr.mergedAt } : {}),
        };
      }
      const state = await getPullRequestState(parsedRepo.owner, parsedRepo.repo, pr.number);
      if (state.merged && matchesCurrentArtifact(input, {
        sourceBranch: input.sourceBranch,
        targetBranch: state.baseBranch,
        headSha: state.headSha,
      })) {
        return {
          forge: 'github', created: false, url: state.url ?? pr.url, id: String(pr.number),
          headSha: state.headSha || undefined,
          baseRefName: state.baseBranch,
          mergeCommitOid: pr.mergeCommit ?? undefined,
          // `listPullRequestsForHead` drops forks' PRs.
          isCrossRepository: false,
          ...(pr.mergedAt ? { mergedAt: pr.mergedAt } : {}),
        };
      }
    }
    return null;
  }

  if (Number.isFinite(exactNumber)) {
    const target = input.artifactUrl || input.artifactId!;
    const { stdout } = await runGh(
      ['pr', 'view', target, ...repoArgs(input.repository), '--json', 'url,number,state,mergedAt,headRefOid,baseRefName,headRefName,mergeCommit,isCrossRepository'],
      { caller: 'merge', cwd: input.cwd, timeout: FORGE_OBSERVATION_TIMEOUT_MS, env: input.env },
    );
    const pr = JSON.parse(stdout.trim()) as GhMergedPr;
    if (!pr.mergedAt || !matchesCurrentArtifact(input, {
      sourceBranch: pr.headRefName,
      targetBranch: pr.baseRefName,
      headSha: pr.headRefOid,
    })) return null;
    return {
      forge: 'github', created: false, url: pr.url,
      id: pr.number ? String(pr.number) : input.artifactId, ...ghMergedFacts(pr),
    };
  }

  const { stdout } = await runGh(
    ['pr', 'list', '--state', 'merged', '--head', input.sourceBranch, ...repoArgs(input.repository), '--json', 'url,number,mergedAt,headRefOid,baseRefName,headRefName,mergeCommit,isCrossRepository'],
    { caller: 'merge', cwd: input.cwd, timeout: FORGE_OBSERVATION_TIMEOUT_MS, env: input.env },
  );
  const parsed = JSON.parse(stdout.trim() || '[]') as GhMergedPr[];
  // PAN-5964: `--head` also matches a fork's branch of the same name.
  const merged = ownRepositoryRows(parsed).find((pr) => pr.mergedAt && matchesCurrentArtifact(input, {
    sourceBranch: pr.headRefName,
    targetBranch: pr.baseRefName,
    headSha: pr.headRefOid,
  }));
  return merged ? {
    forge: 'github', created: false, url: merged.url,
    id: merged.number ? String(merged.number) : undefined,
    ...ghMergedFacts(merged),
  } : null;
}

async function findMergedGitLabArtifact(
  input: FindMergedArtifactInput,
): Promise<CreateReviewArtifactResult | null> {
  const parsedId = input.artifactId ? Number.parseInt(input.artifactId, 10) : Number.NaN;
  const parsedUrl = parseArtifactRef(input.artifactUrl);
  const target = Number.isFinite(parsedId)
    ? String(parsedId)
    : parsedUrl?.forge === 'gitlab' ? String(parsedUrl.number) : undefined;
  const command = target
    ? `glab mr view ${target}${buildRepositoryFlag(input.repository)} --output json`
    : `glab mr list --source-branch ${input.sourceBranch}${buildRepositoryFlag(input.repository)} --all --output json`;
  const { stdout } = await glabExec(command, {
    cwd: input.cwd,
    encoding: 'utf-8',
    timeout: FORGE_OBSERVATION_TIMEOUT_MS,
    ...(input.env ? { env: input.env } : {}),
  }, input.artifactUrl);
  const artifacts = (target ? [JSON.parse(stdout.trim())] : JSON.parse(stdout.trim() || '[]')) as GlabMergedMr[];
  // PAN-5990: a fork's MR can share the branch name, as with GitHub; a listed
  // MR known to come from another project is dropped, as `gh pr list` rows are.
  const merged = artifacts.find((artifact) => artifact.state === 'merged'
    && (target !== undefined || glabIsCrossProject(artifact) !== true)
    && matchesCurrentArtifact(input, {
      sourceBranch: artifact.source_branch,
      targetBranch: artifact.target_branch,
      headSha: artifact.sha,
    }));
  return merged ? {
    forge: 'gitlab', created: false, url: merged.web_url,
    id: merged.iid ? String(merged.iid) : input.artifactId,
    headSha: merged.sha,
    baseRefName: merged.target_branch,
    // A merge-commit MR records `merge_commit_sha`; a fast-forward squash
    // records only `squash_commit_sha`. Either is the commit on the target.
    mergeCommitOid: merged.merge_commit_sha || merged.squash_commit_sha || undefined,
    isCrossRepository: glabIsCrossProject(merged),
    ...(merged.merged_at ? { mergedAt: merged.merged_at } : {}),
  } : null;
}

type GlabMergedMr = {
  iid?: number; web_url?: string; state?: string; source_branch?: string;
  target_branch?: string; sha?: string;
  merge_commit_sha?: string | null; squash_commit_sha?: string | null; merged_at?: string | null;
  source_project_id?: number | null; target_project_id?: number | null;
};

/** Whether the MR comes from another project (a fork), or undefined when GitLab does not say. */
function glabIsCrossProject(mr: GlabMergedMr): boolean | undefined {
  if (typeof mr.source_project_id !== 'number' || typeof mr.target_project_id !== 'number') return undefined;
  return mr.source_project_id !== mr.target_project_id;
}

function isTransientGitHubMergeState(state: GitHubPullRequestState): boolean {
  if (state.merged) return false;
  if (state.draft) return false;
  if (state.checksFailed) return false;
  if (state.checksPending) return true;
  if (state.mergeable === null) return true;
  return ['unknown', 'blocked', 'behind', 'unstable', 'has_hooks'].includes(state.mergeableState || '');
}

const githubForgeAdapter: ForgeAdapter = {
  forge: 'github',

  async createReviewArtifact(input) {
    const existing = await getExistingGitHubArtifact(input.sourceBranch, input.cwd, input.repository, input.env);
    if (existing) return existing;

    return withBodyFile(input.body, 'pan-gh-pr-body', async (bodyFile) => {
      const { stdout } = await runGh(
        ['pr', 'create', '--head', input.sourceBranch, '--base', input.targetBranch, '--title', input.title, ...(bodyFile ? ['--body-file', bodyFile] : []), ...repoArgs(input.repository)],
        { caller: 'merge', cwd: input.cwd, timeout: 0, env: input.env },
      );
      const url = stdout.trim().split('\n').pop()?.trim() || stdout.trim();
      // The PR exists now; a failed follow-up lookup must not lose it (PAN-4263).
      const created = await getExistingGitHubArtifact(input.sourceBranch, input.cwd, input.repository, input.env)
        .catch(() => null);
      const parsedNumber = parseArtifactRef(url)?.number;
      return {
        forge: 'github',
        created: true,
        url,
        id: created?.id ?? (parsedNumber !== undefined ? String(parsedNumber) : undefined),
      };
    });
  },

  async mergeReviewArtifact(input) {
    const target = buildGitHubReviewTarget(input);
    const method = input.method || 'squash';
    const pin = pinnedHeadSha(input);
    console.log(`[forge] mergeReviewArtifact: ${input.forge} ${target} method=${method} repo=${input.repository ?? 'default'}${pin ? ` head=${pin.slice(0, 12)}` : ''}`);
    // PAN-5153: the App merges only where it is installed; anything else, or
    // an input without a parseable repository, goes through gh.
    let ref: GitHubPullRequestRef | null = null;
    try { ref = parsePullRequestRef(input); } catch { ref = null; }
    if (!ref || !(await appCoversRepo(ref.owner, ref.repo))) {
      try {
        console.log(`[forge] gh pr merge: executing ${method} merge for ${target}`);
        await runGh(
          ['pr', 'merge', ...optionalArg(target), ...repoArgs(input.repository), `--${method}`, ...(pin ? ['--match-head-commit', pin] : [])],
          { caller: 'merge', cwd: input.cwd, timeout: 0, env: input.env },
        );
        console.log(`[forge] gh pr merge: completed successfully for ${target}`);
        return;
      } catch (err: any) {
        console.error(`[forge] gh pr merge: failed for ${target}: exitCode=${err.code} message=${err.message}`);
        throw err;
      }
    }

    const deadline = Date.now() + GITHUB_MERGE_TIMEOUT_MS;
    console.log(`[forge] mergeReviewArtifact: GitHub App path for ${ref.owner}/${ref.repo}#${ref.number}, timeout=${GITHUB_MERGE_TIMEOUT_MS}ms`);

    // PAN-7396: read when the repository changed, else once a minute, and once more at the end.
    const watch = watchRepository(`${ref.owner}/${ref.repo}`);
    let pausedBefore = false;
    try {
      for (let last = false; ; last = Date.now() >= deadline) {
        const state = await getPullRequestState(ref.owner, ref.repo, ref.number);
        console.log(`[forge] mergeReviewArtifact: PR #${ref.number} state=${state.state} merged=${state.merged} draft=${state.draft} checksFailed=${state.checksFailed}`);

        if (state.merged) return;
        if (state.state !== 'OPEN') {
          throw new Error(`GitHub PR #${ref.number} is closed but not merged`);
        }
        if (state.draft) {
          throw new Error(`GitHub PR #${ref.number} is still marked as draft`);
        }
        if (state.checksFailed) {
          throw new Error(`GitHub PR #${ref.number} has failing required checks`);
        }

        if (pin && state.headSha && !state.headSha.toLowerCase().startsWith(pin) && !pin.startsWith(state.headSha.toLowerCase())) {
          throw new Error(`GitHub PR #${ref.number} head is ${state.headSha.slice(0, 12)}, not the pinned ${pin.slice(0, 12)}`);
        }

        if (isTransientGitHubMergeState(state)) {
          if (last) break;
          await watch.next(deadline);
          continue;
        }

        try {
          const mergeResult = await mergePullRequestWithApp(
            ref.owner,
            ref.repo,
            ref.number,
            method,
            pin ?? (state.headSha || undefined),
          );
          console.log(`[forge] mergePullRequestWithApp: result merged=${mergeResult.merged} for ${ref.owner}/${ref.repo}#${ref.number}`);
          if (mergeResult.merged) return;
        } catch (err: any) {
          const message = String(err?.message || err);
          console.error(`[forge] mergePullRequestWithApp: threw for ${ref.number}: ${message}`);
          // PAN-7625: the read above waits for the end of the pause, and then says what is true after it. A second pause
          // is told to whoever asked for the merge, which is then tried again (`merge-retry.ts`).
          if (!pausedBefore && isBurstPause(err)) {
            pausedBefore = true;
            continue;
          }
          if (
            message.includes('405') ||
            message.includes('409') ||
            message.includes('422') ||
            message.includes('not mergeable') ||
            message.includes('Base branch was modified') ||
            message.includes('required status check') ||
            message.includes('Head branch was modified')
          ) {
            if (last) break;
            await watch.next(deadline);
            continue;
          }
          throw err;
        }
      }
    } finally {
      watch.stop();
    }

    throw new Error(`Timed out waiting for GitHub PR #${ref.number} to become mergeable`);
  },

  // PAN-5826: the merge loop's own tests, read once. A PR the App does not
  // cover goes through gh, which merges or fails and never arms auto-merge.
  async readMergeReadiness(input) {
    let ref: GitHubPullRequestRef | null = null;
    try { ref = parsePullRequestRef(input); } catch { ref = null; }
    if (!ref || !(await appCoversRepo(ref.owner, ref.repo))) return { state: 'ready' };
    const state = await getPullRequestState(ref.owner, ref.repo, ref.number);
    const pin = pinnedHeadSha(input);
    if (state.merged) return { state: 'merged' };
    if (state.state !== 'OPEN') return { state: 'blocked', reason: 'is closed, not open' };
    if (state.draft) return { state: 'blocked', reason: 'is a draft' };
    if (state.checksFailed) return { state: 'blocked', reason: 'has failing required checks' };
    if (pin && state.headSha && !state.headSha.toLowerCase().startsWith(pin) && !pin.startsWith(state.headSha.toLowerCase())) {
      return { state: 'blocked', reason: `head is ${state.headSha.slice(0, 12)}, not the pinned ${pin.slice(0, 12)}` };
    }
    if (isTransientGitHubMergeState(state)) {
      return { state: 'pending', reason: `merge state is ${state.mergeableState || 'not computed yet'}${state.checksPending ? ', checks running' : ''}` };
    }
    return { state: 'ready' };
  },

  // Overdeck never arms GitHub auto-merge, so there is nothing to cancel. PAN-6070 review: it still
  // reads whether the PR merged, so a polyrepo cleanup can tell a half-landed set; a failed read throws.
  async cancelAutoMerge(input) {
    const { stdout } = await runGh(
      ['pr', 'view', ...optionalArg(buildGitHubReviewTarget(input)), ...repoArgs(input.repository), '--json', 'state,mergedAt'],
      { caller: 'merge', cwd: input.cwd, timeout: FORGE_OBSERVATION_TIMEOUT_MS, env: input.env },
    );
    const pr = JSON.parse(stdout.trim()) as { state?: string; mergedAt?: string | null };
    return pr.mergedAt || (pr.state ?? '').toUpperCase() === 'MERGED' ? 'merged' : 'not-armed';
  },

  async commentOnArtifact(input) {
    const target = buildGitHubReviewTarget(input);
    await withBodyFile(input.body, 'pan-gh-pr-comment', async (bodyFile) => {
      await runGh(
        ['pr', 'comment', ...optionalArg(target), ...repoArgs(input.repository), ...(bodyFile ? ['--body-file', bodyFile] : ['--body', input.body])],
        { caller: 'merge', cwd: input.cwd, timeout: 0, env: input.env },
      );
    });
  },

  async approveReviewArtifact(input) {
    const target = buildGitHubReviewTarget(input);
    await runGh(['pr', 'review', ...optionalArg(target), '--approve', ...repoArgs(input.repository)], { caller: 'merge', cwd: input.cwd, timeout: 0, env: input.env });
  },

  async discoverArtifact(input) {
    return retryTransientForgeOp(() => getExistingGitHubArtifact(input.sourceBranch, input.cwd, input.repository, input.env));
  },

  async findMergedArtifact(input) {
    return findMergedGitHubArtifact(input);
  },
};

const gitlabForgeAdapter: ForgeAdapter = {
  forge: 'gitlab',

  async createReviewArtifact(input) {
    const existing = await getExistingGitLabArtifact(input.sourceBranch, input.cwd, input.repository, input.env);
    if (existing) return existing;

    const bodyEnv = input.body ? { PAN_MR_BODY: input.body } : {};
    const bodyFlag = input.body ? ' --description "$PAN_MR_BODY"' : '';
    let stdout: string;
    try {
      ({ stdout } = await glabExec(
        `glab mr create --source-branch ${input.sourceBranch} --target-branch ${input.targetBranch} --title "$PAN_MR_TITLE"${bodyFlag}${buildRepositoryFlag(input.repository)}`,
        { cwd: input.cwd, encoding: 'utf-8', env: { ...(input.env ?? process.env), ...bodyEnv, PAN_MR_TITLE: input.title }, shell: '/bin/bash' }
      ));
    } catch (error: any) {
      const message = String(error?.message ?? error);
      if (message.includes('409') && message.includes('open merge request already exists')) {
        const existingAfterConflict = await getExistingGitLabArtifact(
          input.sourceBranch,
          input.cwd,
          input.repository,
          input.env,
        );
        if (existingAfterConflict) return existingAfterConflict;
      }
      throw error;
    }
    const url = stdout.trim().split('\n').pop()?.trim() || stdout.trim();
    const created = await getExistingGitLabArtifact(input.sourceBranch, input.cwd, input.repository, input.env);
    return {
      forge: 'gitlab',
      created: true,
      url,
      id: created?.id,
    };
  },

  async mergeReviewArtifact(input) {
    // PAN-5826: glab's default --auto-merge=true arms a deferred merge and exits 0.
    await mergeGitLabMrNow(gitLabMrTarget(input), {
      squash: input.method === 'squash' || !input.method,
      pin: pinnedHeadSha(input),
      requirePipelineRun: input.requirePipelineRun,
    });
  },

  async readMergeReadiness(input) {
    return gitLabMergeReadiness(await viewGitLabMr(gitLabMrTarget(input)), pinnedHeadSha(input), { requirePipelineRun: input.requirePipelineRun });
  },

  async cancelAutoMerge(input) {
    return cancelGitLabAutoMerge(gitLabMrTarget(input));
  },

  async commentOnArtifact(input) {
    const target = buildGitLabReviewTarget(input);
    await withBodyFile(input.body, 'pan-gl-mr-comment', async (bodyFile) => {
      const bodyFlag = bodyFile ? ` --message-file "${bodyFile}"` : ` --message "${input.body.replace(/"/g, '\\"')}"`;
      await glabExec(
        `glab mr note ${target}${buildRepositoryFlag(input.repository)}${bodyFlag}`,
        { cwd: input.cwd, encoding: 'utf-8', ...(input.env ? { env: input.env } : {}) },
        input.url,
      );
    });
  },

  async approveReviewArtifact(input) {
    const target = buildGitLabReviewTarget(input);
    await glabExec(
      `glab mr approve ${target}${buildRepositoryFlag(input.repository)}`,
      { cwd: input.cwd, encoding: 'utf-8', ...(input.env ? { env: input.env } : {}) },
      input.url,
    );
  },

  async discoverArtifact(input) {
    return retryTransientForgeOp(() => getExistingGitLabArtifact(input.sourceBranch, input.cwd, input.repository, input.env));
  },

  async findMergedArtifact(input) {
    return findMergedGitLabArtifact(input);
  },
};

export function getForgeAdapter(forge: ForgeType): ForgeAdapter {
  return forge === 'gitlab' ? gitlabForgeAdapter : githubForgeAdapter;
}

// ─── Effect API ───────────────────────────────────────────────────────────────

const wrapForgeOp = <T>(
  forge: ForgeType,
  operation: string,
  thunk: () => Promise<T>,
): Effect.Effect<T, ForgeError> =>
  Effect.tryPromise({
    try: thunk,
    catch: (cause) =>
      new ForgeError({
        forge,
        operation,
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
  });

/** Effect-native createReviewArtifact bound to the adapter for {@link forge}. */
export const createReviewArtifact = (
  forge: ForgeType,
  input: CreateReviewArtifactInput,
): Effect.Effect<CreateReviewArtifactResult, ForgeError> =>
  wrapForgeOp(forge, 'createReviewArtifact', () =>
    getForgeAdapter(forge).createReviewArtifact(input),
  );

/** Effect-native mergeReviewArtifact bound to the adapter for {@link forge}. */
export const mergeReviewArtifact = (
  forge: ForgeType,
  input: MergeReviewArtifactInput,
): Effect.Effect<void, ForgeError> =>
  wrapForgeOp(forge, 'mergeReviewArtifact', () =>
    getForgeAdapter(forge).mergeReviewArtifact(input),
  );

/** Effect-native commentOnArtifact bound to the adapter for {@link forge}. */
export const commentOnArtifact = (
  forge: ForgeType,
  input: CommentOnArtifactInput,
): Effect.Effect<void, ForgeError> =>
  wrapForgeOp(forge, 'commentOnArtifact', () =>
    getForgeAdapter(forge).commentOnArtifact(input),
  );

/** Effect-native approveReviewArtifact bound to the adapter for {@link forge}. */
export const approveReviewArtifact = (
  forge: ForgeType,
  input: ApproveReviewArtifactInput,
): Effect.Effect<void, ForgeError> =>
  wrapForgeOp(forge, 'approveReviewArtifact', () =>
    getForgeAdapter(forge).approveReviewArtifact(input),
  );

/** Effect-native discoverArtifact bound to the adapter for {@link forge}. */
export const discoverArtifact = (
  forge: ForgeType,
  input: DiscoverArtifactInput,
): Effect.Effect<CreateReviewArtifactResult | null, ForgeError> =>
  wrapForgeOp(forge, 'discoverArtifact', () =>
    getForgeAdapter(forge).discoverArtifact(input),
  );
