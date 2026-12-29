/**
 * PAN-6698 WI-6: where waits read PR and CI state. Phase 2 answers from data
 * the dashboard already keeps: the cached PR listing, and the commit ring
 * webhooks and the CI reader fill. The GitHub state store of phase 4 implements
 * the same interface (`store-source.ts`) and answers only in `serve` mode.
 *
 * A read may start a GitHub call (a listing whose TTL passed, a CI read that is
 * due). It is shared and spaced, so a wait races it against its deadline and
 * never cancels it.
 */
import { pullRequestKeyId, type CiStateView, type PrStateView, type PullRequestKey, type PullRequestSnapshot } from '@overdeck/contracts';

import { resolveProjectForRepo } from '../../../../lib/ci/project-ci-observation.js';
import { activeGitHubPause } from '../../../../lib/github-quota/pause-gate.js';
import { polyrepoMemberPathsForRepo } from '../../../../lib/overdeck/github-listing-repos.js';
import { isPartialListing, readRepoPullRequests, type GhPrRow } from '../../../../lib/overdeck/pr-listing.js';
import { readProjectGitHubRows } from '../../../../lib/overdeck/project-pr-listing.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../../../../lib/projects.js';
import { githubPullRequestKeyFromUrl, readGithubPullRequest, readPullRequestSnapshotNow, snapshotFromGhRow } from '../pull-request-sync-service.js';
import { confirmChecks, type ConfirmChecks } from '../pr-checks-confirm.js';
import { githubStateChanges } from './changes.js';
import { holdCi, needsConfirmation, refreshCi, type CiReaderDeps } from './ci-reader.js';
import { ciHeadOf, ciSuitesOf, ciVerdictOf, commitRecord, greenCommitsOf, readBranchRecord } from './commit-ring.js';
import type { CiJudgement } from './predicates.js';
import { readProjectCi } from './project-ci-view.js';

export { emitRepoChange, githubStateChanges, repoChangeKey } from './changes.js';
export type { CiStateView, PrStateView } from '@overdeck/contracts';

export interface GitHubStateSource {
  /** Null when the PR does not exist. Rejects with `GitHubStateUnavailable` when GitHub could not be read. */
  readPr(key: PullRequestKey): Promise<PrStateView | null>;
  /** Null when nothing is known about the branch yet. */
  readCi(repository: string, branch: string, sha?: string): Promise<CiStateView | null>;
  /** Calls `listener` when the key may have changed. */
  onChange(key: string, listener: () => void): () => void;
  /** Keeps a key fresh until released; only the state store needs it for a PR key. */
  holdInterest(key: string): () => void;
  /** The PR of an issue's feature branch: the open one, else the newest. */
  findIssuePr(issueId: string): Promise<PullRequestKey | null>;
}

export class GitHubStateUnavailable extends Error {
  override readonly name = 'GitHubStateUnavailable';
}

/** `ci:<owner>/<repo>@<branch>[#<sha>]`. */
export function ciInterestKey(repository: string, branch: string, sha?: string): string {
  return `ci:${repository}@${branch}${sha ? `#${sha}` : ''}`;
}

/** `pr:<host>/<owner>/<repo>#<number>`. */
export function prInterestKey(key: PullRequestKey): string {
  return `pr:${pullRequestKeyId({ ...key, host: key.host.toLowerCase(), repository: key.repository.toLowerCase() })}`;
}

const CI_KEY = /^ci:([^@]+)@(.+?)(?:#([0-9a-f]{40}))?$/i;

/** What the predicate needs from a view; null while the view cannot be judged. */
export function ciJudgementOf(view: CiStateView): CiJudgement | null {
  if (view.sha === null || view.hasCiWorkflow === null || view.firstSeenAt === null) return null;
  return {
    sha: view.sha,
    ciSuites: view.suites.filter((suite) => suite.isCi).map(({ id, workflowPath, status, conclusion }) => (
      // A suite no read has tied to a workflow supersedes nothing.
      { id: Number(id), workflow: workflowPath ?? `suite:${id}`, status, conclusion }
    )),
    firstSeenAt: Date.parse(view.firstSeenAt),
    head: view.headSha && view.headFirstSeenAt ? { sha: view.headSha, firstSeenAt: Date.parse(view.headFirstSeenAt) } : null,
    confirmed: view.confirmed,
    hasCiWorkflow: view.hasCiWorkflow,
  };
}

/** A PR outside every listing is read alone at most this often. */
const UNLISTED_PR_READ_MS = 60_000;

/** What the commit ring knows about a branch, or about one commit of it; `projected` fills the head of an empty ring. */
export function ciViewOf(
  repository: string,
  branch: string,
  sha: string | undefined,
  projected: { headSha: string; updatedAt: string } | null,
): CiStateView | null {
  const record = readBranchRecord(repository, branch);
  if (!record && !projected) return null;
  const head = ciHeadOf(record);
  const target = sha ?? head?.sha ?? projected?.headSha ?? null;
  const commit = target ? record?.commits.get(target) : undefined;
  const deciding = new Set(record && commit ? ciSuitesOf(record, commit).map((suite) => suite.id) : []);
  const iso = (ms: number | undefined) => (ms === undefined ? null : new Date(ms).toISOString());
  return {
    repository,
    branch,
    headSha: head?.sha ?? projected?.headSha ?? null,
    sha: target,
    suites: [...(commit?.suites.values() ?? [])].map(({ id, workflowPath, name, status, conclusion }) => ({ id, workflowPath, name, status, conclusion, isCi: deciding.has(id) })),
    hasCiWorkflow: record?.hasCiWorkflow ?? null,
    verdict: ciVerdictOf(record),
    greenCommits: greenCommitsOf(record),
    firstSeenAt: iso(commit?.firstSeenAt),
    headFirstSeenAt: iso(head?.firstSeenAt),
    confirmed: target !== null && !needsConfirmation(repository, branch, target),
    version: record?.version ?? 0,
    observedAt: iso(record?.checkedAt ?? undefined) ?? projected?.updatedAt ?? new Date().toISOString(),
  };
}

export interface ExistingDataSourceDeps {
  readListing?: (projectPath: string) => Promise<readonly GhPrRow[] | null>;
  readUnlisted?: (key: PullRequestKey) => Promise<GhPrRow | null>;
  listingPath?: (repository: string) => Promise<string | null>;
  confirmChecks?: ConfirmChecks;
  ci?: CiReaderDeps;
}

/** The checkout whose cached listing holds the repository's PRs; null for an unregistered repository. */
async function defaultListingPath(repository: string): Promise<string | null> {
  const resolved = resolveProjectForRepo(repository);
  const project = resolved ? getProjectSync(resolved.projectKey) : null;
  if (project && project.workspace?.type !== 'polyrepo') return project.path;
  return (await polyrepoMemberPathsForRepo(repository))[0] ?? null;
}

/** Whether a registered project tracks the repository. */
export async function isRegisteredRepository(repository: string): Promise<boolean> {
  return resolveProjectForRepo(repository) !== null || (await polyrepoMemberPathsForRepo(repository)).length > 0;
}

export function existingDataSource(deps: ExistingDataSourceDeps = {}): GitHubStateSource {
  const readListing = deps.readListing ?? readRepoPullRequests;
  const readUnlisted = deps.readUnlisted ?? readGithubPullRequest;
  const listingPath = deps.listingPath ?? defaultListingPath;
  const confirm = deps.confirmChecks ?? confirmChecks;
  const views = new Map<string, { view: PrStateView; fingerprint: string }>();
  const unlisted = new Map<string, { at: number; read: Promise<PrStateView | null> }>();

  const observe = (id: string, key: PullRequestKey, snapshot: PullRequestSnapshot, headSha: string | null): PrStateView => {
    const fingerprint = JSON.stringify([{ ...snapshot, syncedAt: '' }, headSha]);
    const previous = views.get(id);
    const view: PrStateView = {
      key, snapshot, headSha, observedAt: snapshot.syncedAt,
      version: previous ? previous.view.version + (previous.fingerprint === fingerprint ? 0 : 1) : 1,
    };
    views.set(id, { view, fingerprint });
    return view;
  };

  const readAlone = async (id: string, key: PullRequestKey): Promise<PrStateView | null> => {
    let headSha: string | null = null;
    const snapshot = await readPullRequestSnapshotNow(key, async (wanted) => {
      const row = await readUnlisted(wanted);
      headSha = row?.headRefOid ?? null;
      return row;
    }, undefined, confirm);
    if (snapshot) return observe(id, key, snapshot, headSha);
    // `gh` failed. Only a PR never seen, with GitHub readable, reads as unknown.
    const known = views.get(id)?.view;
    if (known) return known;
    if (activeGitHubPause('user', 'graphql', Date.now(), 'graphql')) throw new GitHubStateUnavailable('GitHub GraphQL reads are paused');
    return null;
  };

  return {
    async readPr(rawKey) {
      const key: PullRequestKey = { host: rawKey.host.toLowerCase(), repository: rawKey.repository.toLowerCase(), number: rawKey.number };
      const id = `${key.host}/${key.repository}#${key.number}`;
      const path = key.host === 'github.com' ? await listingPath(key.repository) : null;
      const rows = path ? await readListing(path) : [];
      const row = rows?.find((candidate) => candidate.number === key.number);
      if (row) {
        const previous = views.get(id)?.view.snapshot;
        return observe(id, key, await confirm(key, row, snapshotFromGhRow(row, new Date().toISOString(), previous)), row.headRefOid ?? null);
      }
      if (rows === null) {
        const known = views.get(id)?.view;
        if (known) return known;
        throw new GitHubStateUnavailable(`the pull request listing of ${key.repository} could not be read`);
      }
      const last = unlisted.get(id);
      if (last && Date.now() - last.at < UNLISTED_PR_READ_MS) return last.read;
      const read = readAlone(id, key);
      unlisted.set(id, { at: Date.now(), read });
      read.catch(() => unlisted.delete(id));
      return read;
    },

    async readCi(repository, branch, sha) {
      if (sha) commitRecord(repository, branch, sha);
      await refreshCi(repository, branch, sha, { held: false }, deps.ci);
      const project = resolveProjectForRepo(repository);
      const projected = project && project.branch === branch ? readProjectCi(project.projectKey) : null;
      return ciViewOf(repository, branch, sha, projected);
    },

    onChange(key, listener) {
      githubStateChanges.on(key, listener);
      return () => { githubStateChanges.off(key, listener); };
    },

    holdInterest(key) {
      const match = CI_KEY.exec(key);
      return match ? holdCi(match[1]!, match[2]!, match[3], deps.ci) : () => undefined;
    },

    async findIssuePr(issueId) {
      const project = resolveProjectFromIssueSync(issueId);
      if (!project) return null;
      const branch = `feature/${issueId.toLowerCase()}`;
      let mayBeMissing = false;
      const rows = await readProjectGitHubRows(project.projectPath, async (repoPath) => {
        const listed = await readListing(repoPath);
        if (listed && isPartialListing(listed, branch)) mayBeMissing = true;
        return listed;
      });
      if (rows === null) throw new GitHubStateUnavailable(`the pull request listing of ${project.projectKey} could not be read`);
      const candidates = rows.filter((row) => row.headRefName?.toLowerCase() === branch);
      const newest = (list: readonly GhPrRow[]) => [...list].sort((a, b) => (b.number ?? 0) - (a.number ?? 0))[0];
      const row = newest(candidates.filter((candidate) => (candidate.state ?? '').toUpperCase() === 'OPEN')) ?? newest(candidates);
      if (!row && mayBeMissing) throw new GitHubStateUnavailable(`GitHub has not said yet whether ${branch} has a pull request`);
      const key = row?.url ? githubPullRequestKeyFromUrl(row.url) : null;
      return key ? { host: key.host, repository: key.repository, number: key.number } : null;
    },
  };
}

let shared: GitHubStateSource | null = null;
let serving: GitHubStateSource | null = null;

/** PAN-6698: the state store answers instead, while `github_reader.mode` is `serve`. Returns the function that takes it back. */
export function serveGitHubStateFrom(source: GitHubStateSource): () => void {
  serving = source;
  return () => { if (serving === source) serving = null; };
}

/** The process's one source, so every wait shares its caches and spacing. */
export function githubStateSource(): GitHubStateSource {
  if (serving) return serving;
  shared ??= existingDataSource();
  return shared;
}
