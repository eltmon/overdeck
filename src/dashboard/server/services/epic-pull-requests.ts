/**
 * The pull requests that count for one ticket of an epic (PAN-7137): every PR
 * on a repository and branch where Overdeck keeps the ticket's work, the PRs
 * adopted for it, and those the operator confirmed (PAN-7138). Only these
 * decide the ticket's state.
 *
 * They come from the cached repository listings. A PR that no listing holds
 * costs one read, at most 4 at once and held for 60 seconds. What cannot be
 * read is `unknown`, never passing. Nothing is written.
 */
import type { DerivedIssueState, DerivedPrChecksState, EpicPullRequest, ParsedPullRequestRef, PullRequestSnapshot } from '@overdeck/contracts';

import { createPromiseConcurrencyLimiter, createSettledTtlPromiseCache } from '../../../lib/concurrency.js';
import { getMergeSet } from '../../../lib/merge-set.js';
import { forgeForProject, prFromGhRow, readRepoMergeRequestsStaleOk, readRepoPullRequestsStaleOk, type GhPrRow } from '../../../lib/overdeck/derived-issue-state.js';
import { gitHubRepoForListing } from '../../../lib/overdeck/github-listing-repos.js';
import { gitHubPrSources, isPolyrepoProject, withCiNone } from '../../../lib/overdeck/github-member-prs.js';
import { gitLabMrSources, mrFromGlabRow, type GlabMrRow } from '../../../lib/overdeck/gitlab-mr-listing.js';
import { mayMissOpen } from '../../../lib/overdeck/pr-listing.js';
import type { StoredSnapshot } from '../../../lib/overdeck/epic-items.js';
import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import type { TicketKeysSourceWork, TicketPrMatch } from '../../../lib/tickets/ticket-work-search.js';
import { memberSourceBranch, resolveIssueMembers, reviewBranchFor } from '../../../lib/workspace-manager/issue-members.js';
import { githubPullRequestKeyFromUrl, readPullRequestSnapshotNow } from './pull-request-sync-service.js';
import { registeredRepositoryFor, type RegisteredRepository } from './registered-repositories.js';

/** How long one PR read outside a listing is held. */
const SINGLE_READ_TTL_MS = 60_000;
const SINGLE_READ_CONCURRENCY = 4;

/** One repository and branch where Overdeck keeps a ticket's work. */
export interface OwnSource {
  forge: 'github' | 'gitlab';
  repoPath: string;
  branch: string;
  ciNone?: boolean;
  adopted?: { number: number; url: string };
  /** The merge set recorded this member's merge. */
  repoMerged?: boolean;
}

export interface OwnSources {
  sources: OwnSource[];
  /** A member is on a host whose pull requests Overdeck cannot list, or its merge set could not be read. */
  incomplete: boolean;
  /** The ticket has a membership record. */
  recorded: boolean;
}

export interface OwnSourceDeps {
  resolveIssueMembers: typeof resolveIssueMembers;
  getMergeSet: typeof getMergeSet;
  resolveProject: (key: string) => { projectPath: string } | null;
  isPolyrepoProject: typeof isPolyrepoProject;
  forgeForProject: typeof forgeForProject;
  gitLabMrSources: (key: string, projectPath: string, branch: string) => ReturnType<typeof gitLabMrSources>;
  gitHubPrSources: (key: string, projectPath: string) => ReturnType<typeof gitHubPrSources>;
  reviewBranchFor: typeof reviewBranchFor;
}

const liveOwnSourceDeps: OwnSourceDeps = {
  resolveIssueMembers,
  getMergeSet,
  resolveProject: (key) => resolveProjectFromIssueSync(key),
  isPolyrepoProject,
  forgeForProject,
  gitLabMrSources: (key, projectPath, branch) => gitLabMrSources(key, projectPath, branch),
  gitHubPrSources: (key, projectPath) => gitHubPrSources(key, projectPath),
  reviewBranchFor,
};

function polyrepoSources(key: string, projectPath: string, deps: OwnSourceDeps): OwnSource[] {
  const toSource = (forge: OwnSource['forge']) => ({ repoPath, branch, ciNone }: { repoPath: string; branch: string; ciNone?: boolean }): OwnSource =>
    ({ forge, repoPath, branch, ...(ciNone ? { ciNone } : {}) });
  return [
    ...deps.gitLabMrSources(key, projectPath, `feature/${key.toLowerCase()}`).map(toSource('gitlab')),
    ...deps.gitHubPrSources(key, projectPath).map(toSource('github')),
  ];
}

/** Null when no registered project owns the key. Throws when the membership record cannot be read. */
export function ownSourcesFor(key: string, deps: OwnSourceDeps = liveOwnSourceDeps): OwnSources | null {
  const members = deps.resolveIssueMembers(key);
  if (!members) {
    const project = deps.resolveProject(key);
    if (!project) return null;
    const { projectPath } = project;
    const sources = deps.isPolyrepoProject(projectPath)
      ? polyrepoSources(key, projectPath, deps)
      : [{ forge: deps.forgeForProject(projectPath), repoPath: projectPath, branch: deps.reviewBranchFor(key) }];
    return { sources, incomplete: false, recorded: false };
  }

  let incomplete = false;
  let merged = new Set<string>();
  try {
    merged = new Set((deps.getMergeSet(key)?.repos ?? []).filter((repo) => repo.repoMerge === 'merged').map((repo) => repo.repoKey));
  } catch {
    incomplete = true;
  }
  const sources = members.flatMap((member): OwnSource[] => {
    if (member.config.workspace?.type === 'polyrepo') return polyrepoSources(key, member.config.path, deps);
    const forge = /^(github|gitlab):/.exec(member.entry.repository)?.[1] as OwnSource['forge'] | undefined;
    if (!forge) {
      incomplete = true;
      return [];
    }
    const { adopted } = member.entry;
    return [{
      forge,
      repoPath: member.checkout,
      branch: memberSourceBranch(key, member.entry),
      ...(adopted ? { adopted: { number: adopted.number, url: adopted.url } } : {}),
      ...(merged.has(member.key) ? { repoMerged: true } : {}),
    }];
  });
  return { sources, incomplete, recorded: true };
}

export interface EpicPullRequestDeps {
  ownSourcesFor: (key: string) => OwnSources | null;
  readPullRequests: (repoPath: string) => Promise<readonly GhPrRow[] | null>;
  readMergeRequests: (repoPath: string) => Promise<readonly GlabMrRow[] | null>;
  /** One GitHub PR, read on its own; null when it did not answer. */
  readSnapshot: (url: string) => Promise<PullRequestSnapshot | null>;
  gitHubRepoForListing: typeof gitHubRepoForListing;
  registeredRepository: (ref: ParsedPullRequestRef) => Promise<RegisteredRepository | null>;
}

const liveDeps: EpicPullRequestDeps = {
  ownSourcesFor: (key) => ownSourcesFor(key),
  readPullRequests: (repoPath) => readRepoPullRequestsStaleOk(repoPath),
  readMergeRequests: (repoPath) => readRepoMergeRequestsStaleOk(repoPath),
  readSnapshot: async (url) => {
    const key = githubPullRequestKeyFromUrl(url);
    return key ? readPullRequestSnapshotNow(key) : null;
  },
  gitHubRepoForListing,
  registeredRepository: (ref) => registeredRepositoryFor(ref),
};

const singleReadLimiter = createPromiseConcurrencyLimiter(SINGLE_READ_CONCURRENCY);
const heldSnapshots = createSettledTtlPromiseCache<string, PullRequestSnapshot | null>(SINGLE_READ_TTL_MS);

/** Confirmed PRs read as merged. A merge is final, so none of them is read again. */
const mergedForGood = new Map<string, EpicPullRequest>();

function readHeldSnapshot(url: string, deps: EpicPullRequestDeps): Promise<PullRequestSnapshot | null> {
  return heldSnapshots(pullRequestUrlKey(url), () => singleReadLimiter(() => deps.readSnapshot(url).catch(() => null)));
}

export function _resetEpicPullRequestHoldsForTests(): void {
  heldSnapshots.invalidate(undefined, { includeInFlight: true });
  mergedForGood.clear();
}

const CHECKS: Record<DerivedPrChecksState, NonNullable<EpicPullRequest['checks']>> = { green: 'passing', red: 'failing', pending: 'running', unknown: 'unknown' };

/** One PR address, whatever its case or trailing slash. */
export function pullRequestUrlKey(url: string): string {
  return url.replace(/\/+$/, '').toLowerCase();
}

/** `owner/repo` or the GitLab project path, from a PR's address. */
function repositoryOf(url: string): string {
  return /^https?:\/\/[^/]+\/(.+?)(?:\/-)?\/(?:pull|merge_requests)\/\d+/i.exec(url)?.[1] ?? '';
}

type Identity = Pick<EpicPullRequest, 'url' | 'number' | 'title' | 'isDraft' | 'headRef' | 'adopted'>;
type OpenFacts = Pick<EpicPullRequest, 'checks' | 'review' | 'mergeable'>;

/** Only an open PR has checks, a review and mergeability. */
function counting(identity: Identity, state: EpicPullRequest['state'], openFacts: OpenFacts): EpicPullRequest {
  return {
    ...identity,
    repository: repositoryOf(identity.url),
    state,
    ...(state === 'open' ? openFacts : { checks: null, review: null, mergeable: null }),
  };
}

const NOT_READ: OpenFacts = { checks: 'unknown', review: 'unknown', mergeable: null };

function fromGitHubRow(row: GhPrRow, source: OwnSource): EpicPullRequest | null {
  if (typeof row.number !== 'number' || !row.url) return null;
  const pr = prFromGhRow(row);
  const state = pr ? (pr.merged ? 'merged' : 'open') : 'closed';
  const facts: OpenFacts = pr
    ? {
      checks: row.statusCheckRollup === undefined ? 'unknown' : CHECKS[withCiNone(pr, row, source.ciNone).checks],
      review: pr.reviewState,
      mergeable: pr.mergeable,
    }
    : NOT_READ;
  return counting({
    url: row.url, number: row.number, title: row.title ?? null, isDraft: row.isDraft === true,
    headRef: row.headRefName ?? null, adopted: row.number === source.adopted?.number,
  }, state, facts);
}

/** A list row carries no pipeline and no approvals; {@link readCountingPullRequests} adds the checks it can prove. */
function fromGitLabRow(row: GlabMrRow, source: OwnSource): EpicPullRequest | null {
  if (typeof row.iid !== 'number' || !row.web_url) return null;
  const mr = mrFromGlabRow(row);
  return counting({
    url: row.web_url, number: row.iid, title: row.title ?? null, isDraft: row.draft === true,
    headRef: row.source_branch ?? null, adopted: row.iid === source.adopted?.number,
  }, mr ? (mr.merged ? 'merged' : 'open') : 'closed', {
    ...NOT_READ,
    ...(mr && row.approved !== undefined ? { review: mr.reviewState } : {}),
  });
}

async function readOwnRows(source: OwnSource, deps: EpicPullRequestDeps): Promise<EpicPullRequest[] | null> {
  const isOwn = (branch: string | undefined, number: number | undefined) =>
    branch === source.branch || (source.adopted !== undefined && number === source.adopted.number);
  const present = (pr: EpicPullRequest | null): EpicPullRequest[] => (pr ? [pr] : []);
  if (source.forge === 'github') {
    const rows = await deps.readPullRequests(source.repoPath).catch(() => null);
    const own = rows && rows.filter((row) => isOwn(row.headRefName, row.number)).flatMap((row) => present(fromGitHubRow(row, source)));
    // More than 1000 are open, and nobody asked for this branch (PAN-7902).
    return own?.length === 0 && mayMissOpen(rows!, source.branch) ? null : own;
  }
  const rows = await deps.readMergeRequests(source.repoPath).catch(() => null);
  return rows && rows.filter((row) => isOwn(row.source_branch, row.iid)).flatMap((row) => present(fromGitLabRow(row, source)));
}

/** An adopted PR that its repository's listing does not hold. */
async function readAdopted(source: OwnSource, adopted: { number: number; url: string }, deps: EpicPullRequestDeps): Promise<EpicPullRequest> {
  const identity: Identity = { url: adopted.url, number: adopted.number, title: null, isDraft: false, headRef: source.branch, adopted: true };
  if (source.repoMerged) return counting(identity, 'merged', NOT_READ);
  const snapshot = source.forge === 'github' ? await readHeldSnapshot(adopted.url, deps) : null;
  return snapshot ? fromSnapshot(identity, snapshot) : counting(identity, 'unknown', NOT_READ);
}

/** `read: false`: the snapshot is an old one, so an open PR's checks and review are not known. */
function fromSnapshot(identity: Identity, snapshot: PullRequestSnapshot, read = true): EpicPullRequest {
  return counting(
    { ...identity, title: snapshot.title || null, isDraft: snapshot.isDraft, headRef: snapshot.headBranch ?? identity.headRef },
    snapshot.state,
    read ? { checks: CHECKS[snapshot.checks], review: snapshot.reviewState, mergeable: snapshot.mergeable } : NOT_READ,
  );
}

/**
 * A PR as `epic_items` holds it. The checks and review of an open one are
 * unknown when its last read failed, as for a confirmed one. A stored GitLab
 * snapshot never says what its pipeline did.
 */
export function pullRequestFromStored(ref: ParsedPullRequestRef, stored: StoredSnapshot | null): EpicPullRequest & { stale?: true } {
  const identity: Identity = { url: ref.url, number: ref.number, title: null, isDraft: false, headRef: null, adopted: false };
  if (!stored) return counting(identity, 'unknown', NOT_READ);
  const pr = fromSnapshot(identity, stored, !stored.stale);
  return {
    ...pr,
    ...(ref.forge === 'gitlab' && pr.state === 'open' ? { checks: 'unknown' as const } : {}),
    ...(stored.stale ? { stale: true as const } : {}),
  };
}

/** The PR in the cached listing of its registered repository; null when it is not there or was not read. */
async function readFromListing(ref: ParsedPullRequestRef, deps: EpicPullRequestDeps): Promise<EpicPullRequest | null> {
  const registered = await deps.registeredRepository(ref).catch(() => null);
  if (!registered) return null;
  const source: OwnSource = { forge: registered.forge, repoPath: registered.repoPath, branch: '', ...(registered.ciNone ? { ciNone: true } : {}) };
  if (registered.forge === 'github') {
    const row = (await deps.readPullRequests(registered.repoPath).catch(() => null))?.find((candidate) => candidate.number === ref.number);
    return row ? fromGitHubRow(row, source) : null;
  }
  const row = (await deps.readMergeRequests(registered.repoPath).catch(() => null))?.find((candidate) => candidate.iid === ref.number);
  return row ? fromGitLabRow(row, source) : null;
}

/**
 * A PR the operator confirmed for a ticket (PAN-7138): from its repository's
 * listing, else read on its own, else its stored state, marked stale. `stored`
 * is the find at the moment of the answer.
 */
export async function readConfirmedPullRequest(
  ref: ParsedPullRequestRef,
  stored: StoredSnapshot | null,
  overrides: Partial<EpicPullRequestDeps> = {},
): Promise<EpicPullRequest & { stale?: true }> {
  const deps: EpicPullRequestDeps = { ...liveDeps, ...overrides };
  const identity: Identity = { url: ref.url, number: ref.number, title: null, isDraft: false, headRef: null, adopted: false };
  const known = mergedForGood.get(ref.url);
  if (known) return known;

  let read = await readFromListing(ref, deps);
  if (!read && stored?.state === 'merged') return fromSnapshot(identity, stored);
  if (!read && ref.forge === 'github') {
    const snapshot = await readHeldSnapshot(ref.url, deps);
    read = snapshot && fromSnapshot(identity, snapshot);
  }
  if (read?.state === 'merged') mergedForGood.set(ref.url, read);
  if (read) return read;
  return stored ? { ...fromSnapshot(identity, stored, false), stale: true } : counting(identity, 'unknown', NOT_READ);
}

/**
 * Every counting PR of a ticket, newest first within a repository. `derived` is
 * the ticket's derived state, which already read an open MR's pipeline.
 * Never rejects: what could not be read makes the answer `incomplete`.
 */
export async function readCountingPullRequests(
  key: string,
  derived: DerivedIssueState | undefined,
  overrides: Partial<EpicPullRequestDeps> = {},
): Promise<{ pullRequests: EpicPullRequest[]; incomplete: boolean; sources: OwnSource[] }> {
  const deps: EpicPullRequestDeps = { ...liveDeps, ...overrides };
  let own: OwnSources | null;
  try {
    own = deps.ownSourcesFor(key);
  } catch {
    // A damaged membership record hides which repositories the ticket spans.
    return { pullRequests: [], incomplete: true, sources: [] };
  }
  if (!own) return { pullRequests: [], incomplete: false, sources: [] };

  let { incomplete } = own;
  const read = await Promise.all(own.sources.map(async (source) => {
    const rows = await readOwnRows(source, deps);
    if (rows === null) incomplete = true;
    const prs = rows ?? [];
    const { adopted } = source;
    if (!adopted || prs.some((pr) => pr.adopted)) return prs;
    return [...prs, await readAdopted(source, adopted, deps)];
  }));

  const byUrl = new Map<string, EpicPullRequest>();
  for (const pr of read.flat()) if (!byUrl.has(pullRequestUrlKey(pr.url))) byUrl.set(pullRequestUrlKey(pr.url), pr);

  const derivedPr = derived?.pr;
  if (derivedPr?.url) {
    const urlKey = pullRequestUrlKey(derivedPr.url);
    const listed = byUrl.get(urlKey);
    const openMrs = [...byUrl.values()].filter((pr) => pr.state === 'open' && /\/merge_requests\/\d+/.test(pr.url));
    if (listed && openMrs.length === 1 && openMrs[0] === listed) {
      // With several open MRs the derived facts are the worst of all of them, not this one's.
      byUrl.set(urlKey, { ...listed, checks: CHECKS[derivedPr.checks], mergeable: derivedPr.mergeable });
    } else if (!listed && !own.recorded && derivedPr.merged) {
      byUrl.set(urlKey, counting(
        { url: derivedPr.url, number: derivedPr.number, title: null, isDraft: false, headRef: null, adopted: false }, 'merged', NOT_READ,
      ));
    }
  }

  return { pullRequests: newestFirst([...byUrl.values()]), incomplete, sources: own.sources };
}

/** Newest number first within a repository; the repositories keep their order. */
export function newestFirst<T extends EpicPullRequest>(pullRequests: readonly T[]): T[] {
  const byRepository = new Map<string, T[]>();
  for (const pr of pullRequests) {
    const repository = pr.repository.toLowerCase();
    byRepository.set(repository, [...(byRepository.get(repository) ?? []), pr]);
  }
  return [...byRepository.values()].flatMap((prs) => prs.sort((a, b) => b.number - a.number));
}

/** A counting PR that only the key search found (D-12). The search reads no checks and no review. */
export function countingFromSearch(pr: TicketPrMatch): EpicPullRequest {
  return counting({ url: pr.url, number: pr.number, title: pr.title, isDraft: false, headRef: pr.headRef, adopted: false }, pr.state, NOT_READ);
}

/** D-12: a search result on an own source's exact repository and branch is Overdeck's own PR. */
export async function isOwnSearchResult(
  work: Pick<TicketKeysSourceWork, 'forge' | 'repository' | 'repoPath'>,
  pr: Pick<TicketPrMatch, 'headRef' | 'isCrossRepository'>,
  sources: readonly OwnSource[],
  overrides: Partial<Pick<EpicPullRequestDeps, 'gitHubRepoForListing'>> = {},
): Promise<boolean> {
  if (pr.isCrossRepository) return false;
  const repoFor = overrides.gitHubRepoForListing ?? liveDeps.gitHubRepoForListing;
  for (const source of sources) {
    if (source.forge !== work.forge || source.branch !== pr.headRef) continue;
    if (source.repoPath === work.repoPath) return true;
    if (source.forge !== 'github') continue;
    const repository = await repoFor(source.repoPath).catch(() => null);
    if (repository?.toLowerCase() === work.repository.toLowerCase()) return true;
  }
  return false;
}
