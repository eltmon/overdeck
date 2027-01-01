/**
 * Adopt existing PRs as the members of a spanning issue (PAN-6983).
 *
 * Ownership. This module is the one door that turns PRs an operator opened by
 * hand, on any branch, into members of an issue that spans registered
 * projects. The dashboard route (`POST /api/issues/:id/members` with
 * `intent: 'adopt'`) and key search (PAN-6984) call
 * {@link adoptIssueMemberPrs}. Attach (`member-attach.ts`) still owns members
 * Overdeck creates on `feature/<issue>`; both doors share the attach lock, the
 * policy preflight and the plan invalidation.
 *
 * Sequence. Refusals that need no forge or git come first: one PR per project
 * ("Pick one PR per project: <key> has #a and #b."), the home rule, a running
 * work agent, the project policies and the caller's permission. Then, for
 * every pick, home first: read the PR from its own forge; require that its
 * repository is the project's registered identity and that it is not from a
 * fork; fetch its head ref (`refs/pull/<n>/head` on GitHub,
 * `refs/merge-requests/<n>/head` on GitLab, which also holds the head of a
 * merged PR whose branch was deleted) and require it to equal the head the
 * forge reported; refuse a branch checked out in another worktree and a local
 * branch that has diverged from the PR head. Only when every pick passes does
 * anything change: the local branch is prepared with the rules PR workspace
 * adoption uses (`preparePrLocalBranch`), `git worktree add <path> <branch>`
 * adds the worktree (the canonical home workspace path for the home,
 * `.members/<key>/feature-<issue>` for a member), and that pick's record entry
 * is written at once (`targetBranch` = the PR base, `state: ready`, `branch`,
 * `adopted`). Last the PR links go into the merge set (`recordMemberArtifact`),
 * a home workspace the door created gets its workspaces-table row, and the
 * home's pipeline journal gets `members.adopted`, which the out-of-band merge
 * sweep accepts in place of `review.requested`.
 *
 * The home rule. The home is the project that owns the key's prefix
 * (`resolveIssueHome`). When its workspace does not exist yet, one pick must be
 * the home's PR, or the door refuses with "<KEY>'s home project <home> has no
 * PR picked. Overdeck needs the home to deliver a PR: pick the home's PR, or
 * open one in <home> first." When it exists, the door adds members only. The
 * result must span at least two projects.
 *
 * Never. Adoption never pushes, force-pushes, rebases or deletes a branch, and
 * never changes an existing member. It may add to a set that a PR or a claimed
 * task froze, but refuses while a work agent for the issue runs, and marks a
 * finished plan `draft` as attach does. It runs no review and no verification;
 * an automatic merge of the set still needs `pan review request`.
 *
 * Dry run. `dryRun: true` checks the picks and reads each PR from its forge,
 * but runs no git: a diverged local branch, a branch checked out elsewhere or
 * a moved head is found only by the real run.
 *
 * Retry. A pick whose project is already a member adopted from the same PR is
 * not adopted again, only linked again, so repeating a request that failed
 * part way finishes it. A pick for a project that is already a member any
 * other way is refused. A home worktree an earlier run added but did not
 * record is reused when it is on the PR's branch at its head. A refusal deletes the door's own fetch refs
 * (`refs/overdeck/adopt/<issue>/<n>`).
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';

import { getAgentState } from '../agents/agent-state-read.js';
import { preparePrLocalBranch } from '../git/pr-branch-prepare.js';
import { appendPipelineEntry } from '../cloister/pipeline-journal.js';
import { memberWorkspaceRoot, recordMemberArtifact } from '../merge-set.js';
import { findBranchWorktree } from '../overdeck/pr-outside-pipeline.js';
import { memberWorktreePath } from '../project-repos.js';
import type { ProjectConfig } from '../projects.js';
import { getProjectByPath, getWorkspaceForIssue } from '../workspaces/resolver.js';
import { createWorkspace as createWorkspaceRow, upsertProjectFromConfig } from '../workspaces/writer.js';
import {
  defaultMemberBranch,
  homeWorkspacePath,
  isPlainBranchName,
  memberSourceBranch,
  isSafeMemberKey,
  originMatchesRepository,
  readIssueMembersSync,
  registryRepositoryIdentity,
  requireMemberConfig,
  reserveIssueMembers,
  resolveIssueHome,
  type IssueMemberEntry,
  type IssueMembers,
} from './issue-members.js';
import { hideMemberPlanFiles, prepareTicketsWorkspace } from './tickets-workspace.js';
import {
  homeEntry,
  invalidateFinishedPlan,
  isMatchingWorktree,
  MemberAttachError,
  preflightMemberConfigs,
  withIssueMemberLock,
} from './member-attach.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 2 * 60_000;
const FULL_SHA = /^[0-9a-f]{40}$/i;

/** One PR to adopt: a registered project key and the PR (or MR) number in its repository. */
export interface AdoptPick {
  project: string;
  pr: number;
}

/** A PR as the adopt door needs it, read from the project's own forge. */
export interface AdoptablePrFacts {
  number: number;
  url: string;
  state: 'open' | 'merged' | 'closed';
  /** The source branch name. */
  headRef: string;
  headSha: string;
  /** The branch the PR merges into. */
  baseRef: string;
  /** The PR's base repository, normalized `owner/repo`. */
  repository: string;
  /** True when the head comes from another repository than the base (a fork). */
  fromFork: boolean;
}

export interface MemberAdoptDeps {
  /** Read PR `number` of `repository` (normalized `owner/repo`) from `forge`. Throws when it cannot be read. */
  readPr(forge: 'github' | 'gitlab', repository: string, number: number, checkout: string): Promise<AdoptablePrFacts>;
  /** Runs git with argv in `cwd`; resolves trimmed stdout; rejects on a non-zero exit. */
  git(cwd: string, args: readonly string[]): Promise<string>;
  /** True while a work agent for the issue runs. */
  workAgentRunning(issueId: string): boolean;
  now(): Date;
}

export interface AdoptOptions {
  dryRun?: boolean;
  /** Whether the caller may use `projectKey`. Checked for the home and every pick. Absent: allowed. */
  authorize?: (projectKey: string) => boolean | Promise<boolean>;
  deps?: Partial<MemberAdoptDeps>;
}

/** One adopted member as the door reports it. */
export interface AdoptedMember {
  key: string;
  isHome: boolean;
  path: string;
  branch: string;
  targetBranch: string;
  pr: { number: number; url: string; headSha: string; state: AdoptablePrFacts['state'] };
  /** `adopted` (done now), `already-adopted` (a retry) or `planned` (dry run). */
  state: 'adopted' | 'already-adopted' | 'planned';
}

export interface AdoptResult {
  issueId: string;
  home: string;
  dryRun: boolean;
  members: AdoptedMember[];
  steps: string[];
}

/** A refusal that names the project it concerns. A `MemberAttachError`, so callers map both alike (409). */
export class MemberAdoptError extends MemberAttachError {
  constructor(key: string, reason: string) {
    super(key, reason);
    this.message = `Cannot adopt for ${key}: ${reason}`;
    this.name = 'MemberAdoptError';
  }
}

/** The refusal when the home workspace is missing and no pick is the home's PR. */
export function missingHomePickRefusal(issueId: string, home: string): string {
  return `${issueId.toUpperCase()}'s home project ${home} has no PR picked. Overdeck needs the home to deliver a PR: pick the home's PR, or open one in ${home} first.`;
}

/** The refusal for two different PRs picked for one project. */
export function onePrPerProjectRefusal(key: string, numbers: readonly number[]): string {
  return `Pick one PR per project: ${key} has ${numbers.map((number) => `#${number}`).join(' and ')}.`;
}

async function defaultGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout.trim();
}

interface GitHubPull {
  number?: number; html_url?: string; state?: string; merged?: boolean; merged_at?: string | null;
  head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
  base?: { ref?: string; repo?: { full_name?: string } | null };
}

/**
 * GitHub: the REST pull, which names the head and base repositories, through
 * the GitHub App when it covers the repository, else through `gh api` (as
 * `findMergedGitHubArtifact` does for an uncovered repository).
 */
async function readGitHubPr(repository: string, number: number, checkout: string): Promise<AdoptablePrFacts> {
  const [owner, name] = repository.split('/') as [string, string];
  const { appCoversRepo } = await import('../github-app-installations.js');
  let pull: GitHubPull;
  if (await appCoversRepo(owner, name)) {
    const [{ githubApi }, { withDefaultGitHubCaller }] = await Promise.all([
      import('../github-app.js'),
      import('../github-quota/caller-context.js'),
    ]);
    pull = await withDefaultGitHubCaller('merge', () => githubApi<GitHubPull>(`/repos/${repository}/pulls/${number}`));
  } else {
    const { runGh } = await import('../github-quota/run-gh.js');
    const { stdout } = await runGh(['api', `repos/${repository}/pulls/${number}`], { caller: 'merge', cwd: checkout, timeout: GIT_TIMEOUT_MS });
    pull = JSON.parse(stdout) as GitHubPull;
  }
  const base = (pull.base?.repo?.full_name ?? repository).toLowerCase();
  const head = pull.head?.repo?.full_name?.toLowerCase();
  return {
    number: pull.number ?? number,
    url: pull.html_url ?? `https://github.com/${repository}/pull/${number}`,
    state: pull.merged === true || pull.merged_at ? 'merged' : pull.state === 'open' ? 'open' : 'closed',
    headRef: pull.head?.ref ?? '',
    headSha: pull.head?.sha ?? '',
    baseRef: pull.base?.ref ?? '',
    repository: base,
    // A deleted fork reports no head repository: never treat that as the base repository.
    fromFork: head !== base,
  };
}

/** GitLab: `glab api` on the MR, which names the source and target project ids. */
async function readGitLabMr(repository: string, number: number, checkout: string): Promise<AdoptablePrFacts> {
  const { gitLabCall } = await import('../gitlab-quota/gate.js');
  const { stdout } = await gitLabCall({ op: 'api merge_requests', host: null }, () => execFileAsync('glab', ['api', `projects/${encodeURIComponent(repository)}/merge_requests/${number}`], {
    cwd: checkout, encoding: 'utf8', timeout: GIT_TIMEOUT_MS,
  }));
  const mr = JSON.parse(stdout) as {
    iid?: number; web_url?: string; state?: string; source_branch?: string; target_branch?: string; sha?: string;
    source_project_id?: number; target_project_id?: number; references?: { full?: string };
  };
  const webPath = mr.web_url ? new URL(mr.web_url).pathname.replace(/\/-\/merge_requests\/\d+\/?$/, '').replace(/^\/+/, '') : repository;
  return {
    number: mr.iid ?? number,
    url: mr.web_url ?? '',
    state: mr.state === 'merged' ? 'merged' : mr.state === 'opened' ? 'open' : 'closed',
    headRef: mr.source_branch ?? '',
    headSha: mr.sha ?? '',
    baseRef: mr.target_branch ?? '',
    repository: webPath.toLowerCase(),
    fromFork: mr.source_project_id === undefined || mr.source_project_id !== mr.target_project_id,
  };
}

const defaultDeps: MemberAdoptDeps = {
  readPr: (forge, repository, number, checkout) => (forge === 'github' ? readGitHubPr(repository, number, checkout) : readGitLabMr(repository, number, checkout)),
  git: defaultGit,
  workAgentRunning: (issueId) => {
    const status = getAgentState(`agent-${issueId.toLowerCase()}`)?.status;
    return status === 'running' || status === 'starting';
  },
  now: () => new Date(),
};

/** One pick after every read-only check: what phase two writes. */
interface CheckedPick {
  key: string;
  config: ProjectConfig;
  isHome: boolean;
  path: string;
  /** The registered identity, e.g. `github:owner/repo`. */
  repository: string;
  forge: 'github' | 'gitlab';
  facts: AdoptablePrFacts;
  /** The local ref the fetched PR head was written to. */
  fetchedRef: string;
  /** Fetched base commit: the merge base of the PR head and its target. */
  baseSha: string;
  defaultBranch: string;
  /** True when the worktree already exists on the PR branch (a retry after a later failure). */
  reuse: boolean;
}

/**
 * Adopt `picks` (one PR per registered project) as members of `issueId`.
 * See the module header for every rule. Refusals throw `MemberAdoptError`
 * (or `IncompleteMembershipError` for a bad record) before anything changes.
 */
export async function adoptIssueMemberPrs(issueId: string, picks: readonly AdoptPick[], options: AdoptOptions = {}): Promise<AdoptResult> {
  const id = issueId.toUpperCase();
  const deps: MemberAdoptDeps = { ...defaultDeps, ...options.deps };
  const unique = checkPicks(id, picks);
  const home = resolveIssueHome(id);
  const homeWs = homeWorkspacePath(home.config, id);
  const record = readIssueMembersSync(id);
  const homeExists = existsSync(homeWs);
  const { toAdopt, retried } = partitionPicks(id, home.key, homeExists, record, unique);

  const members = new Set([...(record?.members.map((member) => member.key) ?? (homeExists ? [home.key] : [])), ...toAdopt.map((pick) => pick.project)]);
  if (members.size < 2) {
    throw new MemberAdoptError(home.key, `adopting these PRs leaves ${id} in one project (${[...members].join(', ') || home.key}); pick a PR in at least one other registered project`);
  }
  if (deps.workAgentRunning(id)) throw new MemberAdoptError(home.key, `a work agent for ${id} is running; stop it before adopting PRs`);
  const added = toAdopt.map((pick) => pick.project).filter((key) => key !== home.key);
  if (options.authorize && !(await options.authorize(home.key))) throw new MemberAdoptError(home.key, `the caller has no permission for project ${home.key}`);
  await preflightMemberConfigs(id, home, added, options.authorize ? { authorize: options.authorize } : {});

  if (options.dryRun) {
    const planned = await Promise.all(toAdopt.map(async (pick) => {
      const checked = await readPick(id, pick, home.key, homeWs, deps);
      return { checked, member: reportMember(checked, 'planned') };
    }));
    const report = [...retried.map((entry) => retriedMember(id, entry, home.key, homeWs)), ...planned.map(({ member }) => member)];
    return { issueId: id, home: home.key, dryRun: true, members: report, steps: report.map(describe) };
  }

  return withIssueMemberLock(id, 'issue member adopt', async () => {
    // Under the lock, the record is read again: a racing attach or adopt changed it, or it did not.
    const current = readIssueMembersSync(id);
    const again = partitionPicks(id, home.key, existsSync(homeWs), current, unique);
    if (deps.workAgentRunning(id)) throw new MemberAdoptError(home.key, `a work agent for ${id} is running; stop it before adopting PRs`);
    const steps: string[] = [];
    const checked: CheckedPick[] = [];
    try {
      for (const pick of again.toAdopt) {
        const read = await readPick(id, pick, home.key, homeWs, deps);
        checked.push(await checkLocal(id, read, deps, steps));
      }
    } catch (error) {
      // A refusal leaves none of the door's own fetch refs behind.
      const fetched = again.toAdopt.map((pick) => ({ checkout: requireMemberConfig(pick.project, id).path, ref: fetchRef(id, pick.pr) }));
      await Promise.all(fetched.map(({ checkout, ref }) => deps.git(checkout, ['update-ref', '-d', ref]).catch(() => undefined)));
      throw error;
    }
    const adopted = await writeAdoption(id, home, homeWs, current, checked, again.retried, deps, steps);
    const report = [...again.retried.map((entry) => retriedMember(id, entry, home.key, homeWs)), ...adopted];
    return { issueId: id, home: home.key, dryRun: false, members: report, steps: [...steps, ...report.map(describe)] };
  });
}

/** Text refusals: safe registered keys, positive PR numbers, one PR per project. Returns the picks without exact repeats. */
function checkPicks(issueId: string, picks: readonly AdoptPick[]): AdoptPick[] {
  if (picks.length === 0) throw new MemberAdoptError(issueId, 'no PR was picked');
  const byKey = new Map<string, number[]>();
  for (const pick of picks) {
    if (!isSafeMemberKey(pick.project)) throw new MemberAdoptError(pick.project, 'it is not a safe project key');
    requireMemberConfig(pick.project, issueId);
    if (!Number.isInteger(pick.pr) || pick.pr <= 0) throw new MemberAdoptError(pick.project, `${JSON.stringify(pick.pr)} is not a PR number`);
    const numbers = byKey.get(pick.project) ?? [];
    if (!numbers.includes(pick.pr)) numbers.push(pick.pr);
    byKey.set(pick.project, numbers);
  }
  for (const [key, numbers] of byKey) if (numbers.length > 1) throw new MemberAdoptError(key, onePrPerProjectRefusal(key, numbers));
  return [...byKey].map(([project, numbers]) => ({ project, pr: numbers[0]! }));
}

/** Which picks are new and which repeat an earlier adoption; refuses every pick that would change an existing member. */
function partitionPicks(
  issueId: string,
  homeKey: string,
  homeExists: boolean,
  record: IssueMembers | null,
  picks: readonly AdoptPick[],
): { toAdopt: AdoptPick[]; retried: IssueMemberEntry[] } {
  const toAdopt: AdoptPick[] = [];
  const retried: IssueMemberEntry[] = [];
  for (const pick of picks) {
    const existing = record?.members.find((member) => member.key === pick.project);
    if (existing?.adopted?.number === pick.pr) {
      retried.push(existing);
      continue;
    }
    if (existing) throw new MemberAdoptError(pick.project, `it is already a member of ${issueId}; adoption never changes an existing member`);
    // A home worktree with no record is one an earlier adoption left part way; `checkLocal` reuses it
    // only when it is on the PR's branch at the PR's head.
    if (pick.project === homeKey && homeExists && record) {
      throw new MemberAdoptError(pick.project, `the home workspace of ${issueId} already exists, so adoption adds members only`);
    }
    toAdopt.push(pick);
  }
  if (!homeExists && !toAdopt.some((pick) => pick.project === homeKey) && !retried.some((entry) => entry.key === homeKey)) {
    throw new MemberAdoptError(homeKey, missingHomePickRefusal(issueId, homeKey));
  }
  // The home first, then the picks in request order.
  toAdopt.sort((a, b) => Number(b.project === homeKey) - Number(a.project === homeKey));
  return { toAdopt, retried };
}

/** The forge read and its checks. Runs no git. */
async function readPick(issueId: string, pick: AdoptPick, homeKey: string, homeWs: string, deps: MemberAdoptDeps): Promise<CheckedPick> {
  const config = requireMemberConfig(pick.project, issueId);
  const identity = registryRepositoryIdentity(config);
  if (!identity) throw new MemberAdoptError(pick.project, `project ${pick.project} declares no github_repo or gitlab_repo, so Overdeck cannot read its PRs`);
  const forge = identity.slice(0, identity.indexOf(':')) as 'github' | 'gitlab';
  const repository = identity.slice(identity.indexOf(':') + 1);
  let facts: AdoptablePrFacts;
  try {
    facts = await deps.readPr(forge, repository, pick.pr, config.path);
  } catch (error) {
    throw new MemberAdoptError(pick.project, `could not read PR #${pick.pr} of ${repository}: ${(error as Error).message}`);
  }
  const pr = `PR #${pick.pr}`;
  if (facts.repository.toLowerCase() !== repository) throw new MemberAdoptError(pick.project, `${pr} is in ${facts.repository}, not ${pick.project}'s registered repository ${repository}`);
  if (facts.fromFork) throw new MemberAdoptError(pick.project, `${pr} comes from a fork; Overdeck adopts only PRs whose branch lives in ${repository}`);
  if (facts.state === 'closed') throw new MemberAdoptError(pick.project, `${pr} was closed without merging, so it cannot deliver ${issueId}'s change`);
  if (!FULL_SHA.test(facts.headSha)) throw new MemberAdoptError(pick.project, `the forge reported no head commit for ${pr}`);
  if (!isPlainBranchName(facts.headRef)) throw new MemberAdoptError(pick.project, `${pr}'s branch ${JSON.stringify(facts.headRef)} has characters Overdeck does not pass to git or a forge CLI`);
  if (!isPlainBranchName(facts.baseRef)) throw new MemberAdoptError(pick.project, `${pr}'s target ${JSON.stringify(facts.baseRef)} has characters Overdeck does not pass to git or a forge CLI`);
  const isHome = pick.project === homeKey;
  return {
    key: pick.project,
    config,
    isHome,
    path: isHome ? homeWs : memberWorktreePath(homeWs, pick.project, issueId),
    repository: identity,
    forge,
    facts: { ...facts, headSha: facts.headSha.toLowerCase() },
    fetchedRef: fetchRef(issueId, pick.pr),
    baseSha: '',
    defaultBranch: config.workspace?.default_branch || facts.baseRef,
    reuse: false,
  };
}

/**
 * The git checks of one pick, which write only Overdeck's own fetch refs: the
 * registered origin, the fetched PR head, the target's merge base, the branch
 * not checked out elsewhere and the local branch not diverged.
 */
async function checkLocal(issueId: string, pick: CheckedPick, deps: MemberAdoptDeps, steps: string[]): Promise<CheckedPick> {
  const git = (args: readonly string[]) => deps.git(pick.config.path, args);
  const { facts, key } = pick;
  const origin = await git(['remote', 'get-url', 'origin']).catch(() => '');
  if (!originMatchesRepository(origin, pick.repository)) {
    throw new MemberAdoptError(key, `the origin of ${pick.config.path} (${origin || 'none'}) is not the registered repository ${pick.repository}`);
  }
  const headRef = pick.forge === 'gitlab' ? `refs/merge-requests/${facts.number}/head` : `refs/pull/${facts.number}/head`;
  try {
    await git(['fetch', '--no-tags', 'origin', `+${headRef}:${pick.fetchedRef}`, `+refs/heads/${facts.baseRef}:refs/remotes/origin/${facts.baseRef}`]);
  } catch (error) {
    throw new MemberAdoptError(key, `could not fetch ${headRef} and ${facts.baseRef} from origin: ${(error as Error).message}`);
  }
  const fetched = (await git(['rev-parse', `${pick.fetchedRef}^{commit}`])).toLowerCase();
  if (fetched !== facts.headSha) {
    throw new MemberAdoptError(key, `origin's ${headRef} is at ${fetched.slice(0, 12)} but the forge reports PR #${facts.number} at ${facts.headSha.slice(0, 12)}; the PR moved, so adopt it again`);
  }
  const baseSha = await git(['merge-base', facts.headSha, `refs/remotes/origin/${facts.baseRef}`]).catch(() => '');
  if (!FULL_SHA.test(baseSha)) throw new MemberAdoptError(key, `PR #${facts.number}'s head shares no history with origin/${facts.baseRef}`);

  await git(['worktree', 'prune']);
  const listing = await git(['worktree', 'list', '--porcelain']);
  const elsewhere = findBranchWorktree(listing, facts.headRef, pick.path);
  if (elsewhere) {
    throw new MemberAdoptError(key, `branch ${facts.headRef} is checked out in ${elsewhere}; switch that checkout to another branch, then adopt again (Overdeck adds its own worktree of it)`);
  }
  let reuse = false;
  if (existsSync(pick.path)) {
    const head = await deps.git(pick.path, ['rev-parse', 'HEAD']).catch(() => '');
    if (!(await isMatchingWorktree(pick.path, pick.config.path, facts.headRef)) || head.toLowerCase() !== facts.headSha) {
      throw new MemberAdoptError(key, `${pick.path} already exists and is not a worktree of ${pick.config.path} on ${facts.headRef} at PR #${facts.number}'s head; it was left untouched`);
    }
    reuse = true;
    steps.push(`Reused worktree ${pick.path} on ${facts.headRef}`);
  }
  const localSha = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${facts.headRef}`]).catch(() => null);
  if (localSha && localSha.toLowerCase() !== facts.headSha) {
    const ancestor = await git(['merge-base', '--is-ancestor', localSha, facts.headSha]).then(() => true, () => false);
    if (!ancestor) throw new MemberAdoptError(key, divergedRefusal(pick, localSha));
  }
  return { ...pick, baseSha: baseSha.toLowerCase(), reuse };
}

/** The door's own ref for a fetched PR head; deleted once the branch is prepared or the pick refused. */
function fetchRef(issueId: string, pr: number): string {
  return `refs/overdeck/adopt/${issueId.toLowerCase()}/${pr}`;
}

function divergedRefusal(pick: CheckedPick, localSha: string): string {
  const { facts } = pick;
  return `local branch ${facts.headRef} (${localSha.slice(0, 7)}) in ${pick.config.path} has commits that are not in PR #${facts.number}, and they may be unpushed work; it was left unchanged. `
    + `Inspect them with \`git -C ${pick.config.path} log ${facts.headSha.slice(0, 12)}..${facts.headRef}\`, then push them to the PR or move them to another branch, and adopt again.`;
}

/**
 * Phase two, per pick and home first: branch, worktree, then its record entry,
 * so a failure part way leaves every finished pick recorded and a repeat of
 * the request resumes. Last the PR links of every adopted member of the
 * request (repeated picks included, so a link a failure missed is written),
 * the home's workspace row and the journal entry. Stops at the first failure,
 * naming the project.
 */
async function writeAdoption(
  issueId: string,
  home: { key: string; config: ProjectConfig },
  homeWs: string,
  current: IssueMembers | null,
  picks: readonly CheckedPick[],
  retried: readonly IssueMemberEntry[],
  deps: MemberAdoptDeps,
  steps: string[],
): Promise<AdoptedMember[]> {
  const homeExisted = existsSync(homeWs);
  let homeRecord: IssueMemberEntry | null = current?.members[0] ?? null;
  if (!homeRecord && homeExisted && !picks.some((pick) => pick.isHome)) {
    // A home workspace Overdeck made on `feature/<issue>`; any other branch is not one homeEntry can describe.
    const branch = await deps.git(homeWs, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '');
    if (branch !== defaultMemberBranch(issueId)) {
      throw new MemberAdoptError(home.key, `the home workspace ${homeWs} is on ${branch || 'a detached HEAD'}, not ${defaultMemberBranch(issueId)}, and has no membership record; inspect it, then remove it or create it again with pan workspace create`);
    }
    homeRecord = await homeEntry(issueId, home, homeWs);
  }
  for (const pick of picks) {
    const git = (args: readonly string[]) => deps.git(pick.config.path, args);
    try {
      if (!pick.reuse) {
        const prepared = await preparePrLocalBranch(git, pick.facts.headRef, pick.facts.headSha, pick.fetchedRef);
        if (prepared.kind === 'diverged') throw new MemberAdoptError(pick.key, divergedRefusal(pick, prepared.localSha));
        steps.push(`${prepared.kind === 'created' ? 'Created' : prepared.kind === 'fast-forwarded' ? 'Fast-forwarded' : 'Kept'} branch ${pick.facts.headRef} in ${pick.config.path} at PR #${pick.facts.number}'s head`);
        await mkdir(dirname(pick.path), { recursive: true });
        // git-config-write-ok: checks out the branch prepared above; it creates no branch and sets no upstream.
        await git(['worktree', 'add', pick.path, pick.facts.headRef]);
        steps.push(`Added worktree ${pick.path} on ${pick.facts.headRef}`);
      }
      // PAN-8090: a reused home is one that an earlier adoption left. One with a workspace row can be older than issues_repo, and gets no mark.
      if (!pick.isHome) await hideMemberPlanFiles(issueId, pick.path);
      else if (!pick.reuse || !getWorkspaceForIssue(issueId)) await prepareTicketsWorkspace(issueId, homeWs);
      const head = (await deps.git(pick.path, ['rev-parse', 'HEAD'])).toLowerCase();
      const branch = await deps.git(pick.path, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
      if (head !== pick.facts.headSha || branch !== pick.facts.headRef) {
        throw new MemberAdoptError(pick.key, `the worktree ${pick.path} is on ${branch || '(detached)'} at ${head.slice(0, 12)}, not ${pick.facts.headRef} at PR #${pick.facts.number}'s head`);
      }
    } finally {
      await git(['update-ref', '-d', pick.fetchedRef]).catch(() => undefined);
    }
    const entry = adoptedEntry(pick, deps.now());
    if (pick.isHome) homeRecord = entry;
    await reserveIssueMembers(issueId, homeRecord!, pick.isHome ? [] : [entry]);
    steps.push(`Recorded ${pick.key} as an adopted ${pick.isHome ? 'home' : 'member'} of ${issueId}`);
  }

  // A home this door created (now or in a run that failed part way) has no workspaces-table row yet.
  await registerHomeWorkspace(issueId, home, homeWs, homeRecord!, steps);
  if (homeExisted) await invalidateFinishedPlan(homeWs, steps);

  const linked = [
    ...retried.map((entry) => ({ key: entry.key, url: entry.adopted!.url, number: entry.adopted!.number, branch: memberSourceBranch(issueId, entry), headSha: entry.adopted!.headSha })),
    ...picks.map((pick) => ({ key: pick.key, url: pick.facts.url, number: pick.facts.number, branch: pick.facts.headRef, headSha: pick.facts.headSha })),
  ];
  for (const link of linked) {
    // The home is root 0 of the members layout, at the home workspace path; a member is found by its exact key.
    await recordMemberArtifact(issueId, memberWorkspaceRoot(issueId, homeWs, link.key), { url: link.url, id: String(link.number) });
    steps.push(`Linked ${link.key} to ${link.url}`);
  }
  // Every member this request adopted or linked again, so a retry that only relinks still journals one.
  if (linked.length > 0) {
    appendPipelineEntry(homeWs, {
      type: 'members.adopted',
      issueId,
      source: 'member-adopt',
      data: { members: linked.map((link) => ({ key: link.key, prNumber: link.number, branch: link.branch, headSha: link.headSha })) },
    });
  }
  return picks.map((pick) => reportMember(pick, 'adopted'));
}

/** The workspaces-table row of a home workspace the door created, as `createWorkspace` writes it. */
async function registerHomeWorkspace(
  issueId: string,
  home: { key: string; config: ProjectConfig },
  homeWs: string,
  entry: IssueMemberEntry,
  steps: string[],
): Promise<void> {
  if (getWorkspaceForIssue(issueId)) return;
  if (!getProjectByPath(home.config.path)) upsertProjectFromConfig(home.key, home.config);
  const project = getProjectByPath(home.config.path);
  if (!project) throw new MemberAdoptError(home.key, `project ${home.key} could not be registered for the workspace row of ${issueId}`);
  await createWorkspaceRow({
    projectId: project.id,
    kind: 'issue',
    name: `feature-${issueId.toLowerCase()}`,
    path: homeWs,
    branchName: memberSourceBranch(issueId, entry),
    issueId,
  });
  steps.push(`Registered the home workspace ${homeWs}`);
}

function adoptedEntry(pick: CheckedPick, now: Date): IssueMemberEntry {
  return {
    key: pick.key,
    repository: pick.repository,
    defaultBranch: pick.defaultBranch,
    baseSha: pick.baseSha,
    targetBranch: pick.facts.baseRef,
    state: 'ready',
    branch: pick.facts.headRef,
    adopted: { number: pick.facts.number, url: pick.facts.url, headSha: pick.facts.headSha, adoptedAt: now.toISOString() },
  };
}

function reportMember(pick: CheckedPick, state: AdoptedMember['state']): AdoptedMember {
  return {
    key: pick.key,
    isHome: pick.isHome,
    path: pick.path,
    branch: pick.facts.headRef,
    targetBranch: pick.facts.baseRef,
    pr: { number: pick.facts.number, url: pick.facts.url, headSha: pick.facts.headSha, state: pick.facts.state },
    state,
  };
}

function retriedMember(issueId: string, entry: IssueMemberEntry, homeKey: string, homeWs: string): AdoptedMember {
  const isHome = entry.key === homeKey;
  return {
    key: entry.key,
    isHome,
    path: isHome ? homeWs : memberWorktreePath(homeWs, entry.key, issueId),
    branch: entry.branch ?? '',
    targetBranch: entry.targetBranch,
    pr: { number: entry.adopted!.number, url: entry.adopted!.url, headSha: entry.adopted!.headSha, state: 'open' },
    state: 'already-adopted',
  };
}

function describe(member: AdoptedMember): string {
  const what = member.state === 'planned' ? 'would adopt' : member.state === 'already-adopted' ? 'already adopted' : 'adopted';
  return `${member.isHome ? 'home' : 'member'} ${member.key}: ${what} PR #${member.pr.number} (${member.branch} into ${member.targetBranch}) at ${member.path}`;
}
