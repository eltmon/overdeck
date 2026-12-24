/**
 * PAN-7222: pull requests that are not on an issue's own pipeline branch.
 *
 * The pipeline reads the issue from `feature/<issue>`. A second pull request of
 * an open issue sits on another branch, so nothing reviewed it and nobody was
 * told. Two rules close that gap:
 *
 *   - `feature/<issue>-<anything>` is a follow-up of the issue. Overdeck reviews
 *     it in the worktree that holds the branch, through the review-worktree
 *     record of PAN-7003 (`external-review-worktree.ts`). That record holds one
 *     worktree per issue, so two open pull requests of one issue are reviewed
 *     one after the other, the oldest first.
 *   - A pull request from a worktree of this machine that Overdeck does not
 *     review is said so at once: to the conversation in that worktree, on the
 *     pull request, and in the activity feed, with the commands that fix it.
 *
 * A pull request from anywhere else is a person's, and is left alone.
 * {@link judgeOutsidePr} only reads, so `pan pr wait` asks it too.
 */
import { execFile } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { resolveProjectForRepo } from '../ci/project-ci-observation.js';
import { hostGitEnv } from '../git/folder-git.js';
import { runGh } from '../github-quota/run-gh.js';
import { findBranchWorktree } from '../overdeck/pr-outside-pipeline.js';
import { ownRepositoryRows } from '../pr-head-repository.js';
import { getProjectSync } from '../projects.js';
import { checkExternalReviewWorktree, forgetExternalReviewWorktree, recordExternalReviewWorktree } from '../workspace-manager/external-review-worktree.js';
import { externalReviewCheckout } from '../workspace-manager/issue-members.js';
import type { RequestReviewStarter } from './request-review-pipeline.js';

const execFileAsync = promisify(execFile);

export interface OutsidePr {
  /** `owner/repo`. */
  repo: string;
  number: number;
  branch: string;
  headSha?: string;
}

interface OpenPr { number: number; branch: string; draft: boolean; headSha?: string }

export type OutsidePrJudgement =
  /** On a pipeline branch, or from no worktree of this machine: another path, or a person's. */
  | { kind: 'not-ours' }
  | { kind: 'review'; issueId: string; worktreePath: string }
  /** Reviewed after `other`, another open pull request of the issue. */
  | { kind: 'waits'; issueId: string; worktreePath: string; other: number; reason: string; fix: string }
  | { kind: 'refused'; issueId: string | null; worktreePath: string | null; reason: string; fix: string };

const PIPELINE_BRANCH = /^(?:feature|strike|bypass)\/[a-z][a-z0-9]*-\d+$/i;
const FOLLOW_UP_BRANCH = /^feature\/([a-z][a-z0-9]*-\d+)-(.+)$/i;
/** Branches Overdeck makes itself: swarm slots, their retries and archives, and worker trees. */
const OWN_SUFFIX = /^(?:slot|worker)-\d+(?:-|$)/i;

/** The issue a follow-up branch belongs to, upper-case, or null. */
export function followUpIssue(branch: string): string | null {
  const match = FOLLOW_UP_BRANCH.exec(branch);
  return match?.[1] && !OWN_SUFFIX.test(match[2] ?? '') ? match[1].toUpperCase() : null;
}

export interface FollowUpDeps {
  projectPath?: (repo: string) => string | null;
  listWorktrees?: (projectPath: string) => Promise<string>;
  openPrs?: (repo: string) => Promise<OpenPr[]>;
  /** False when the tracker says the issue is closed; null when it gave no answer. */
  issueOpen?: (issueId: string) => Promise<boolean | null>;
  recordedBranch?: (issueId: string) => string | null;
  check?: typeof checkExternalReviewWorktree;
}

export interface HandleOutsidePrDeps extends FollowUpDeps {
  record?: typeof recordExternalReviewWorktree;
  startReview: RequestReviewStarter;
  /** Messages the live conversation in the worktree; its name, or null when there is none. */
  tellConversation?: (worktreePath: string, text: string) => Promise<string | null>;
  comment?: (pr: OutsidePr, body: string) => Promise<void>;
  announce?: (pr: OutsidePr, issueId: string | null, text: string, needsYou: boolean) => Promise<void>;
}

function defaultProjectPath(repo: string): string | null {
  const project = resolveProjectForRepo(repo);
  return project ? getProjectSync(project.projectKey)?.path ?? null : null;
}

async function defaultListWorktrees(projectPath: string): Promise<string> {
  return (await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: projectPath, env: await hostGitEnv(projectPath), encoding: 'utf-8', timeout: 15_000 })).stdout;
}

async function defaultOpenPrs(repo: string): Promise<OpenPr[]> {
  const { stdout } = await runGh(
    ['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '100', '--json', 'number,headRefName,headRefOid,isDraft,isCrossRepository'],
    { caller: 'pr-adoption', timeout: 20_000 },
  );
  const rows = ownRepositoryRows(JSON.parse(stdout) as Array<{ number: number; headRefName: string; headRefOid?: string; isDraft?: boolean; isCrossRepository?: boolean }>);
  return rows.map((row) => ({ number: row.number, branch: row.headRefName, draft: row.isDraft === true, ...(row.headRefOid ? { headSha: row.headRefOid } : {}) }));
}

async function defaultIssueOpen(issueId: string): Promise<boolean | null> {
  const { readIssueFromTracker } = await import('../overdeck/derived-issue-state.js');
  return (await readIssueFromTracker(issueId).catch(() => null))?.open ?? null;
}

const reviewThere = (issueId: string, path: string): string => `pan review request ${issueId} --workspace ${path}`;

/** Whether and how Overdeck reviews this pull request. Reads only. */
export async function judgeOutsidePr(pr: OutsidePr, deps: FollowUpDeps = {}): Promise<OutsidePrJudgement> {
  if (PIPELINE_BRANCH.test(pr.branch)) return { kind: 'not-ours' };
  const projectPath = (deps.projectPath ?? defaultProjectPath)(pr.repo);
  if (!projectPath) return { kind: 'not-ours' };
  const issueId = followUpIssue(pr.branch);
  const worktreePath = findBranchWorktree(await (deps.listWorktrees ?? defaultListWorktrees)(projectPath), pr.branch, '/');

  if (!issueId) {
    if (!worktreePath || OWN_SUFFIX.test(FOLLOW_UP_BRANCH.exec(pr.branch)?.[2] ?? '')) return { kind: 'not-ours' };
    return {
      kind: 'refused', issueId: null, worktreePath,
      reason: `its branch ${pr.branch} names no issue. Overdeck reviews feature/<issue>, and feature/<issue>-<anything> for a follow-up`,
      fix: `Name the open issue it belongs to: \`${reviewThere('<ISSUE>', worktreePath)}\`.`,
    };
  }
  if (!worktreePath) {
    const folder = join(dirname(projectPath), basename(pr.branch));
    return {
      kind: 'refused', issueId, worktreePath: null,
      reason: `no worktree on this machine is on ${pr.branch}, and a follow-up is reviewed in its worktree`,
      // git-config-write-ok: advice for a person; Overdeck does not run it, and `-B` could drop unpushed commits.
      fix: `Run \`git -C ${projectPath} worktree add ${folder} ${pr.branch}\`, then \`${reviewThere(issueId, folder)}\`.`,
    };
  }
  if (await (deps.issueOpen ?? defaultIssueOpen)(issueId) === false) {
    return {
      kind: 'refused', issueId, worktreePath,
      reason: `${issueId} is closed`,
      fix: `Reopen ${issueId} and run \`${reviewThere(issueId, worktreePath)}\`, or name the open issue it belongs to: \`${reviewThere('<ISSUE>', worktreePath)}\`.`,
    };
  }

  const recorded = (deps.recordedBranch ?? ((id) => externalReviewCheckout(id)?.branch ?? null))(issueId);
  if (recorded !== pr.branch) {
    const own = `feature/${issueId.toLowerCase()}`;
    const earlier = (await (deps.openPrs ?? defaultOpenPrs)(pr.repo)).filter((other) => other.number !== pr.number && !other.draft
      && (other.branch.toLowerCase() === own || other.branch === recorded || (followUpIssue(other.branch) === issueId && other.number < pr.number)));
    const other = earlier.sort((a, b) => a.number - b.number)[0];
    if (other) {
      return {
        kind: 'waits', issueId, worktreePath, other: other.number,
        reason: `#${other.number}, another open pull request of ${issueId}, is reviewed first`,
        fix: `Nothing to do: the review of #${pr.number} starts by itself when #${other.number} is merged or closed. Keep ${worktreePath} on ${pr.branch} until then.`,
      };
    }
  }
  const check = await (deps.check ?? checkExternalReviewWorktree)(issueId, { path: worktreePath, branch: pr.branch });
  if (!check.ok) return { kind: 'refused', issueId, worktreePath, reason: check.error, fix: `${check.hint} Then run \`${reviewThere(issueId, worktreePath)}\`.` };
  return { kind: 'review', issueId, worktreePath };
}

/** Said once per pull request, head and reason in this process. */
const told = new Set<string>();

/** Test seam. */
export function _resetFollowUpPrsForTests(): void {
  told.clear();
}

async function defaultTellConversation(worktreePath: string, text: string): Promise<string | null> {
  const [{ listConversationsInFolder }, { isAlive }, { messageAgent }] = await Promise.all([
    import('../overdeck/conversations.js'), import('../agents/liveness.js'), import('../agents/messaging.js'),
  ]);
  for (const conversation of listConversationsInFolder(worktreePath)) {
    const session = conversation.tmuxSession || `conv-${conversation.name}`;
    if (!(await isAlive(session, { readHarness: () => conversation.harness ?? 'claude-code' })).alive) continue;
    if ((await messageAgent(session, text, 'pr-adoption')).delivered) return conversation.name;
  }
  return null;
}

async function defaultComment(pr: OutsidePr, body: string): Promise<void> {
  await runGh(['pr', 'comment', String(pr.number), '--repo', pr.repo, '--body', body], { caller: 'pr-adoption', timeout: 20_000 });
}

async function defaultAnnounce(pr: OutsidePr, issueId: string | null, text: string, needsYou: boolean): Promise<void> {
  const { emitActivityEntryOncePortable } = await import('../activity-logger.js');
  await emitActivityEntryOncePortable({
    id: `outside-pr:${pr.repo}#${pr.number}:${pr.headSha ?? ''}`,
    source: 'cloister', level: 'warn', audience: 'feed', message: text,
    ...(needsYou ? { needsYou: true } : {}), ...(issueId ? { issueId } : {}),
  });
}

/** Each step on its own: a failed comment must not keep the message from the conversation. */
async function tell(pr: OutsidePr, at: { issueId: string | null; worktreePath: string | null; reason: string; fix: string; waits?: boolean }, deps: HandleOutsidePrDeps): Promise<void> {
  const key = `${pr.repo}#${pr.number}:${pr.headSha ?? ''}:${at.reason}`;
  if (told.has(key)) return;
  told.add(key);
  const lead = at.waits ? `Overdeck reviews pull request #${pr.number} later` : `Overdeck does not review pull request #${pr.number}`;
  const text = `${lead}: ${at.reason}. ${at.fix}`;
  const attempt = async <T>(what: string, run: () => Promise<T>): Promise<T | null> => {
    try {
      return await run();
    } catch (err) {
      console.warn(`[follow-up-pr] ${pr.repo}#${pr.number}: could not ${what}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };
  console.log(`[follow-up-pr] ${pr.repo}#${pr.number} (${pr.branch}): ${at.reason}`);
  const { worktreePath } = at;
  const conversation = worktreePath ? await attempt('tell its conversation', () => (deps.tellConversation ?? defaultTellConversation)(worktreePath, text)) : null;
  await Promise.all([
    attempt('comment', () => (deps.comment ?? defaultComment)(pr, `<!-- overdeck-outside-pr -->\n**${lead}:** ${at.reason}.\n\n${at.fix}`)),
    attempt('announce', () => (deps.announce ?? defaultAnnounce)(pr, at.issueId, text, conversation === null && at.waits !== true)),
  ]);
}

/** Review the pull request, or say why not. Never throws. */
export async function handleOutsidePr(pr: OutsidePr, deps: HandleOutsidePrDeps): Promise<OutsidePrJudgement['kind'] | 'failed'> {
  try {
    const judged = await judgeOutsidePr(pr, deps);
    if (judged.kind === 'not-ours') return judged.kind;
    if (judged.kind !== 'review') {
      await tell(pr, { ...judged, waits: judged.kind === 'waits' }, deps);
      return judged.kind;
    }
    const { issueId, worktreePath } = judged;
    const recorded = await (deps.record ?? recordExternalReviewWorktree)(issueId, { path: worktreePath, branch: pr.branch });
    if (!recorded.ok) {
      await tell(pr, { issueId, worktreePath, reason: recorded.error, fix: `${recorded.hint} Then run \`${reviewThere(issueId, worktreePath)}\`.` }, deps);
      return 'refused';
    }
    const started = await deps.startReview(issueId, { note: `Follow-up PR #${pr.number} (${pr.branch}) — starting verification`, source: 'webhook' });
    if (started.started || started.reason === 'already-running') {
      // Agents switch away from a branch before they ask for a review, so Overdeck can take it. Not here.
      await (deps.tellConversation ?? defaultTellConversation)(worktreePath, `Overdeck reviews pull request #${pr.number} in ${worktreePath}. Keep that worktree on ${pr.branch} until it is merged. After each push, run \`pan review request ${issueId}\`. Overdeck does not merge it; it is merged on the forge.`)
        .catch((err: unknown) => console.warn(`[follow-up-pr] ${pr.repo}#${pr.number}: could not tell its conversation: ${err instanceof Error ? err.message : String(err)}`));
      return 'review';
    }
    await tell(pr, { issueId, worktreePath, reason: `the review of ${issueId} did not start (${started.reason})`, fix: `Resolve that, then run \`pan review request ${issueId}\`.` }, deps);
    return 'refused';
  } catch (err) {
    console.warn(`[follow-up-pr] ${pr.repo}#${pr.number}: ${err instanceof Error ? err.message : String(err)}`);
    return 'failed';
  }
}

/**
 * A pull request of the issue was merged or closed: its review worktree is free
 * again, and the oldest waiting follow-up is next. Never throws.
 */
export async function startNextFollowUp(repo: string, issueId: string, endedBranch: string, deps: HandleOutsidePrDeps & { forget?: typeof forgetExternalReviewWorktree }): Promise<void> {
  try {
    await (deps.forget ?? forgetExternalReviewWorktree)(issueId, endedBranch);
    const next = (await (deps.openPrs ?? defaultOpenPrs)(repo))
      .filter((pr) => !pr.draft && pr.branch !== endedBranch && followUpIssue(pr.branch) === issueId.toUpperCase())
      .sort((a, b) => a.number - b.number)[0];
    if (next) await handleOutsidePr({ repo, number: next.number, branch: next.branch, ...(next.headSha ? { headSha: next.headSha } : {}) }, deps);
  } catch (err) {
    console.warn(`[follow-up-pr] ${issueId}: could not start the next follow-up: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Why no review of this pull request can come, for `pan pr wait --until review`; null when one can, or when unknown. */
export async function noReviewComing(repo: string, number: number, deps: FollowUpDeps = {}): Promise<string | null> {
  try {
    const pr = (await (deps.openPrs ?? defaultOpenPrs)(repo)).find((row) => row.number === number);
    if (!pr) return null;
    const judged = await judgeOutsidePr({ repo, number, branch: pr.branch }, deps);
    return judged.kind === 'refused' ? `${judged.reason}. ${judged.fix}` : null;
  } catch {
    return null;
  }
}
