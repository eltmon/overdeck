/**
 * Issue membership record (PAN-6944): which registered projects one issue spans.
 *
 * Ownership. This module owns the only authority for an issue's member projects:
 * `<OVERDECK_HOME>/issue-members/<issue-lower>.json`. The book requests a set,
 * the plan confirms it (`plan.memberProjects`) and the merge set caches PR links,
 * but none of them overrides this record. It lives outside every agent-edited
 * checkout, so an agent cannot widen its own access by editing a file.
 *
 * The record names the home first, then attachments in request order. Each
 * entry stores the project key, the normalized forge repository, the default
 * branch, the fetched base commit, the PR target and a `preparing|ready` state.
 * PAN-6983: an adopted member also stores its own source branch (`branch`)
 * and the PR it was adopted from (`adopted`). Every reader takes the branch
 * from `memberSourceBranch`; absent, it is `feature/<issue-lower>`.
 * Local paths are never stored: they are derived from the current registry.
 * The one exception is `reviewWorktree` (PAN-7003): a worktree somebody made
 * outside `pan start`, which nothing can derive. Only the home entry of a
 * one-project record may hold it, always with the `branch` checked out there.
 * `external-review-worktree.ts` writes it; {@link externalReviewCheckout} reads
 * it for the review path, and {@link isExternalReviewWorktree} keeps every
 * cleanup path away from the folder, which Overdeck does not own.
 *
 * Failure behavior. Every read fails closed: a corrupt record, a home that no
 * longer resolves, an unsafe key, an alias, a duplicate checkout or a changed
 * origin throws `IncompleteMembershipError`. An absent record is the ordinary
 * case and costs one stat, so single-project issues pay nothing.
 *
 * PAN-7807: the `home` field is also the chosen home of a ticket whose prefix
 * several projects share. A ticket without member projects then has a home-only
 * record (`members: []`), which every reader here answers as "no record";
 * `issue-home-record.ts` reads the home and `issue-home.ts` chooses it.
 *
 * The read API is synchronous because `project-repos.ts`
 * (`resolveProjectReposFromResolvedIssue`, `computeWorkspaceRepoRoots`) and the
 * merge-set builders resolve repos synchronously on every call.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { forgetStoredHome, issueMembersDir, issueMembersPath, missingHomeText, readStoredHome } from '../issue-home-record.js';
import { extractPrefix } from '../issue-id.js';
import {
  getProjectSync,
  projectsForPrefix,
  resolveProjectFromIssueSync,
  type ProjectConfig,
} from '../projects.js';
import { isIssueOurs } from '../projects/responsible.js';
import { withFileLock } from '../vault/file-lock.js';

export type IssueMemberState = 'preparing' | 'ready';

export interface IssueMemberEntry {
  /** Registered project key. */
  key: string;
  /** Normalized forge repository identity, e.g. `github:owner/repo`. */
  repository: string;
  defaultBranch: string;
  /** Fetched base commit; required when `state` is `ready`. */
  baseSha?: string;
  targetBranch: string;
  state: IssueMemberState;
  /**
   * PAN-6983: the member's source branch. Absent means `feature/<issue-lower>`.
   * Read it only through {@link memberSourceBranch}.
   */
  branch?: string;
  /** PAN-6983: set when the member is an existing PR adopted by `adoptIssueMemberPrs`. */
  adopted?: IssueMemberAdoption;
  /** PAN-7003: absolute path of the operator's own worktree that reviews of this issue read. Home entry only. */
  reviewWorktree?: string;
}

/** PAN-6983: the PR an adopted member was taken from, as its forge reported it at adoption. */
export interface IssueMemberAdoption {
  number: number;
  url: string;
  headSha: string;
  adoptedAt: string;
}

export interface IssueMembers {
  version: 1;
  issue: string;
  home: string;
  members: IssueMemberEntry[];
}

/** One member resolved against the current registry. */
export interface ResolvedIssueMember {
  key: string;
  config: ProjectConfig;
  /** Canonical path of the member's registered checkout. */
  checkout: string;
  entry: IssueMemberEntry;
  isHome: boolean;
}

/** Other evidence that an issue spans projects, passed by callers that hold it. */
export interface MembershipEvidence {
  /** `plan.memberProjects` from the issue's finalized plan. */
  planMemberProjects?: readonly string[] | null;
  /** The stored merge set's layout. */
  mergeSetLayout?: string | null;
}

/** Thrown when membership data is missing, corrupt or contradicts the registry. Callers fail closed. */
export class IncompleteMembershipError extends Error {
  constructor(issueId: string, reason: string) {
    super(`Membership of ${issueId} is incomplete or inconsistent: ${reason}. An operator must repair the record in ${issueMembersPath(issueId)} before this issue can continue.`);
    this.name = 'IncompleteMembershipError';
  }
}

/** PAN-7807: the ticket has no usable home project. The message says how to choose one. */
export class IssueHomeMissingError extends IncompleteMembershipError {
  constructor(issueId: string, message: string) {
    super(issueId, message);
    this.message = message;
    this.name = 'IssueHomeMissingError';
  }
}

export { homeWorkspacePath, issueMembersDir, issueMembersPath } from '../issue-home-record.js';

const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The source branch Overdeck creates for an issue's members: `feature/<issue-lower>`. */
export function defaultMemberBranch(issueId: string): string {
  return `feature/${issueId.toLowerCase()}`;
}

/**
 * PAN-6983: the one way to read a member's source branch: the adopted branch
 * the record holds, else `feature/<issue-lower>`.
 */
export function memberSourceBranch(issueId: string, entry: Pick<IssueMemberEntry, 'branch'>): string {
  return entry.branch ?? defaultMemberBranch(issueId);
}

/**
 * PAN-6983: a branch name plain enough to pass through git argv, a shell
 * command line and the merge-set gate's whitespace split. A forge allows `$`,
 * `;` and quotes in a branch name; Overdeck refuses to record one.
 */
export function isPlainBranchName(branch: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(branch) && !branch.includes('..') && !branch.endsWith('/') && !branch.endsWith('.lock');
}

/** PAN-6983: the keys of the issue's adopted members, in record order. Empty for an issue without a record. */
export function adoptedMemberKeys(issueId: string): string[] {
  return (readIssueMembersSync(issueId)?.members ?? []).filter((member) => member.adopted).map((member) => member.key);
}

/**
 * PAN-7123: the PR number of the issue's adopted home, else null. The home PR
 * keeps its own branch, so it is read by number and never looked up on
 * `feature/<issue>`. Throws when the record cannot be read.
 */
export function adoptedHomePullRequest(issueId: string): number | null {
  return readIssueMembersSync(issueId)?.members[0]?.adopted?.number ?? null;
}

/** PAN-6983: true when member `key` of the issue is an adopted PR. Throws when the record cannot be read. */
export function isAdoptedMember(issueId: string, key: string): boolean {
  return readIssueMembersSync(issueId)?.members.some((member) => member.key === key && member.adopted !== undefined) === true;
}

/**
 * PAN-6983: the refusal for relaunching (resume or restart) a work or strike
 * agent of an issue that tracks adopted PRs on their own branches, else null.
 * Every relaunch door asks here, as the spawn does, so no Overdeck agent
 * works on, commits to or pushes an adopted PR's branch. An unreadable record
 * refuses.
 */
export function adoptedRelaunchRefusal(state: { issueId?: string; role?: string } | null | undefined): string | null {
  if (!state?.issueId || (state.role !== 'work' && state.role !== 'strike')) return null;
  try {
    return adoptedBranchWorkRefusal(state.issueId);
  } catch (error) {
    return `Cannot relaunch an agent for ${state.issueId.toUpperCase()}: ${(error as Error).message}`;
  }
}

/**
 * PAN-6983: true when `branch` is the source branch of an adopted member of the
 * issue. Teardown and workspace removal keep such a branch, locally and on
 * origin: it belongs to the PR's author. PAN-7003: so is the branch of an
 * external review worktree, and so is that issue's own `feature/<issue>`: the
 * merged PR came from the other branch, so nothing proves that its commits (a
 * plan, usually) reached main. An unreadable record answers true, so a doubt
 * keeps the branch.
 */
export function isAdoptedBranch(issueId: string, branch: string): boolean {
  try {
    return (readIssueMembersSync(issueId)?.members ?? [])
      .some((member) => (member.adopted !== undefined && memberSourceBranch(issueId, member) === branch)
        || (member.reviewWorktree !== undefined && [memberSourceBranch(issueId, member), defaultMemberBranch(issueId)].includes(branch)));
  } catch {
    return true;
  }
}

/**
 * PAN-6983: the refusal for a work agent on an issue that tracks adopted PRs
 * on their own branches, or is reviewed from an external worktree (PAN-7003),
 * else null. Throws when the record cannot be read, so the start fails closed.
 */
export function adoptedBranchWorkRefusal(issueId: string): string | null {
  const record = readIssueMembersSync(issueId);
  const external = record?.members[0]?.reviewWorktree;
  if (external) {
    const id = issueId.toUpperCase();
    return `${id} is built in ${external}, which Overdeck does not own; Overdeck agents do not work on it. To go back to a pipeline workspace, run pan review request ${id} --workspace <the issue's own workspaces/feature-${id.toLowerCase()} path>.`;
  }
  const foreign = record?.members.some((member) => member.adopted && memberSourceBranch(issueId, member) !== defaultMemberBranch(issueId));
  return foreign ? `${issueId.toUpperCase()} tracks adopted PRs on their own branches; Overdeck agents do not work on them.` : null;
}

/** PAN-7003: the worktree and branch a review of the issue reads instead of the pipeline workspace. */
export interface ExternalReviewCheckout {
  path: string;
  branch: string;
}

/** PAN-7003: the issue's recorded external review worktree, or null. Throws when the record cannot be read. */
export function externalReviewCheckout(issueId: string): ExternalReviewCheckout | null {
  const home = readIssueMembersSync(issueId)?.members[0];
  return home?.reviewWorktree ? { path: home.reviewWorktree, branch: memberSourceBranch(issueId, home) } : null;
}

/** PAN-7003: the branch a review of the issue reads: the external worktree's, else `feature/<issue-lower>`. */
export function reviewBranchFor(issueId: string): string {
  return externalReviewCheckout(issueId)?.branch ?? defaultMemberBranch(issueId);
}

/**
 * PAN-7003: why Overdeck does not merge the issue, or null. The merge doors
 * rebase, push and clean up in the pipeline workspace, and an external review
 * worktree is not Overdeck's to change, so its PR is merged on the forge.
 */
export function externalMergeRefusal(issueId: string): string | null {
  const external = externalReviewCheckout(issueId);
  return external
    ? `${issueId.toUpperCase()} was built outside pan start, on ${external.branch} in ${external.path}. Overdeck reviews it but does not merge it: merge its pull request on the forge.`
    : null;
}

/** PAN-7003: every issue reviewed from an external worktree, with its folder. Unreadable records are left out. */
export function listExternalReviewCheckouts(): Array<ExternalReviewCheckout & { issueId: string }> {
  let names: string[];
  try {
    names = readdirSync(issueMembersDir()).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const issueId = name.slice(0, -'.json'.length).toUpperCase();
    try {
      const checkout = externalReviewCheckout(issueId);
      return checkout ? [{ issueId, ...checkout }] : [];
    } catch {
      return [];
    }
  });
}

/**
 * PAN-7003: the workspaces a review-recovery pass walks: the given ones, with an
 * issue that is reviewed from an external worktree walked there instead. An
 * issue that another dashboard is responsible for is left out (PAN-7850).
 */
export function withExternalReviewCheckouts<T extends { issueId: string | null; path: string }>(workspaces: readonly T[]): Array<{ issueId: string | null; path: string }> {
  const external = listExternalReviewCheckouts();
  const moved = new Set(external.map((checkout) => checkout.issueId));
  return [...workspaces.filter((workspace) => !moved.has(workspace.issueId?.toUpperCase() ?? '')), ...external.filter((checkout) => isIssueOurs(checkout.issueId))];
}

/**
 * PAN-7003: true when `path` is, holds or is inside a worktree recorded for the
 * review of any issue. Overdeck does not own those folders, so every path that
 * deletes or resets a folder asks here first. A record that does not parse is
 * searched as text, so a damaged record still protects the folder it names.
 */
export function isExternalReviewWorktree(path: string): boolean {
  let names: string[];
  try {
    names = readdirSync(issueMembersDir()).filter((name) => name.endsWith('.json'));
  } catch (error) {
    // No directory: no issue has a record. Anything else is a doubt, and a doubt keeps the folder.
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  const target = canonical(path);
  const overlaps = (recorded: string): boolean => {
    const folder = canonical(recorded);
    return folder === target || folder.startsWith(target + sep) || target.startsWith(folder + sep);
  };
  return names.some((name) => {
    let text: string;
    try {
      text = readFileSync(join(issueMembersDir(), name), 'utf-8');
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
    if (!text.includes('"reviewWorktree"')) return false;
    try {
      const members = (JSON.parse(text) as Partial<IssueMembers>).members ?? [];
      return members.some((member) => typeof member.reviewWorktree === 'string' && overlaps(member.reviewWorktree));
    } catch {
      return text.includes(target);
    }
  });
}

/** A project key usable as one directory name: no separators, no `.`/`..`, no traversal. */
export function isSafeMemberKey(key: string): boolean {
  return SAFE_KEY.test(key) && !key.includes('..');
}

/** The normalized forge identity a registered project declares, or null when it declares none. */
export function registryRepositoryIdentity(config: Pick<ProjectConfig, 'github_repo' | 'gitlab_repo'>): string | null {
  if (config.github_repo) return `github:${normalizeRepoPath(config.github_repo)}`;
  if (config.gitlab_repo) return `gitlab:${normalizeRepoPath(config.gitlab_repo)}`;
  return null;
}

/** `owner/repo` from a slug or URL, lowercased, without `.git` or surrounding slashes. */
export function normalizeRepoPath(value: string): string {
  let text = value.trim();
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?[^/]+\//i, '');
  text = text.replace(/^[^@/\s]+@[^:/\s]+:/, '');
  return text.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '').toLowerCase();
}

/** The identity to record for a member: its registry identity, else `git:<normalized origin URL>`. */
export function memberRepositoryIdentity(config: Pick<ProjectConfig, 'github_repo' | 'gitlab_repo'>, originUrl: string): string {
  return registryRepositoryIdentity(config) ?? `git:${normalizeRepoPath(originUrl)}`;
}

/** True when `originUrl` points at the recorded `repository` (any host; the repository path decides). */
export function originMatchesRepository(originUrl: string, repository: string): boolean {
  return normalizeRepoPath(originUrl) === repository.slice(repository.indexOf(':') + 1);
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isEntry(value: unknown): value is IssueMemberEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.key === 'string'
    && typeof entry.repository === 'string'
    && typeof entry.defaultBranch === 'string'
    && typeof entry.targetBranch === 'string'
    && (entry.baseSha === undefined || typeof entry.baseSha === 'string')
    && (entry.state === 'preparing' || entry.state === 'ready')
    && (entry.branch === undefined || (typeof entry.branch === 'string' && isPlainBranchName(entry.branch)))
    && (entry.adopted === undefined || isAdoption(entry.adopted))
    && (entry.reviewWorktree === undefined || (typeof entry.reviewWorktree === 'string' && isAbsolute(entry.reviewWorktree) && entry.branch !== undefined));
}

function isAdoption(value: unknown): value is IssueMemberAdoption {
  if (!value || typeof value !== 'object') return false;
  const adoption = value as Record<string, unknown>;
  return typeof adoption.number === 'number' && Number.isInteger(adoption.number) && adoption.number > 0
    && typeof adoption.url === 'string'
    && typeof adoption.headSha === 'string'
    && typeof adoption.adoptedAt === 'string';
}

function decodeRecord(issueId: string, text: string): IssueMembers {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new IncompleteMembershipError(issueId, `the record is not valid JSON (${(error as Error).message})`);
  }
  const record = parsed as Partial<IssueMembers> | null;
  if (!record || record.version !== 1 || typeof record.issue !== 'string' || typeof record.home !== 'string'
    || !Array.isArray(record.members) || !record.members.every(isEntry)) {
    throw new IncompleteMembershipError(issueId, 'the record does not match version 1 of the membership format');
  }
  if (record.issue.toLowerCase() !== issueId.toLowerCase()) {
    throw new IncompleteMembershipError(issueId, `the record belongs to ${record.issue}`);
  }
  if (record.members.length > 0 && record.members[0]!.key !== record.home) {
    throw new IncompleteMembershipError(issueId, `the first member must be the home ${record.home}`);
  }
  if (record.members.some((member) => member.reviewWorktree !== undefined) && record.members.length > 1) {
    throw new IncompleteMembershipError(issueId, 'an issue reviewed from an external worktree cannot span projects');
  }
  return record as IssueMembers;
}

/** The stored record, or null when the issue has none or a home-only one. Throws when the record cannot be read or decoded. */
export function readIssueMembersSync(issueId: string): IssueMembers | null {
  const path = issueMembersPath(issueId);
  if (!existsSync(path)) return null;
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new IncompleteMembershipError(issueId, `the record could not be read (${(error as Error).message})`);
  }
  const record = decodeRecord(issueId, text);
  return record.members.length > 0 ? record : null;
}

/**
 * True when the issue spans more than one registered project. Callers use it as
 * the one "spanning issue" test. An absent record returns false unless other
 * evidence says the issue spans projects; then, and for any unreadable record,
 * it throws so the caller fails closed.
 */
export function hasRegisteredMembers(issueId: string, evidence: MembershipEvidence = {}): boolean {
  const record = readIssueMembersSync(issueId);
  if (record) return record.members.length > 1;
  const planSpans = (evidence.planMemberProjects?.length ?? 0) > 1;
  const setSpans = evidence.mergeSetLayout === 'members';
  if (planSpans || setSpans) {
    throw new IncompleteMembershipError(issueId, `the ${planSpans ? 'plan' : 'merge set'} names member projects but the host has no membership record`);
  }
  return false;
}

/** The home project of the issue. Throws when no project claims its prefix, or when it has no home among those that share it. */
export function resolveIssueHome(issueId: string): { key: string; config: ProjectConfig } {
  const resolved = resolveProjectFromIssueSync(issueId);
  if (!resolved) {
    const prefix = extractPrefix(issueId);
    const claimants = prefix ? projectsForPrefix(prefix).map(({ key }) => key) : [];
    if (prefix && claimants.length > 0) throw new IssueHomeMissingError(issueId, missingHomeText(issueId, prefix, claimants));
    throw new IncompleteMembershipError(issueId, 'no registered project owns its issue prefix');
  }
  const config = getProjectSync(resolved.projectKey);
  if (!config) throw new IncompleteMembershipError(issueId, `home project ${resolved.projectKey} is not registered`);
  return { key: resolved.projectKey, config };
}

/**
 * Resolve every member of the issue against the current registry, home first,
 * in record order. Returns null when the issue has no record. Checks every key
 * and identity before any caller runs git: unsafe keys, unregistered keys, two
 * keys that alias one checkout or one repository, a changed origin, a member
 * marked ready without a base commit and a home that changed all throw.
 */
export function resolveIssueMembers(issueId: string): ResolvedIssueMember[] | null {
  const record = readIssueMembersSync(issueId);
  if (!record) return null;
  const home = resolveIssueHome(issueId);
  if (home.key !== record.home) {
    throw new IncompleteMembershipError(issueId, `its home was pinned to ${record.home} but the issue now resolves to ${home.key}`);
  }
  const seenKeys = new Set<string>();
  const seenCheckouts = new Map<string, string>();
  const seenRepositories = new Map<string, string>();
  return record.members.map((entry, index) => {
    const config = requireMemberConfig(entry.key, issueId);
    if (seenKeys.has(entry.key)) throw new IncompleteMembershipError(issueId, `member ${entry.key} is listed twice`);
    seenKeys.add(entry.key);
    const checkout = canonical(config.path);
    const checkoutOwner = seenCheckouts.get(checkout);
    if (checkoutOwner) {
      throw new IncompleteMembershipError(issueId, `members ${checkoutOwner} and ${entry.key} share the checkout ${checkout}`);
    }
    seenCheckouts.set(checkout, entry.key);
    const repositoryOwner = seenRepositories.get(entry.repository);
    if (repositoryOwner) {
      throw new IncompleteMembershipError(issueId, `members ${repositoryOwner} and ${entry.key} alias the repository ${entry.repository}`);
    }
    seenRepositories.set(entry.repository, entry.key);
    const registered = registryRepositoryIdentity(config);
    if (registered && registered !== entry.repository) {
      throw new IncompleteMembershipError(issueId, `member ${entry.key} was recorded for ${entry.repository} but its registered origin is now ${registered}`);
    }
    if (entry.state === 'ready' && !entry.baseSha) {
      throw new IncompleteMembershipError(issueId, `member ${entry.key} is ready without a base commit`);
    }
    return { key: entry.key, config, checkout, entry, isHome: index === 0 };
  });
}

/** The registered config of member `key`. Throws on an unsafe or unregistered key. */
export function requireMemberConfig(key: string, issueId = 'this issue'): ProjectConfig {
  if (!isSafeMemberKey(key)) throw new IncompleteMembershipError(issueId, `member key ${JSON.stringify(key)} is not a safe project key`);
  const config = getProjectSync(key);
  if (!config) throw new IncompleteMembershipError(issueId, `member ${key} is not a registered project`);
  return config;
}

/** Run `fn` under the lock that every writer of the issue's record holds. */
export async function withIssueRecordLock<T>(issueId: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(issueMembersDir(), { recursive: true });
  return withFileLock(`${issueMembersPath(issueId)}.lock`, fn, { label: 'issue membership' });
}

/** Replace the record atomically (mode 0600). The caller holds {@link withIssueRecordLock}. */
export async function writeIssueRecord(issueId: string, record: IssueMembers): Promise<void> {
  const path = issueMembersPath(issueId);
  const tempPath = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    await writeFile(tempPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    await rename(tempPath, path);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  } finally {
    forgetStoredHome(issueId);
  }
}

/**
 * Read-modify-write the record under the per-issue lock and replace it
 * atomically. `mutate` receives the current record (null when absent or
 * home-only) and returns the next one, or null to leave the file unchanged.
 * PAN-7807: the first members of a ticket with a chosen home keep that home.
 */
export async function updateIssueMembers(
  issueId: string,
  mutate: (current: IssueMembers | null) => IssueMembers | null | Promise<IssueMembers | null>,
): Promise<IssueMembers | null> {
  return withIssueRecordLock(issueId, async () => {
    const current = readIssueMembersSync(issueId);
    const next = await mutate(current);
    if (!next) return current;
    const checked = decodeRecord(issueId, JSON.stringify(next));
    for (const entry of checked.members) {
      if (!isSafeMemberKey(entry.key)) throw new IncompleteMembershipError(issueId, `member key ${JSON.stringify(entry.key)} is not a safe project key`);
    }
    if (new Set(checked.members.map((entry) => entry.key)).size !== checked.members.length) {
      throw new IncompleteMembershipError(issueId, 'a member is listed twice');
    }
    forgetStoredHome(issueId);
    const stored = readStoredHome(issueId);
    if (!current && stored.kind === 'home' && stored.home !== checked.home) {
      throw new IncompleteMembershipError(issueId, `its home is ${stored.home}, not ${checked.home}`);
    }
    await writeIssueRecord(issueId, checked);
    return checked;
  });
}

/**
 * Pin the home and reserve `entries` in request order. Creates the record with
 * the home first when absent. An existing entry with the same key is kept as it
 * is (a retry), never duplicated. Rejects a `homeOverride` that conflicts with
 * the pinned or resolved home.
 */
export async function reserveIssueMembers(
  issueId: string,
  homeEntry: IssueMemberEntry,
  entries: readonly IssueMemberEntry[],
  homeOverride?: string,
): Promise<IssueMembers> {
  const home = resolveIssueHome(issueId);
  if (homeEntry.key !== home.key) throw new IncompleteMembershipError(issueId, `the home entry ${homeEntry.key} is not the resolved home ${home.key}`);
  if (homeOverride && homeOverride !== home.key) {
    throw new IncompleteMembershipError(issueId, `the requested home ${homeOverride} conflicts with the resolved home ${home.key}`);
  }
  const result = await updateIssueMembers(issueId, (current) => {
    if (current && current.home !== home.key) {
      throw new IncompleteMembershipError(issueId, `its home was pinned to ${current.home} but the issue now resolves to ${home.key}`);
    }
    const members = current ? [...current.members] : [homeEntry];
    const known = new Set(members.map((member) => member.key));
    for (const entry of entries) {
      if (entry.key === home.key || known.has(entry.key)) continue;
      requireMemberConfig(entry.key, issueId);
      members.push(entry);
      known.add(entry.key);
    }
    return { version: 1, issue: current?.issue ?? issueId, home: home.key, members };
  });
  return result!;
}

/** Replace one member entry (by key) under the lock, e.g. to mark it ready. */
export async function setIssueMemberEntry(
  issueId: string,
  entry: IssueMemberEntry,
): Promise<IssueMembers> {
  const result = await updateIssueMembers(issueId, (current) => {
    if (!current) throw new IncompleteMembershipError(issueId, 'there is no record to update');
    if (!current.members.some((member) => member.key === entry.key)) {
      throw new IncompleteMembershipError(issueId, `member ${entry.key} is not in the record`);
    }
    return { ...current, members: current.members.map((member) => (member.key === entry.key ? entry : member)) };
  });
  return result!;
}

/** Remove one non-home member (by key) under the lock. */
export async function removeIssueMemberEntry(issueId: string, key: string): Promise<IssueMembers | null> {
  return updateIssueMembers(issueId, (current) => {
    if (!current) return null;
    if (key === current.home) throw new IncompleteMembershipError(issueId, `the home ${key} cannot be removed`);
    if (!current.members.some((member) => member.key === key)) return null;
    return { ...current, members: current.members.filter((member) => member.key !== key) };
  });
}
