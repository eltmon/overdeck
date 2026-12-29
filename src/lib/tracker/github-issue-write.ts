/**
 * PAN-7293: may Overdeck write to GitHub issue `#<n>` for the issue `<PREFIX>-<n>`?
 *
 * A project can name Linear or Rally and have a `github_repo`, with nothing that
 * says where its tickets are ({@link trackerConflict}). Overdeck reads such an id
 * as the GitHub issue with that number, and that can be something else: a pull
 * request, or an unrelated issue that a merge would label or close. So before
 * the first label, reopen, close or comment it checks once per issue:
 *
 * 1. GitHub `#<n>` is an issue, not a pull request.
 * 2. The issue's plan links that GitHub issue, or has its title.
 * 3. Without a plan, Linear is asked: it has no ticket with that id, or one with
 *    the same title. Rally reports a failed read as "not found", so only a
 *    ticket with the same title counts there.
 *
 * What cannot be read is not written, and is checked again at the next write.
 * Every other project answers without any read. The answer is kept in memory
 * only; the reason is one activity entry per issue.
 *
 * Every writer to a GitHub issue asks {@link githubIssueWriteRefusal}.
 */
import { readFile } from 'node:fs/promises';
import { Effect } from 'effect';
import { emitActivityEntryOncePortable } from '../activity-logger.js';
import { runGh } from '../github-quota/run-gh.js';
import { findWorkspacePath } from '../lifecycle/workspace-lookup.js';
import { trackerConflict, trackerConflictSentence } from '../project-tracker-type.js';
import { issueResponsibility } from '../projects/responsible.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../projects.js';
import { resolveGitHubIssue } from '../tracker-utils.js';
import { _resetForeignGitHubIssuesForTests, setForeignGitHubIssue } from './foreign-github-issues.js';
import { ticketStatusKeptReason, trackerOwnsStatus } from './status-owner.js';

export interface IssuePlanOrigin { title: string; links: string[] }

export interface GitHubIssueWriteDeps {
  github: (repo: string, number: number) => Promise<{ title: string; isPullRequest: boolean }>;
  plan: (issueId: string, projectPath: string) => Promise<IssuePlanOrigin | null>;
  /** The title of the ticket in the tracker the project names; null when it certainly has none. Throws when unknown. */
  ticketTitle: (tracker: 'linear' | 'rally', issueId: string) => Promise<string | null>;
  announce: (id: string, message: string, issueId: string) => Promise<unknown>;
}

async function readGitHubIssue(repo: string, number: number) {
  const { stdout } = await runGh(['api', `repos/${repo}/issues/${number}`], { fallbackCaller: 'lifecycle', timeout: 15_000 });
  const issue = JSON.parse(stdout) as { title?: unknown; pull_request?: unknown };
  if (typeof issue.title !== 'string') throw new Error(`GitHub gave no title for ${repo}#${number}`);
  return { title: issue.title, isPullRequest: Boolean(issue.pull_request) };
}

async function readPlanOrigin(issueId: string, projectPath: string): Promise<IssuePlanOrigin | null> {
  // Loaded here: every tracker write imports this module, and almost none reads a plan.
  const [{ findIssuePlan }, { hostGitEnv }, { execFile }, { promisify }] = await Promise.all([
    import('../xbrief/issue-plan-lookup.js'), import('../git/folder-git.js'), import('node:child_process'), import('node:util'),
  ]);
  const locator = await findIssuePlan({ issueId, projectRoot: projectPath, localWorkspace: findWorkspacePath(projectPath, issueId.toLowerCase()) });
  if (!locator) return null;
  const raw = locator.startsWith('refs/')
    ? (await promisify(execFile)('git', ['show', locator], { cwd: projectPath, env: await hostGitEnv(projectPath), encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024 })).stdout
    : await readFile(locator, 'utf-8');
  const plan = (JSON.parse(raw) as { plan?: { title?: unknown; references?: Array<{ uri?: unknown }> } }).plan;
  return {
    title: typeof plan?.title === 'string' ? plan.title : '',
    links: (Array.isArray(plan?.references) ? plan.references : []).flatMap((reference) => (typeof reference?.uri === 'string' ? [reference.uri] : [])),
  };
}

async function readTicketTitle(tracker: 'linear' | 'rally', issueId: string): Promise<string | null> {
  if (tracker === 'linear') {
    const { getLinearApiKey } = await import('../lifecycle/types.js');
    const apiKey = await getLinearApiKey();
    if (!apiKey) throw new Error('Linear is not connected');
    const { createLinearClient } = await import('./linear-client.js');
    const [team, number] = issueId.toUpperCase().split('-');
    // A filter answers an empty list for a missing ticket (also for a team this key cannot see) and throws for a failed
    // read; `getIssue` says "not found" for both. An archived ticket is a ticket too, and is left out unless asked for.
    const { nodes } = await createLinearClient(apiKey).issues({ filter: { number: { eq: Number(number) }, team: { key: { eq: team } } }, first: 1, includeArchived: true });
    return nodes[0]?.title ?? null;
  }
  const [{ loadConfigSync }, { createTrackerFromConfig }] = await Promise.all([import('../config.js'), import('./factory.js')]);
  return (await Effect.runPromise(createTrackerFromConfig(loadConfigSync().trackers, 'rally').getIssue(issueId))).title;
}

const defaultDeps: GitHubIssueWriteDeps = {
  github: readGitHubIssue,
  plan: readPlanOrigin,
  ticketTitle: readTicketTitle,
  announce: (id, message, issueId) => emitActivityEntryOncePortable({ id, source: 'dashboard', level: 'warn', audience: 'feed', message, issueId }),
};

const sameTitle = (a: string, b: string): boolean => {
  const plain = (title: string) => title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return plain(a) !== '' && plain(a) === plain(b);
};

/** Why GitHub `#<n>` is not known to be this issue, or null when it is. Throws when something could not be read. */
async function mismatch(issueId: string, tracker: 'linear' | 'rally', repo: string, number: number, projectPath: string, deps: GitHubIssueWriteDeps): Promise<string | null> {
  const github = await deps.github(repo, number);
  if (github.isPullRequest) return `${repo}#${number} is a pull request`;
  const plan = await deps.plan(issueId, projectPath);
  if (plan) {
    const link = `/${repo}/issues/${number}`.toLowerCase();
    if (sameTitle(plan.title, github.title) || plan.links.some((uri) => uri.toLowerCase().replace(/[?#].*$/, '').endsWith(link))) return null;
    return `the work was started as "${plan.title}", and ${repo}#${number} is "${github.title}"`;
  }
  const ticket = await deps.ticketTitle(tracker, issueId);
  return ticket === null || sameTitle(ticket, github.title) ? null : `the ticket is "${ticket}", and ${repo}#${number} is "${github.title}"`;
}

/** By `<repo>#<n>`. A failed read is not kept. */
const checked = new Map<string, Promise<string | null>>();

export function _resetGitHubIssueWriteForTests(): void {
  checked.clear();
  _resetForeignGitHubIssuesForTests();
}

/**
 * - `kept`: the tracker owns the ticket's status.
 * - `other`: GitHub `#<n>` is something else.
 * - `unknown`: it could not be checked now; the next write checks again.
 * - `elsewhere`: another dashboard on this machine is responsible for the issue (PAN-7850). For a ticket of any tracker.
 */
export type GitHubIssueWrite = { may: true } | { may: false; kind: 'kept' | 'other' | 'unknown' | 'elsewhere'; reason: string };

/**
 * Why Overdeck must not write to the GitHub issue behind this id, or null when
 * it may. Never rejects. For callers that skip the write and go on with their
 * other work; one that ends the issue's life asks {@link githubIssueWrite}.
 */
export async function githubIssueWriteRefusal(issueId: string, overrides: Partial<GitHubIssueWriteDeps> = {}): Promise<string | null> {
  const write = await githubIssueWrite(issueId, overrides);
  return write.may ? null : write.reason;
}

/** Also after the operator settled the project's tracker: the rows of the issue may change again. */
function allowed(issueId: string): GitHubIssueWrite {
  setForeignGitHubIssue(issueId, false);
  return { may: true };
}

/** May Overdeck write to the GitHub issue behind this id? Never rejects. */
export async function githubIssueWrite(issueId: string, overrides: Partial<GitHubIssueWriteDeps> = {}): Promise<GitHubIssueWrite> {
  const here = issueResponsibility(issueId);
  if (!here.ours) return { may: false, kind: 'elsewhere', reason: here.reason };
  const deps = { ...defaultDeps, ...overrides };
  let home: ReturnType<typeof resolveProjectFromIssueSync> = null;
  let conflict: ReturnType<typeof trackerConflict> = null;
  try {
    home = resolveProjectFromIssueSync(issueId);
    const project = home ? getProjectSync(home.projectKey) : null;
    conflict = project ? trackerConflict(project) : null;
  } catch {
    // An issue of no readable project is judged as before.
  }
  if (trackerOwnsStatus(issueId)) {
    const reason = ticketStatusKeptReason(issueId);
    // A gathered ticket. Its project may still have its issues on GitHub, and then nobody would know why they stay as they are.
    if (home && conflict) await deps.announce(`github-issue-write-kept:${issueId.toUpperCase()}`, `${reason}. ${trackerConflictSentence(home.projectKey, conflict)}`, issueId.toUpperCase()).catch(() => undefined);
    return { may: false, kind: 'kept', reason };
  }
  if (!home || !conflict) return allowed(issueId);
  const gh = resolveGitHubIssue(issueId);
  if (!gh.isGitHub) return allowed(issueId);

  const repo = `${gh.owner}/${gh.repo}`;
  const target = `${repo}#${gh.number}`;
  let answer = checked.get(target);
  if (!answer) {
    answer = mismatch(issueId, conflict.tracker, repo, gh.number, home.projectPath, deps);
    checked.set(target, answer);
  }
  let why: string | null;
  let kind: 'other' | 'unknown' = 'other';
  try {
    why = await answer;
  } catch (error) {
    checked.delete(target);
    kind = 'unknown';
    why = `it could not check that ${target} is this issue (${error instanceof Error ? error.message : String(error)})`;
  }
  if (why === null) return allowed(issueId);
  if (kind === 'other') setForeignGitHubIssue(issueId, true);
  const refusal = `Overdeck wrote nothing to GitHub for ${issueId.toUpperCase()}: ${why}. ${trackerConflictSentence(home.projectKey, conflict)}`;
  await deps.announce(`github-issue-write:${target}`, refusal, issueId.toUpperCase()).catch(() => undefined);
  return { may: false, kind, reason: refusal };
}
