/**
 * Every conversation that worked on an issue (PAN-7324).
 *
 * A conversation can work on many issues and is linked to one of them at most,
 * so its issue link does not tell who built an issue. The commits do: the git
 * shims sign each one with `Overdeck-Conversation: <session>` or
 * `Overdeck-Agent: <session>` (`launcher-git-guard.ts`). This read puts together:
 *
 * - `issue`: the row is linked to the issue. An agent's row is always linked.
 * - `review`: the same, for the issue's reviewers.
 * - `commits`: the row signed a commit of the issue's pull requests. A commit on
 *   the target branch that touches only planning files does not count.
 * - `pull-request`: the row opened the issue's pull request or was given it.
 * - `cost`: the issue has cost of the row.
 *
 * Archived rows count, because a finished conversation is archived. Commits are
 * read from the clone as the last fetch left it, so no request goes to the forge.
 */
import { isFlywheelConversationName } from '../flywheel/constants.js';
import { listIssueCostConversations } from '../costs/issue-conversations.js';
import { hostGitEnv } from '../git/folder-git.js';
import { resolveProjectReposForIssue } from '../project-repos.js';
import { execFileRead } from '../spawn-helper/client.js';
import { LEGACY_CONVERSATION_SELECT, type LegacyConversationRow } from './conversation-select.js';
import { isAgentConversationName, rowToLegacyConversation, type LegacyConversation } from './conversations.js';
import { getOverdeckDatabase } from './infra.js';
import { RALLY_ID_LOWER } from '../issue-id-pattern.js';

export type IssueWorkReason = 'issue' | 'review' | 'commits' | 'pull-request' | 'cost';

export interface IssueWork {
  reasons: IssueWorkReason[];
  /** The issue's pull requests that the row opened, was given or, for an agent, worked on. Ascending. */
  pullRequests: number[];
  /** Other issues of a conversation that is not linked to this one. */
  alsoWorkedOn: string[];
}

export type IssueConversation = LegacyConversation & { sessionAlive: boolean; issueWork: IssueWork };

interface PullRequestLinkRow {
  name: string;
  number: number;
  source: string;
  headBranch: string;
}

const TRAILER = /^Overdeck-(?:Conversation|Agent):[ \t]*(\S+)[ \t]*$/gim;
/** An order book or backlog commit that a branch brought along from a local main ahead of origin. */
const PLANNING_MESSAGE = /^\* chore\((?:orders\):|workspace\): (?:backlog sequence|flywheel state))/;
const MAX_BRANCH_COMMITS = 500;
const CACHE_MAX = 256;

/** Sessions of the merged commits, by clone, head of the target branch, issue and pull requests. */
const mergedCache = new Map<string, Promise<ReadonlySet<string>>>();

export function _resetIssueConversationsForTests(): void {
  mergedCache.clear();
}

/** One git read in a clone; also for `worked-issues.ts`. */
export async function git(repo: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileRead('git', ['-c', 'log.showSignature=false', ...args], {
    cwd: repo,
    encoding: 'utf-8',
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
    env: await hostGitEnv(repo),
  });
  return stdout;
}

/** The sessions that signed the commits of a `%x1e%s%x1f%b` log whose subject passes. */
function signersOf(log: string, passes: (subject: string) => boolean): Set<string> {
  const sessions = new Set<string>();
  for (const commit of log.split('\x1e')) {
    const [subject = '', body = ''] = commit.split('\x1f');
    if (!passes(subject.trim())) continue;
    // A squash commit holds the messages of all its commits, one `* <subject>` each, with
    // their trailers in the middle of its body, where git's own trailer parser does not look.
    for (const message of body.split(/^(?=\* )/m)) {
      if (PLANNING_MESSAGE.test(message)) continue;
      for (const match of message.matchAll(TRAILER)) sessions.add(match[1]!);
    }
  }
  return sessions;
}

/** An order book commit names the issues it adds. Alone, planning files are no work on them. */
const NOT_PLANNING = ['.', ':(exclude).pan', ':(exclude).overdeck'];

/** Commits on the target branch: a squash commit names the issue in its subject, or ends in `(#<pull request>)`. */
function mergedSigners(repo: string, head: string, issueId: string, pullRequests: readonly number[]): Promise<ReadonlySet<string>> {
  const key = [repo, head, issueId, ...pullRequests].join('\0');
  const hit = mergedCache.get(key);
  if (hit) return hit;
  const named = new RegExp(`(?<![A-Z0-9-])${issueId}(?![0-9])`, 'i');
  const numbers = new Set(pullRequests);
  const passes = (subject: string) => named.test(subject) || numbers.has(Number(/\(#(\d+)\)$/.exec(subject)?.[1]));
  const greps = [issueId, ...pullRequests.map((number) => `(#${number})`)].map((text) => `--grep=${text}`);
  const read = git(repo, ['log', head, '-F', '-i', ...greps, '--format=%x1e%s%x1f%b', '--', ...NOT_PLANNING]).then((log) => signersOf(log, passes));
  mergedCache.set(key, read);
  read.catch(() => mergedCache.delete(key));
  if (mergedCache.size > CACHE_MAX) mergedCache.delete(mergedCache.keys().next().value!);
  return read;
}

/** Commits on the issue's pushed branches that the target branch does not have. */
async function branchSigners(repo: string, target: string, branches: readonly string[]): Promise<ReadonlySet<string>> {
  const patterns = branches.flatMap((branch) => [`refs/remotes/origin/${branch}`, `refs/remotes/origin/${branch}-*`]);
  const refs = (await git(repo, ['for-each-ref', '--format=%(refname)', ...patterns])).split('\n').filter(Boolean);
  if (refs.length === 0) return new Set();
  const log = await git(repo, ['log', ...refs, '--not', target, '--no-merges', `--max-count=${MAX_BRANCH_COMMITS}`, '--format=%x1e%s%x1f%b', '--']);
  return signersOf(log, () => true);
}

/** The sessions that signed the commits of the issue's pull requests. A clone that git cannot read adds none. */
async function readSigners(issueId: string, pullRequests: readonly number[]): Promise<Set<string>> {
  const repos = (() => {
    try { return resolveProjectReposForIssue(issueId) ?? []; } catch { return []; }
  })();
  const id = issueId.toLowerCase();
  const found = await Promise.all(repos.map(async ({ repoPath, sourceBranch, targetBranch }) => {
    try {
      const target = `refs/remotes/origin/${targetBranch}`;
      const head = (await git(repoPath, ['rev-parse', '--verify', '--quiet', target])).trim();
      return await Promise.all([
        // A number names a pull request of one repository only.
        mergedSigners(repoPath, head, issueId, repos.length === 1 ? pullRequests : []),
        branchSigners(repoPath, target, [...new Set([sourceBranch, `feature/${id}`, `strike/${id}`])]),
      ]);
    } catch {
      return [];
    }
  }));
  return new Set(found.flat().flatMap((sessions) => [...sessions]));
}

const LINK_SELECT = `
  SELECT c.name AS name, l.number AS number, l.source AS source, lower(json_extract(l.snapshot_json, '$.headBranch')) AS headBranch
  FROM conversation_pull_requests l JOIN conversations c ON c.id = l.conversation_id
  WHERE l.dismissed_at IS NULL AND l.snapshot_json IS NOT NULL`;

function placeholders(values: readonly unknown[]): string {
  return values.map(() => '?').join(', ');
}

/** Links to the pull requests on the issue's branches: `feature/<id>`, `feature/<id>-<anything>` and `strike/<id>`. */
function listIssuePullRequestLinks(issueId: string): PullRequestLinkRow[] {
  const id = issueId.toLowerCase();
  return getOverdeckDatabase()
    .prepare(`${LINK_SELECT} AND (headBranch IN (?, ?) OR headBranch LIKE ?)`)
    .all(`feature/${id}`, `strike/${id}`, `feature/${id}-%`) as PullRequestLinkRow[];
}

/** Name → the issues of the pull requests it opened or was given, from their branch names. */
function listIssuesByConversation(names: readonly string[]): Map<string, Set<string>> {
  const issues = new Map<string, Set<string>>();
  if (names.length === 0) return issues;
  const rows = getOverdeckDatabase()
    .prepare(`${LINK_SELECT} AND l.source <> 'branch' AND c.name IN (${placeholders(names)}) ORDER BY l.number DESC`)
    .all(...names) as PullRequestLinkRow[];
  for (const { name, headBranch } of rows) {
    const id = new RegExp(`^(?:feature|strike)/(${RALLY_ID_LOWER}|[a-z][a-z0-9]*-\\d+)(?:-|$)`).exec(headBranch ?? '')?.[1];
    if (id) issues.set(name, (issues.get(name) ?? new Set()).add(id.toUpperCase()));
  }
  return issues;
}

function listRows(issueId: string, sessions: readonly string[]): LegacyConversation[] {
  const names = [...new Set(sessions.flatMap((session) => (session.startsWith('conv-') ? [session, session.slice('conv-'.length)] : [session])))];
  const rows = getOverdeckDatabase()
    .prepare(`${LEGACY_CONVERSATION_SELECT}
      WHERE (c.issue_id IN (SELECT issue_id FROM conversations WHERE UPPER(issue_id) = ?)
          OR c.name IN (${placeholders(names)}) OR c.tmux_session IN (${placeholders(names)}))
        AND c.origin <> 'vault'
      ORDER BY c.created_at DESC`)
    .all(issueId, ...names, ...names) as LegacyConversationRow[];
  return rows.map(rowToLegacyConversation);
}

/** Every conversation that worked on the issue, newest first. `issueId` is a valid issue ID (`parseIssueId`). */
export async function listConversationsOnIssue(
  issueId: string,
  sessionExists: (session: string) => Promise<boolean>,
): Promise<IssueConversation[]> {
  const issue = issueId.toUpperCase();
  const links = listIssuePullRequestLinks(issue);
  const signers = await readSigners(issue, [...new Set(links.map((link) => link.number))].sort((a, b) => a - b));
  const cost = new Set(listIssueCostConversations(issue));
  // A `branch` link only says that a folder had the branch checked out. The Flywheel gets the pull requests of every issue.
  const given = links.filter((link) => link.source !== 'branch' && !isFlywheelConversationName(link.name));

  const found = listRows(issue, [...signers, ...cost, ...given.map((link) => link.name)]).flatMap((row) => {
    const linked = row.issueId?.toUpperCase() === issue;
    const agent = isAgentConversationName(row.name);
    const pullRequests = [...new Set((agent ? links : given).filter((link) => link.name === row.name).map((link) => link.number))].sort((a, b) => a - b);
    const reasons: IssueWorkReason[] = [];
    // A lane's parent owns the work, unless the lane wrote commits itself.
    if (linked && !row.laneRole) reasons.push(agent && /-review(?:-|$)/.test(row.name) ? 'review' : 'issue');
    if (signers.has(row.tmuxSession) || signers.has(row.name) || signers.has(`conv-${row.name}`)) reasons.push('commits');
    if (given.some((link) => link.name === row.name)) reasons.push('pull-request');
    if (cost.has(row.tmuxSession) && !row.laneRole) reasons.push('cost');
    return reasons.length > 0 ? [{ row, linked, reasons, pullRequests }] : [];
  });
  const issuesOf = listIssuesByConversation(found.filter(({ linked }) => !linked).map(({ row }) => row.name));

  return Promise.all(found.map(async ({ row, linked, reasons, pullRequests }) => ({
    ...row,
    sessionAlive: row.status === 'active' && !row.archivedAt && await sessionExists(row.tmuxSession),
    issueWork: {
      reasons,
      pullRequests,
      alsoWorkedOn: linked ? [] : [...new Set([
        ...(row.issueId ? [row.issueId.toUpperCase()] : []),
        ...(issuesOf.get(row.name) ?? []),
      ])].filter((other) => other !== issue),
    },
  })));
}
