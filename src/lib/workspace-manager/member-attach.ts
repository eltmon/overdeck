/**
 * Attach registered member projects to an issue workspace (PAN-6944).
 *
 * Ownership. This module is the one door that creates member worktrees. The
 * CLI (`pan workspace create --member-project`, `pan workspace add-repo
 * --project`), the dashboard route and book pickup all call
 * `attachIssueMembers`. It never edits the project registry and never creates
 * a second discoverable issue workspace: members live beside the home at
 * `<home-parent>/.members/<key>/feature-<issue>`.
 *
 * Sequence. Resolve the pinned home and every key, then reserve the whole
 * intended set as `preparing` in the host record, then add each worktree from
 * a strict fetch of the member's own default branch (no offline fallback),
 * verify its branch and ownership, and mark it `ready` with the fetched base
 * commit. One attach lock per issue serializes the whole operation, so two
 * racing attaches create one worktree.
 *
 * Preflight. Before the first worktree, every new key is checked: remote or
 * container workspaces, compose templates, a merge-train or UAT batch-promotion
 * policy, a denied permission, a frozen set (a claimed task or a member PR)
 * and the disk floor for every worktree all refuse, naming the key and the
 * reason, and create nothing. Adding to a finished plan marks it `draft` so
 * `pan plan finalize` must run again.
 *
 * Provisioning. Before a member is marked ready its worktree gets its own
 * `.env` from the member project's `workspace.env.template` (never the home's
 * values) and its own install step: `<package manager> install` when the
 * worktree has a package.json, else the project's `quality_gates.install`
 * command. Installs run only in the member worktree, never a parent folder.
 *
 * Failure behavior. A failure stops at the failing key and names it. Existing
 * checkouts are preserved and the entry stays `preparing`, so the same
 * command resumes only the unfinished entries. A dry run reads only local and
 * configured data and writes nothing.
 *
 * Detach. `detachIssueMember` corrects an accidental attachment
 * (`pan workspace remove-repo <id> --project <key>`, operator only). Under the
 * same attach lock it refuses the home, any caller but the operator, an active
 * task claim, any member PR or landed member, and a member worktree with local
 * changes, untracked files or commits since its base. Then it drops the key
 * from the current order book item's `memberProjects`, marks a finished plan
 * `draft`, removes only that worktree through its own clone (`git worktree
 * remove`, never a recursive delete), deletes the unused local branch and drops
 * the record entry.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { getOverdeckHome } from '../paths.js';
import type { ProjectConfig } from '../projects.js';
import { staysLocalUnsupported } from '../projects/stays-local.js';
import { memberWorktreePath } from '../project-repos.js';
import { withFileLock } from '../vault/file-lock.js';
import {
  isSafeMemberKey,
  issueMembersDir,
  issueMembersPath,
  memberRepositoryIdentity,
  readIssueMembersSync,
  removeIssueMemberEntry,
  requireMemberConfig,
  reserveIssueMembers,
  resolveIssueHome,
  setIssueMemberEntry,
  homeWorkspacePath,
  defaultMemberBranch,
  externalReviewCheckout,
  memberSourceBranch,
  type IssueMemberEntry,
} from './issue-members.js';
import { hideMemberPlanFiles } from './tickets-workspace.js';
import { createWorktree } from './worktree-ops.js';
import { reserveDiskFloor, type DiskReservation } from '../disk-floor.js';
import { estimateWorkspaceDiskCost } from '../workspace/disk-cost.js';
import { isMergeTrainEnabledForProject } from '../overdeck/merge-sync.js';
import { getMergeSet } from '../merge-set.js';
import { readContinueState } from '../xbrief/continue-state.js';
import { findPlanSync } from '../xbrief/io.js';
import { getLegacyWorkspacePanPaths, getWorkspacePanPaths } from '../pan-dir/continue.js';
import { replacePlaceholders } from '../workspace-config.js';
import { createWorkspacePlaceholders } from '../workspace/devcontainer-renderer.js';
import { hasPackageJson, installCommandFor } from './dependency-install.js';
import { writeWorkspaceEnvFile } from './workspace-env-file.js';
import { deleteLocalBranch } from '../git/branch-delete.js';

const execFileAsync = promisify(execFile);

/** One member as an attach reports it. */
export interface AttachedMember {
  key: string;
  isHome: boolean;
  /** Absolute worktree path (the home workspace for the home). */
  path: string;
  branch: string;
  /** Null in a dry run that could not read a configured or cached default branch. */
  defaultBranch: string | null;
  targetBranch: string | null;
  state: 'planned' | 'preparing' | 'ready';
  baseSha?: string;
  /** Set when the default branch needs remote discovery (dry run only). */
  note?: string;
}

export interface AttachResult {
  issueId: string;
  home: string;
  dryRun: boolean;
  members: AttachedMember[];
  steps: string[];
}

export interface AttachOptions {
  dryRun?: boolean;
  /** An explicit home from the caller; refused when it differs from the pinned or resolved home. */
  homeOverride?: string;
  /** The request asks for a remote workspace; members support local workspaces only. */
  remote?: boolean;
  /** The request starts Docker containers; members support no container workspaces. */
  startDocker?: boolean;
  /** Whether the caller may use `projectKey`. Checked for the home and every requested key. Absent: allowed. */
  authorize?: (projectKey: string) => boolean | Promise<boolean>;
}

/** A refusal or failure that names the member key it concerns. */
export class MemberAttachError extends Error {
  constructor(readonly key: string, reason: string) {
    super(`Cannot attach ${key}: ${reason}`);
    this.name = 'MemberAttachError';
  }
}

/** A refusal or failure of a detach, naming the member key. A `MemberAttachError`, so callers map both alike. */
export class MemberDetachError extends MemberAttachError {
  constructor(key: string, reason: string) {
    super(key, reason);
    this.message = `Cannot remove ${key}: ${reason}`;
    this.name = 'MemberDetachError';
  }
}

/** Bounds for the attach route's subprocesses: no credential prompt, and no call holds the request forever. */
const GIT_TIMEOUT_MS = 2 * 60_000;
const INSTALL_TIMEOUT_MS = 20 * 60_000;
const noPromptEnv = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_TERMINAL_PROMPT: '0' });

async function git(cwd: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', [...args], { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, env: noPromptEnv() })).stdout.trim();
}

export { homeWorkspacePath } from './issue-members.js';

/**
 * The member's default branch: `workspace.default_branch`, else the remote HEAD
 * symref. A dry run never contacts the remote: it falls back to the cached
 * `refs/remotes/origin/HEAD` and returns null when that is absent too.
 */
async function resolveDefaultBranch(key: string, config: ProjectConfig, dryRun: boolean): Promise<string | null> {
  if (config.workspace?.default_branch) return config.workspace.default_branch;
  if (dryRun) {
    const cached = await git(config.path, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']).catch(() => '');
    return cached.replace(/^refs\/remotes\/origin\//, '') || null;
  }
  const listing = await git(config.path, ['ls-remote', '--symref', 'origin', 'HEAD']).catch((error: Error) => {
    throw new MemberAttachError(key, `could not read the remote default branch: ${error.message}`);
  });
  const match = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m.exec(listing);
  if (!match) throw new MemberAttachError(key, 'the remote does not advertise a default branch; set workspace.default_branch for this project');
  return match[1]!;
}

async function originUrl(config: ProjectConfig): Promise<string> {
  return git(config.path, ['remote', 'get-url', 'origin']).catch(() => '');
}

/** True when `dir` is a worktree of `checkout` on `branch`. */
export async function isMatchingWorktree(dir: string, checkout: string, branch: string): Promise<boolean> {
  try {
    const [common, expected, head] = await Promise.all([
      git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
      git(checkout, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
      git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    ]);
    return realpathSync(common) === realpathSync(expected) && head === branch;
  } catch {
    return false;
  }
}

function attachLockPath(issueId: string): string {
  return `${issueMembersPath(issueId)}.attach.lock`;
}

/**
 * Run `fn` under the issue's attach lock, which serializes every door that
 * changes the member set: attach, detach and (PAN-6983) adopt.
 */
export async function withIssueMemberLock<T>(issueId: string, label: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(issueMembersDir(), { recursive: true });
  return withFileLock(attachLockPath(issueId), fn, {
    label,
    // A strict fetch and worktree add can take minutes; never reclaim a live attach as stale.
    staleMs: 30 * 60_000,
    timeoutMs: 30 * 60_000,
    retryMs: 200,
  });
}

/** Attach one registered project to the issue. See {@link attachIssueMembers}. */
export async function attachIssueMember(issueId: string, key: string, options: AttachOptions = {}): Promise<AttachResult> {
  return attachIssueMembers(issueId, [key], options);
}

/**
 * Attach `keys` (in request order) to the issue's workspace, or resume the
 * unfinished entries of an earlier attach. The home workspace must exist,
 * except in a dry run. Repeating a finished attach changes nothing.
 */
export async function attachIssueMembers(issueId: string, keys: readonly string[], options: AttachOptions = {}): Promise<AttachResult> {
  const dryRun = options.dryRun === true;
  const home = resolveIssueHome(issueId);
  if (options.homeOverride && options.homeOverride !== home.key) {
    throw new MemberAttachError(options.homeOverride, `the issue's home is ${home.key}, so ${options.homeOverride} cannot be its home`);
  }
  const requested: string[] = [];
  for (const key of keys) {
    if (!isSafeMemberKey(key)) throw new MemberAttachError(key, 'it is not a safe project key');
    requireMemberConfig(key, issueId);
    const unsupported = staysLocalUnsupported(issueId, [key]); // PAN-8021
    if (unsupported) throw new MemberAttachError(key, unsupported);
    if (key !== home.key && !requested.includes(key)) requested.push(key);
  }
  const homeWs = homeWorkspacePath(home.config, issueId);
  // PAN-6983: the branch of a new member. A recorded member keeps its own (`memberSourceBranch`).
  const branch = defaultMemberBranch(issueId);
  const known = new Set(readIssueMembersSync(issueId)?.members.map((member) => member.key) ?? []);
  const added = requested.filter((key) => !known.has(key));
  await preflightMemberConfigs(issueId, home, added, options);
  if (dryRun) return planAttach(issueId, home, homeWs, branch, requested);
  if (!existsSync(homeWs)) throw new MemberAttachError(home.key, `the home workspace ${homeWs} does not exist yet; create it first`);

  return withIssueMemberLock(issueId, 'issue member attach', () => runAttach(issueId, home, homeWs, branch, requested, options));
}

/** Policy, container and permission refusals for the home and the keys being added. Reads config only. */
export async function preflightMemberConfigs(
  issueId: string,
  home: { key: string; config: ProjectConfig },
  added: readonly string[],
  options: AttachOptions,
): Promise<void> {
  if (added.length === 0) return;
  const first = added[0]!;
  const external = externalReviewCheckout(issueId); // PAN-7003
  if (external) throw new MemberAttachError(first, `${issueId.toUpperCase()} is reviewed from the external worktree ${external.path}, so it cannot span projects`);
  if (options.remote) throw new MemberAttachError(first, 'member projects support local workspaces only, not remote workspaces');
  if (options.startDocker) throw new MemberAttachError(first, 'member projects support no Docker workspaces (startDocker)');
  for (const [key, config] of [[home.key, home.config] as const, ...added.map((key) => [key, requireMemberConfig(key, issueId)] as const)]) {
    if (options.authorize && !(await options.authorize(key))) throw new MemberAttachError(key, `the caller has no permission for project ${key}`);
    if (config.workspace?.docker?.compose_template) throw new MemberAttachError(key, `project ${key} sets workspace.docker.compose_template; member projects support no container workspaces`);
    if (config.workspace?.docker?.traefik) throw new MemberAttachError(key, `project ${key} needs a container runtime (workspace.docker.traefik)`);
    if (config.workspace_command) throw new MemberAttachError(key, `project ${key} creates workspaces with workspace_command, which member projects do not support`);
    if (config.workspace?.type === 'polyrepo' || (config.workspace?.repos?.length ?? 0) > 1) {
      throw new MemberAttachError(key, `project ${key} is a polyrepo project; nested polyrepo members are not supported`);
    }
    if (isMergeTrainEnabledForProject(config)) throw new MemberAttachError(key, mergeTrainRefusal(key));
    if (config.auto_merge_default === 'hold') throw new MemberAttachError(key, `project ${key} holds merges for UAT batch promotion, which issues with member projects cannot use`);
  }
}

/**
 * PAN-6979: the merge-train refusal names the setting that lifts it and the
 * file that holds it, because with the merge train on globally every project
 * joins it until it opts out.
 */
export function mergeTrainRefusal(key: string): string {
  return `project ${key} merges through the merge train, which issues with member projects cannot use. `
    + `To gather it, set merge_train: disabled under ${key} in ${join(getOverdeckHome(), 'projects.yaml')}`;
}

/** Refuse adding to a set that work has already used: a claimed task or a member PR freezes it. */
function assertSetNotFrozen(issueId: string, homeWs: string, key: string): void {
  const items = readContinueState(homeWs, issueId)?.items ?? {};
  const claimed = Object.entries(items).find(([, item]) => item.claimedBy || item.status === 'in_progress' || item.status === 'completed');
  if (claimed) throw new MemberAttachError(key, `the member set of ${issueId} is frozen: task ${claimed[0]} was already claimed`);
  const pr = getMergeSet(issueId)?.repos.find((repo) => repo.artifactUrl);
  if (pr) throw new MemberAttachError(key, `the member set of ${issueId} is frozen: ${pr.repoKey} already has PR ${pr.artifactUrl}`);
}

/** Reserve disk for every new worktree before the first one is added. */
async function reserveMemberDisk(issueId: string, keys: readonly string[]): Promise<DiskReservation[]> {
  const held: DiskReservation[] = [];
  for (const key of keys) {
    const config = requireMemberConfig(key, issueId);
    const cost = await estimateWorkspaceDiskCost(config);
    const admission = await reserveDiskFloor({ path: config.path, bytes: cost.hostBytes, label: `member:${issueId.toLowerCase()}:${key}` });
    if (!admission.ok) {
      await Promise.all(held.map((reservation) => reservation.release()));
      throw new MemberAttachError(key, admission.error);
    }
    held.push(admission.reservation);
  }
  return held;
}

const FINISHED_PLAN_STATUSES = new Set(['proposed', 'approved', 'pending', 'running', 'completed', 'blocked']);

/** Mark every finished plan copy inside the home workspace `draft`, so finalize must run again. */
export async function invalidateFinishedPlan(homeWs: string, steps: string[]): Promise<void> {
  const candidates = new Set([findPlanSync(homeWs), getWorkspacePanPaths(homeWs).specPath, getLegacyWorkspacePanPaths(homeWs).specPath]);
  for (const path of candidates) {
    if (!path || !path.startsWith(`${homeWs}/`) || !existsSync(path)) continue;
    const doc = JSON.parse(readFileSync(path, 'utf-8')) as { plan?: { status?: string } };
    if (!doc.plan?.status || !FINISHED_PLAN_STATUSES.has(doc.plan.status)) continue;
    doc.plan.status = 'draft';
    await writeFile(path, `${JSON.stringify(doc, null, 2)}\n`);
    steps.push(`Marked ${path} draft: the plan must be finalized again for the new member set. A planner or the operator runs pan plan finalize; a work agent stops and asks for re-planning`);
  }
}

async function planAttach(
  issueId: string,
  home: { key: string; config: ProjectConfig },
  homeWs: string,
  branch: string,
  requested: readonly string[],
): Promise<AttachResult> {
  const record = readIssueMembersSync(issueId);
  const keys = [home.key, ...(record?.members.slice(1).map((member) => member.key) ?? []).filter((key) => !requested.includes(key)), ...requested];
  const members: AttachedMember[] = [];
  for (const [index, key] of keys.entries()) {
    const config = index === 0 ? home.config : requireMemberConfig(key, issueId);
    const recorded = record?.members.find((member) => member.key === key);
    const defaultBranch = recorded?.defaultBranch ?? await resolveDefaultBranch(key, config, true);
    members.push({
      key,
      isHome: index === 0,
      path: index === 0 ? homeWs : memberWorktreePath(homeWs, key, issueId),
      branch: recorded ? memberSourceBranch(issueId, recorded) : branch,
      defaultBranch,
      targetBranch: recorded?.targetBranch ?? config.workspace?.pr_target ?? defaultBranch,
      state: recorded?.state ?? 'planned',
      ...(recorded?.baseSha ? { baseSha: recorded.baseSha } : {}),
      ...(defaultBranch ? {} : { note: 'needs remote discovery of the default branch' }),
    });
  }
  return { issueId, home: home.key, dryRun: true, members, steps: members.map(describe) };
}

function describe(member: AttachedMember): string {
  const target = member.targetBranch ?? '(remote discovery required)';
  const base = member.defaultBranch ?? '(remote discovery required)';
  return `${member.isHome ? 'home' : 'member'} ${member.key}: ${member.path} on ${member.branch} from origin/${base}, PR target ${target}${member.state === 'ready' ? ' (ready)' : ''}`;
}

/** The home's record entry, read from its registered checkout and its existing workspace. */
export async function homeEntry(issueId: string, home: { key: string; config: ProjectConfig }, homeWs: string): Promise<IssueMemberEntry> {
  const defaultBranch = home.config.workspace?.default_branch || 'main';
  const baseSha = await git(home.config.path, ['rev-parse', '--verify', `refs/remotes/origin/${defaultBranch}^{commit}`])
    .catch(() => git(homeWs, ['rev-parse', '--verify', 'HEAD^{commit}']))
    .catch((error: Error) => {
      throw new MemberAttachError(home.key, `could not read the home base commit: ${error.message}`);
    });
  return {
    key: home.key,
    repository: memberRepositoryIdentity(home.config, await originUrl(home.config)),
    defaultBranch,
    baseSha,
    targetBranch: home.config.workspace?.pr_target || defaultBranch,
    state: 'ready',
  };
}

async function runAttach(
  issueId: string,
  home: { key: string; config: ProjectConfig },
  homeWs: string,
  branch: string,
  requested: readonly string[],
  options: AttachOptions,
): Promise<AttachResult> {
  const steps: string[] = [];
  const existing = readIssueMembersSync(issueId);
  const added = requested.filter((key) => !existing?.members.some((member) => member.key === key));
  if (added.length > 0) {
    assertSetNotFrozen(issueId, homeWs, added[0]!);
    await preflightMemberConfigs(issueId, home, added, options);
  }
  const disk = await reserveMemberDisk(issueId, added);
  try {
    return await attachReserved(issueId, home, homeWs, branch, existing, added, steps);
  } finally {
    await Promise.all(disk.map((reservation) => reservation.release()));
  }
}

async function attachReserved(
  issueId: string,
  home: { key: string; config: ProjectConfig },
  homeWs: string,
  branch: string,
  existing: ReturnType<typeof readIssueMembersSync>,
  added: readonly string[],
  steps: string[],
): Promise<AttachResult> {
  const pending: IssueMemberEntry[] = [];
  for (const key of added) {
    const config = requireMemberConfig(key, issueId);
    const defaultBranch = (await resolveDefaultBranch(key, config, false))!;
    pending.push({
      key,
      repository: memberRepositoryIdentity(config, await originUrl(config)),
      defaultBranch,
      targetBranch: config.workspace?.pr_target || defaultBranch,
      state: 'preparing',
    });
  }
  const record = await reserveIssueMembers(issueId, existing?.members[0] ?? await homeEntry(issueId, home, homeWs), pending);
  if (pending.length > 0) {
    steps.push(`Reserved ${pending.map((entry) => entry.key).join(', ')} as preparing`);
    await invalidateFinishedPlan(homeWs, steps);
  }

  const members: AttachedMember[] = [];
  for (const [index, entry] of record.members.entries()) {
    if (index === 0) {
      members.push({ key: entry.key, isHome: true, path: homeWs, branch: memberSourceBranch(issueId, entry), defaultBranch: entry.defaultBranch, targetBranch: entry.targetBranch, state: 'ready', baseSha: entry.baseSha });
      continue;
    }
    const config = requireMemberConfig(entry.key, issueId);
    const path = memberWorktreePath(homeWs, entry.key, issueId);
    const entryBranch = memberSourceBranch(issueId, entry);
    const ready = await prepareMember(issueId, entry, config, path, entryBranch, steps);
    members.push({ key: entry.key, isHome: false, path, branch: entryBranch, defaultBranch: ready.defaultBranch, targetBranch: ready.targetBranch, state: 'ready', baseSha: ready.baseSha });
  }
  return { issueId, home: home.key, dryRun: false, members, steps: [...steps, ...members.map(describe)] };
}

/** Bring one member to `ready`: reuse a matching worktree or add it from a strict fetch. */
async function prepareMember(
  issueId: string,
  entry: IssueMemberEntry,
  config: ProjectConfig,
  path: string,
  branch: string,
  steps: string[],
): Promise<IssueMemberEntry> {
  if (existsSync(path)) {
    if (!(await isMatchingWorktree(path, config.path, branch))) {
      throw new MemberAttachError(entry.key, `${path} exists but is not a ${branch} worktree of ${config.path}; it was left untouched`);
    }
    if (entry.state === 'ready') return entry;
  }
  // PAN-6983: only the adopt door adds an adopted member's worktree; attach never creates its branch.
  if (entry.adopted) {
    // git-config-write-ok: text of a refusal that names a command for the operator; nothing runs here.
    throw new MemberAttachError(entry.key, `it is an adopted PR (#${entry.adopted.number}) whose worktree ${path} is missing or not on ${branch}; add it again with \`git -C ${config.path} worktree add ${path} ${branch}\``);
  }
  if (existsSync(path)) {
    await provisionMember(issueId, entry.key, config, path, steps);
    const baseSha = entry.baseSha ?? await git(config.path, ['rev-parse', '--verify', `refs/remotes/origin/${entry.defaultBranch}^{commit}`])
      .catch((error: Error) => { throw new MemberAttachError(entry.key, `could not read origin/${entry.defaultBranch}: ${error.message}`); });
    steps.push(`Reused worktree ${path}`);
    return markReady(issueId, { ...entry, baseSha });
  }
  await mkdir(dirname(path), { recursive: true });
  const created = await createWorktree(config.path, path, branch, entry.defaultBranch, { strictFetch: true });
  if (!created.success || !created.baseSha) throw new MemberAttachError(entry.key, created.message);
  if (!(await isMatchingWorktree(path, config.path, branch))) {
    throw new MemberAttachError(entry.key, `the new worktree ${path} is not on ${branch}`);
  }
  await hideMemberPlanFiles(issueId, path);
  steps.push(`Created worktree ${path} on ${branch} from origin/${entry.defaultBranch}`);
  // Record the base first: a failed install below leaves the entry preparing, and a rerun resumes it.
  const reserved = { ...entry, baseSha: created.baseSha };
  await setIssueMemberEntry(issueId, reserved);
  await provisionMember(issueId, entry.key, config, path, steps);
  return markReady(issueId, reserved);
}

/** Write the member's own `.env` and run its own install step inside its worktree. */
async function provisionMember(issueId: string, key: string, config: ProjectConfig, path: string, steps: string[]): Promise<void> {
  const template = config.workspace?.env?.template;
  if (template) {
    writeWorkspaceEnvFile(path, replacePlaceholders(template, createWorkspacePlaceholders(config, issueId.toLowerCase(), path)));
    steps.push(`Wrote ${key} .env from its own template`);
  }
  const install = hasPackageJson(path)
    ? installCommandFor(config.package_manager || (existsSync(join(path, 'bun.lock')) ? 'bun' : 'npm'), path)
    : config.quality_gates?.install?.command;
  if (!install) return;
  try {
    await execFileAsync('sh', ['-c', install], { cwd: path, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: INSTALL_TIMEOUT_MS, env: noPromptEnv() });
  } catch (error) {
    throw new MemberAttachError(key, `its install step (${install}) failed in ${path}; rerun the attach to retry: ${(error as Error).message.slice(0, 300)}`);
  }
  steps.push(`Ran ${install} in ${path}`);
}

async function markReady(issueId: string, entry: IssueMemberEntry): Promise<IssueMemberEntry> {
  const ready: IssueMemberEntry = { ...entry, state: 'ready' };
  await setIssueMemberEntry(issueId, ready);
  return ready;
}

/** Who asks for a detach. Only the operator may remove a member. */
export type DetachCaller = 'operator' | 'conversation' | 'flywheel' | 'agent';

/** One current order book item of the issue, as `activeOrderBookIndex` reports it. */
export interface DetachBookEntry {
  panDir: string;
  book: { id: string };
  item: { memberProjects?: readonly string[] | undefined };
}

/**
 * The order books a detach corrects. The caller passes them (the route uses
 * `activeOrderBookIndex` and `setItemRequirements`), because importing the
 * order modules here closes an import cycle through `orders/resolver`.
 */
export interface DetachBooks {
  entries(issueId: string): Promise<{ entries: readonly DetachBookEntry[]; unreadable: readonly { owner: string; reason: string }[] }>;
  setMemberProjects(panDir: string, bookId: string, issueId: string, memberProjects: readonly string[]): Promise<unknown>;
}

export interface DetachOptions {
  caller: DetachCaller;
  books: DetachBooks;
}

export interface DetachResult {
  issueId: string;
  home: string;
  removed: string;
  steps: string[];
}

/**
 * Remove the clean, unused member `key` from the issue (see the module
 * header). Every refusal runs under the attach lock before anything changes.
 * The steps run book, plan, worktree, branch, record, so a failure part way is
 * finished by repeating the same command.
 */
export async function detachIssueMember(issueId: string, key: string, options: DetachOptions): Promise<DetachResult> {
  if (options.caller !== 'operator') throw new MemberDetachError(key, 'only the operator can remove a member project');
  if (!isSafeMemberKey(key)) throw new MemberDetachError(key, 'it is not a safe project key');
  const home = resolveIssueHome(issueId);
  if (key === home.key) throw new MemberDetachError(key, `it is the home of ${issueId}, and the home cannot be removed`);
  return withIssueMemberLock(issueId, 'issue member detach', () => runDetach(issueId, home, key, options));
}

/** Refuse once work used the set: an active claim, any member PR or a landed member. */
function assertNoMemberWork(issueId: string, homeWs: string, key: string): void {
  const items = readContinueState(homeWs, issueId)?.items ?? {};
  const active = Object.entries(items).find(([, item]) => item.status === 'in_progress' || (item.claimedBy && item.status !== 'completed'));
  if (active) throw new MemberDetachError(key, `task ${active[0]} of ${issueId} is claimed; pause the work and release the claim first`);
  const repos = getMergeSet(issueId)?.repos ?? [];
  const pr = repos.find((repo) => repo.artifactUrl || repo.artifactId);
  if (pr) throw new MemberDetachError(key, `${pr.repoKey} already has PR ${pr.artifactUrl ?? pr.artifactId}`);
  const landed = repos.find((repo) => repo.repoMerge === 'merged');
  if (landed) throw new MemberDetachError(key, `member ${landed.repoKey} has already landed`);
}

/** Refuse a worktree with local changes, untracked files or commits since its recorded base. */
async function assertUnusedWorktree(key: string, entry: IssueMemberEntry, path: string): Promise<void> {
  const status = await git(path, ['status', '--porcelain', '--untracked-files=all']);
  if (status) throw new MemberDetachError(key, `its worktree ${path} has local changes or untracked files; it was left untouched`);
  if (!entry.baseSha) throw new MemberDetachError(key, 'its record has no base commit, so commits since creation cannot be counted');
  const count = await git(path, ['rev-list', '--count', `${entry.baseSha}..HEAD`]);
  if (count !== '0') throw new MemberDetachError(key, `its branch has ${count} commit(s) since it was created; it was left untouched`);
}

async function runDetach(
  issueId: string,
  home: { key: string; config: ProjectConfig },
  key: string,
  options: DetachOptions,
): Promise<DetachResult> {
  const record = readIssueMembersSync(issueId);
  const entry = record?.members.find((member) => member.key === key);
  if (!record || !entry) throw new MemberDetachError(key, `it is not a member project of ${issueId}`);
  if (record.home === key) throw new MemberDetachError(key, `it is the home of ${issueId}, and the home cannot be removed`);
  const config = requireMemberConfig(key, issueId);
  const homeWs = homeWorkspacePath(home.config, issueId);
  const branch = memberSourceBranch(issueId, entry);
  const path = memberWorktreePath(homeWs, key, issueId);
  assertNoMemberWork(issueId, homeWs, key);
  const present = existsSync(path);
  if (present) {
    if (!(await isMatchingWorktree(path, config.path, branch))) {
      throw new MemberDetachError(key, `${path} is not a ${branch} worktree of ${config.path}; it was left untouched`);
    }
    await assertUnusedWorktree(key, entry, path);
  }

  const steps: string[] = [];
  await dropBookMember(issueId, key, options, steps);
  await invalidateFinishedPlan(homeWs, steps);
  if (present) {
    // Without --force git itself refuses a worktree that turned dirty since the check.
    await git(config.path, ['worktree', 'remove', path]).catch((error: Error) => {
      throw new MemberDetachError(key, `git worktree remove ${path} failed: ${error.message}`);
    });
    steps.push(`Removed worktree ${path} through ${config.path}`);
    // PAN-6983: an adopted PR's branch belongs to its author; Overdeck never deletes it.
    if (entry.adopted) steps.push(`Kept adopted branch ${branch} in ${config.path}`);
    else await deleteUnusedBranch(key, config.path, branch, entry.baseSha!, steps);
  }
  await removeIssueMemberEntry(issueId, key);
  steps.push(`Dropped ${key} from the membership record of ${issueId}`);
  return { issueId, home: home.key, removed: key, steps };
}

/** Delete the member's local feature branch when it still holds no commit beyond the base. */
async function deleteUnusedBranch(key: string, checkout: string, branch: string, baseSha: string, steps: string[]): Promise<void> {
  const count = await git(checkout, ['rev-list', '--count', `${baseSha}..refs/heads/${branch}`]).catch(() => null);
  if (count !== '0') {
    steps.push(`Kept branch ${branch} in ${checkout}: ${count === null ? 'it could not be read' : `it has ${count} commit(s)`}`);
    return;
  }
  const outcome = await deleteLocalBranch(checkout, branch, { force: true });
  steps.push(outcome === 'deleted' ? `Deleted unused branch ${branch} in ${checkout}` : `Kept branch ${branch} in ${checkout} (${outcome})`);
}

/** Drop `key` from the issue's item in every current order book that lists it. */
async function dropBookMember(issueId: string, key: string, options: DetachOptions, steps: string[]): Promise<void> {
  const { entries, unreadable } = await options.books.entries(issueId.toUpperCase());
  for (const entry of entries) {
    const members = entry.item.memberProjects ?? [];
    if (!members.includes(key)) continue;
    await options.books.setMemberProjects(entry.panDir, entry.book.id, issueId, members.filter((member) => member !== key));
    steps.push(`Removed ${key} from the member projects of ${issueId} in order book ${entry.book.id}`);
  }
  for (const failure of unreadable) steps.push(`Could not read the order books of ${failure.owner}: ${failure.reason}`);
}
