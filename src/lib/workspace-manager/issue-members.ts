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
 * Local paths are never stored: they are derived from the current registry.
 *
 * Failure behavior. Every read fails closed: a corrupt record, a home that no
 * longer resolves, an unsafe key, an alias, a duplicate checkout or a changed
 * origin throws `IncompleteMembershipError`. An absent record is the ordinary
 * case and costs one stat, so single-project issues pay nothing. Writes need
 * `OVERDECK_REGISTERED_MEMBERS=1`; reads, guards and cleanup never do, so
 * turning the flag off keeps existing spanning issues safe.
 *
 * The read API is synchronous because `project-repos.ts`
 * (`resolveProjectReposFromResolvedIssue`, `computeWorkspaceRepoRoots`) and the
 * merge-set builders resolve repos synchronously on every call.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { getOverdeckHome } from '../paths.js';
import { parseIssueId } from '../issue-id.js';
import {
  getIssuePrefix,
  getProjectSync,
  listProjectsSync,
  resolveProjectFromIssueSync,
  type ProjectConfig,
} from '../projects.js';
import { withFileLock } from '../vault/file-lock.js';

/** The host setting that gates new attachments, member selections and release declarations. */
export const REGISTERED_MEMBERS_FLAG = 'OVERDECK_REGISTERED_MEMBERS';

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

/** Thrown by write helpers while the registered-members flag is off. */
export class RegisteredMembersDisabledError extends Error {
  constructor(action: string) {
    super(`${action} needs ${REGISTERED_MEMBERS_FLAG}=1 on this host. Existing member projects stay readable while it is off.`);
    this.name = 'RegisteredMembersDisabledError';
  }
}

/** True when the host opted in to attaching registered member projects. */
export function registeredMembersEnabled(): boolean {
  return process.env[REGISTERED_MEMBERS_FLAG] === '1';
}

/** Throws `RegisteredMembersDisabledError` naming the flag when it is off. */
export function assertRegisteredMembersEnabled(action = 'Attaching member projects'): void {
  if (!registeredMembersEnabled()) throw new RegisteredMembersDisabledError(action);
}

/** The home workspace path an issue's workspace is created at (`createWorkspace`'s rule). */
export function homeWorkspacePath(homeConfig: Pick<ProjectConfig, 'path' | 'workspace'>, issueId: string): string {
  return join(homeConfig.path, homeConfig.workspace?.workspaces_dir || 'workspaces', `feature-${issueId.toLowerCase()}`);
}

export function issueMembersDir(): string {
  return join(getOverdeckHome(), 'issue-members');
}

export function issueMembersPath(issueId: string): string {
  return join(issueMembersDir(), `${issueId.toLowerCase()}.json`);
}

const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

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
    && (entry.state === 'preparing' || entry.state === 'ready');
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
  if (record.members[0]?.key !== record.home) {
    throw new IncompleteMembershipError(issueId, `the first member must be the home ${record.home}`);
  }
  return record as IssueMembers;
}

/** The stored record, or null when the issue has none. Throws when the record cannot be read or decoded. */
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
  return decodeRecord(issueId, text);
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

/** The home project that owns the issue by its tracker identity. Throws when it does not resolve or is shared. */
export function resolveIssueHome(issueId: string): { key: string; config: ProjectConfig } {
  const resolved = resolveProjectFromIssueSync(issueId);
  if (!resolved) throw new IncompleteMembershipError(issueId, 'no registered project owns its issue prefix');
  const config = getProjectSync(resolved.projectKey);
  if (!config) throw new IncompleteMembershipError(issueId, `home project ${resolved.projectKey} is not registered`);
  const prefix = parseIssueId(issueId)?.prefix;
  if (prefix) {
    const sharers = listProjectsSync()
      .filter(({ config: project }) => getIssuePrefix(project)?.toUpperCase() === prefix)
      .map(({ key }) => key);
    if (sharers.length > 1) {
      throw new IncompleteMembershipError(issueId, `issue prefix ${prefix} is shared by projects ${sharers.join(', ')}, so its home is ambiguous`);
    }
  }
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

export interface UpdateIssueMembersOptions {
  /**
   * Allow the write while the flag is off. Only maintenance that removes or
   * settles existing members (detach, cleanup) passes this; adding never does.
   */
  maintenance?: boolean;
}

/**
 * Read-modify-write the record under the per-issue lock and replace it
 * atomically. `mutate` receives the current record (null when absent) and
 * returns the next one, or null to leave the file unchanged.
 */
export async function updateIssueMembers(
  issueId: string,
  mutate: (current: IssueMembers | null) => IssueMembers | null | Promise<IssueMembers | null>,
  options: UpdateIssueMembersOptions = {},
): Promise<IssueMembers | null> {
  if (!options.maintenance) assertRegisteredMembersEnabled();
  await mkdir(issueMembersDir(), { recursive: true });
  const path = issueMembersPath(issueId);
  return withFileLock(`${path}.lock`, async () => {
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
    const tempPath = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      await writeFile(tempPath, `${JSON.stringify(checked, null, 2)}\n`, { mode: 0o600 });
      await rename(tempPath, path);
    } catch (error) {
      await rm(tempPath, { force: true });
      throw error;
    }
    return checked;
  }, { label: 'issue membership' });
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
  options: UpdateIssueMembersOptions = {},
): Promise<IssueMembers> {
  const result = await updateIssueMembers(issueId, (current) => {
    if (!current) throw new IncompleteMembershipError(issueId, 'there is no record to update');
    if (!current.members.some((member) => member.key === entry.key)) {
      throw new IncompleteMembershipError(issueId, `member ${entry.key} is not in the record`);
    }
    return { ...current, members: current.members.map((member) => (member.key === entry.key ? entry : member)) };
  }, options);
  return result!;
}

/** Remove one non-home member (by key) under the lock. Maintenance: allowed while the flag is off. */
export async function removeIssueMemberEntry(issueId: string, key: string): Promise<IssueMembers | null> {
  return updateIssueMembers(issueId, (current) => {
    if (!current) return null;
    if (key === current.home) throw new IncompleteMembershipError(issueId, `the home ${key} cannot be removed`);
    if (!current.members.some((member) => member.key === key)) return null;
    return { ...current, members: current.members.filter((member) => member.key !== key) };
  }, { maintenance: true });
}
