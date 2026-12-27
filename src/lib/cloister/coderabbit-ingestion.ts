/**
 * CodeRabbit review ingestion (PAN-2374).
 *
 * Quota invariant: CodeRabbit reviews PRs only sometimes. An empty finding
 * array means any of: no findings, quota miss, CodeRabbit absent, or fetch
 * error. Callers MUST treat all four identically — this module is advisory
 * and must never gate anything.
 *
 * PAN-4773: `fetchCodeRabbitReviewThreads` reads one review's inline threads,
 * which `coderabbit-feedback.ts` routes to the work agent. It never gates.
 */

import { hostGitEnv } from '../git/folder-git.js';
import { lookupPullRequestNumberForBranch, type ListBranchPullRequests } from '../github-pr-lookup.js';
import { printLines, rowsOf, take, type GhPick } from '../github-quota/gh-pick.js';
import { isNoAnswer } from '../github-quota/no-answer.js';
import { runGh } from '../github-quota/run-gh.js';
import { gitHubRepoForListing } from '../overdeck/github-listing-repos.js';
import type { PullRequestSettlementFacts, SettlementCommit } from './advisory-followup-settlement.js';

const CODERABBIT_BOT_LOGIN = 'coderabbitai[bot]';

export interface CodeRabbitFinding {
  path?: string;
  line?: number;
  body: string;
  url?: string;
}

/** The GitHub repository of a checkout, or null. `gh` is asked only when neither the project nor `origin` names it. */
export async function resolveOwnerRepo(workspace: string): Promise<{ owner: string; repo: string } | null> {
  try {
    const [known, name] = (await gitHubRepoForListing(workspace).catch(() => null))?.split('/') ?? [];
    if (known && name) return { owner: known, repo: name };
    const { stdout } = await runGh(['repo', 'view', '--json', 'owner,name'], {
      caller: 'review',
      cwd: workspace,
      env: await hostGitEnv(workspace),
      timeout: 15000,
    });
    const parsed = JSON.parse(stdout) as { owner?: { login?: string }; name?: string };
    const owner = parsed.owner?.login;
    const repo = parsed.name;
    if (!owner || !repo) return null;
    return { owner, repo };
  } catch {
    return null;
  }
}

async function fetchFindingsFromReviews(
  owner: string,
  repo: string,
  prNumber: number,
): Promise<CodeRabbitFinding[]> {
  const { stdout } = await runGh(
    ['api', `repos/${owner}/${repo}/pulls/${prNumber}/reviews?per_page=100`],
    { caller: 'review', timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
  );
  const arr = JSON.parse(stdout) as Array<{
    user?: { login?: string } | null;
    body?: string | null;
    state?: string;
    html_url?: string;
  }>;
  return arr
    .filter(r => r.user?.login === CODERABBIT_BOT_LOGIN && r.state !== 'DISMISSED')
    .map(r => ({
      body: r.body ?? '',
      url: r.html_url,
    }));
}

async function fetchFindingsFromComments(
  owner: string,
  repo: string,
  prNumber: number,
): Promise<CodeRabbitFinding[]> {
  const { stdout } = await runGh(
    ['api', `repos/${owner}/${repo}/pulls/${prNumber}/comments?per_page=100`],
    { caller: 'review', timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
  );
  const arr = JSON.parse(stdout) as Array<{
    user?: { login?: string } | null;
    body?: string | null;
    html_url?: string;
    path?: string;
    line?: number | null;
  }>;
  return arr
    .filter(c => c.user?.login === CODERABBIT_BOT_LOGIN)
    .map(c => ({
      path: c.path,
      line: typeof c.line === 'number' ? c.line : undefined,
      body: c.body ?? '',
      url: c.html_url,
    }));
}

export async function fetchCodeRabbitFindings(opts: {
  workspace: string;
  branch: string;
  /** The repository of the checkout, when the caller knows it. */
  repository?: () => ReturnType<typeof resolveOwnerRepo>;
  listPullRequests?: ListBranchPullRequests;
}): Promise<CodeRabbitFinding[]> {
  try {
    const ownerRepo = await (opts.repository ? opts.repository() : resolveOwnerRepo(opts.workspace));
    if (!ownerRepo) return [];
    const { owner, repo } = ownerRepo;

    const prNumber = await lookupPullRequestNumberForBranch(owner, repo, opts.branch, ...(opts.listPullRequests ? [opts.listPullRequests] : []));
    if (!prNumber) return [];

    const [reviewFindings, commentFindings] = await Promise.all([
      fetchFindingsFromReviews(owner, repo, prNumber).catch(() => [] as CodeRabbitFinding[]),
      fetchFindingsFromComments(owner, repo, prNumber).catch(() => [] as CodeRabbitFinding[]),
    ]);

    return [...reviewFindings, ...commentFindings];
  } catch (err) {
    console.warn(
      `[coderabbit-ingestion] fetch failed — skipping: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}

/** One top-level inline thread of a CodeRabbit review (PAN-4773). */
export interface CodeRabbitThread {
  /** The thread's first comment id; replies go to `pulls/<n>/comments/<id>/replies`. */
  id: number;
  path?: string;
  line?: number;
  severity?: string;
  title: string;
  url?: string;
}

/**
 * Severity and title from a CodeRabbit inline comment body. The current format
 * (2026-11) opens with a bold header, an icon `<picture>` then the severity and
 * labels joined by ` · `:
 *   `**<picture><img …></picture> Minor** · **Functional Correctness** · **Quick win**`
 * and then the title on its own bold line. HTML comments and `<details>`
 * blocks (analysis scripts, agent prompts) are skipped. A body in no known
 * shape falls back to its first plain line.
 */
export function parseCodeRabbitComment(body: string): { severity?: string; title: string } {
  const visible = body
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<details>[\s\S]*?<\/details>/g, '');
  const plain = (text: string) => text.replace(/<[^>]+>/g, '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  const lines = visible.split('\n').map((line) => line.trim()).filter((line) => plain(line));
  const headerIndex = lines.findIndex((line) => line.startsWith('**') && (line.includes('<picture>') || line.includes(' · ')));
  const severity = headerIndex >= 0 ? plain(lines[headerIndex].split(' · ')[0]) : undefined;
  const rest = lines.filter((_, index) => index !== headerIndex);
  const bold = rest.find((line) => /^\*\*[^*].*\*\*$/.test(line));
  const title = plain(bold ?? rest[0] ?? '') || '(no text)';
  return { ...(severity ? { severity } : {}), title: title.length > 160 ? `${title.slice(0, 157)}...` : title };
}

/** Runs `gh` with argv; resolves stdout. */
/** The whole comments of a pull request, before `pick` takes what is needed. */
export const COMMENTS_MAX_BUFFER = 32 * 1024 * 1024;

export type GhRunner = (args: string[], pick?: GhPick) => Promise<string>;

function jsonLines<T>(stdout: string): T[] {
  return stdout.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as T);
}

interface CodeRabbitCommentRow {
  id?: number;
  in_reply_to_id?: number | null;
  body?: string | null;
  path?: string;
  line?: number | null;
  original_line?: number | null;
  html_url?: string;
}

/** A PR comment row (as read by `fetchCodeRabbitReviewThreads`/`fetchCodeRabbitHeadThreads`) to a thread. */
function toThread(row: CodeRabbitCommentRow): CodeRabbitThread {
  const line = row.line ?? row.original_line;
  return {
    id: row.id as number,
    ...(row.path ? { path: row.path } : {}),
    ...(typeof line === 'number' ? { line } : {}),
    ...parseCodeRabbitComment(row.body ?? ''),
    ...(row.html_url ? { url: row.html_url } : {}),
  };
}

/**
 * The top-level inline threads of one CodeRabbit review: replies are left
 * out. An empty array means the review has no inline findings (a summary
 * review, or "no actionable comments"). A read failure rejects.
 *
 * The PR's comment list is read and filtered to the review, because the
 * per-review endpoint (`reviews/<id>/comments`) returns neither `line` nor
 * `in_reply_to_id`.
 */
export async function fetchCodeRabbitReviewThreads(
  repo: string,
  prNumber: number,
  reviewId: number,
  gh: GhRunner,
): Promise<CodeRabbitThread[]> {
  const stdout = await gh([
    'api', '--paginate', '--slurp', `repos/${repo}/pulls/${prNumber}/comments?per_page=100`,
  ], (pages) => printLines(rowsOf<{ pull_request_review_id?: number }>(pages).filter((row) => row.pull_request_review_id === reviewId)
    .map((row) => take(row, 'id', 'in_reply_to_id', 'body', 'path', 'line', 'original_line', 'html_url'))));
  const rows = jsonLines<CodeRabbitCommentRow>(stdout);
  return rows
    .filter((row) => typeof row.id === 'number' && row.in_reply_to_id == null)
    .map(toThread);
}

/** `not-reviewed`: CodeRabbit answered without reviewing (rate limited, skipped, failed). */
export type CodeRabbitHeadStatus = 'absent' | 'pending' | 'completed' | 'not-reviewed';

/**
 * PAN-6464: CodeRabbit's state on one head, read from its commit status
 * (context `CodeRabbit`). The combined-status endpoint returns only the
 * newest status per context, so no history-walking is needed.
 */
export async function fetchCodeRabbitHeadStatus(repo: string, headSha: string, gh: GhRunner): Promise<CodeRabbitHeadStatus> {
  const stdout = await gh([
    'api', `repos/${repo}/commits/${headSha}/status?per_page=100`,
  ], (json) => printLines((json as { statuses: Array<{ context?: string }> }).statuses.filter((status) => status.context === 'CodeRabbit').slice(0, 1)
    .map((status) => take(status, 'state', 'description'))));
  if (!stdout.trim()) return 'absent';
  const row = JSON.parse(stdout) as { state?: string; description?: string | null };
  if (row.state === 'pending') return 'pending';
  return row.state === 'success' && /^review completed/i.test(row.description ?? '') ? 'completed' : 'not-reviewed';
}

/**
 * PAN-6464: the top-level inline threads CodeRabbit posted on exactly this
 * head. Filtered by `original_commit_id`, not `commit_id`: GitHub moves
 * `commit_id` forward on later pushes (seen on #6463), but `original_commit_id`
 * stays the head the comment was posted against.
 */
export async function fetchCodeRabbitHeadThreads(
  repo: string,
  prNumber: number,
  headSha: string,
  gh: GhRunner,
): Promise<CodeRabbitThread[]> {
  const stdout = await gh([
    'api', '--paginate', '--slurp', `repos/${repo}/pulls/${prNumber}/comments?per_page=100`,
  ], (pages) => printLines(rowsOf<{ user: { login?: string } | null; in_reply_to_id?: number | null; original_commit_id?: string }>(pages)
    .filter((row) => row.user?.login === CODERABBIT_BOT_LOGIN && row.in_reply_to_id == null && row.original_commit_id === headSha)
    .map((row) => take(row, 'id', 'body', 'path', 'line', 'original_line', 'html_url'))));
  return jsonLines<CodeRabbitCommentRow>(stdout).map(toThread);
}

/** A read that GitHub answered with an error is no evidence; one it did not answer says nothing yet, so it goes on to the caller (PAN-7422). */
function noEvidence(error: unknown): null {
  if (isNoAnswer(error)) throw error;
  return null;
}

async function fetchLaterCommits(repo: string, prNumber: number, since: string, gh: GhRunner): Promise<SettlementCommit[]> {
  const cutoff = Date.parse(since);
  const rows = jsonLines<{ sha?: string; date?: string; parents?: number }>(await gh([
    'api', '--paginate', '--slurp', `repos/${repo}/pulls/${prNumber}/commits?per_page=100`,
  ],
    // Author date, not committer date: a rebase rewrites every commit's committer date to the rebase
    // time, which would make every replayed commit look written after the delivery.
    (pages) => printLines(rowsOf<{ sha: string; commit: { author: { date: string } | null }; parents: unknown[] }>(pages)
      .map(({ sha, commit, parents }) => ({ date: commit.author?.date ?? null, parents: parents.length, sha })))));
  const kept = rows.filter((row): row is { sha: string; date: string; parents: number } =>
    typeof row.sha === 'string' && typeof row.date === 'string' && row.parents === 1 && Date.parse(row.date) > cutoff);
  return Promise.all(kept.map(async (row) => {
    let files: string[] | null;
    try {
      const parsed = JSON.parse(await gh(
        ['api', `repos/${repo}/commits/${row.sha}`],
        (json) => printLines([(json as { files: Array<{ filename: string }> }).files.map((file) => file.filename)]),
      )) as unknown;
      files = Array.isArray(parsed) ? parsed.filter((file): file is string => typeof file === 'string') : null;
    } catch (error) {
      files = noEvidence(error);
    }
    return { sha: row.sha, authoredAt: row.date, files };
  }));
}

async function fetchRepliedThreadIds(repo: string, prNumber: number, gh: GhRunner): Promise<number[]> {
  const rows = jsonLines<{ in_reply_to_id?: number; login?: string }>(await gh([
    'api', '--paginate', '--slurp', `repos/${repo}/pulls/${prNumber}/comments?per_page=100`,
  ], (pages) => printLines(rowsOf<{ in_reply_to_id?: number | null; user: { login: string } | null }>(pages).filter((row) => row.in_reply_to_id != null)
    .map((row) => ({ in_reply_to_id: row.in_reply_to_id, login: row.user?.login ?? null })))));
  const ids = new Set<number>();
  for (const row of rows) {
    if (typeof row.in_reply_to_id === 'number' && row.login !== CODERABBIT_BOT_LOGIN) ids.add(row.in_reply_to_id);
  }
  return [...ids];
}

/**
 * PAN-5218: the facts that settle CodeRabbit threads: the PR's single-parent
 * commits authored later than `since` with their changed files, and the threads someone
 * other than CodeRabbit replied on. Each failing read yields null (or
 * `files: null` for one commit). Rejects only when GitHub gave no answer
 * (`isNoAnswer`): then nothing is known, and the caller asks again later.
 */
export async function fetchPullRequestSettlementFacts(
  repo: string,
  prNumber: number,
  since: string,
  gh: GhRunner,
): Promise<PullRequestSettlementFacts> {
  const [commits, repliedThreadIds] = await Promise.all([
    fetchLaterCommits(repo, prNumber, since, gh).catch(noEvidence),
    fetchRepliedThreadIds(repo, prNumber, gh).catch(noEvidence),
  ]);
  return { commits, repliedThreadIds };
}
