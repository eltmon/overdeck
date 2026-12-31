/**
 * PAN-4547: the production dependencies of the automatic close-out patrol
 * (`auto-close-out-patrol.ts`). Kept apart so the patrol's tests inject every
 * read and write, and so the lifecycle workflow is imported only when a
 * close-out actually runs.
 *
 * The tracker reads that only decide what to look at (the label listing and
 * the merged-PR read) spend the `close-out` GitHub quota caller, which a quota
 * pause skips. The close-out itself runs with the caller `pan close` uses, so
 * a pause that starts mid-ceremony cannot stop it after teardown.
 */
import { Effect } from 'effect';

import { emitActivityEntryDurable } from '../activity-logger.js';
import { getIssuePause } from '../agents/agent-state.js';
import { withGitHubCaller } from '../github-quota/caller-context.js';
import { isRepositoryDeferred } from '../github-state/deferred.js';
import { gitHubLocalState, type GitHubLocalState, type LocalPullRequest } from '../github-state/local-state.js';
import { openOrOwn } from '../github-state/own-part.js';
import { branchNamesIssue } from '../issue-pr-reference.js';
import { KeptAnswers } from '../kept-answers.js';
import type { CloseOutFacts } from '../lifecycle/close-out-facts.js';
import type { LifecycleContext } from '../lifecycle/types.js';
import { localLanding } from '../overdeck/derived-local-review.js';
import { staysLocalRepository } from '../projects/stays-local.js';
import { getIssueWorkspacePath } from '../overdeck/issue-projects.js';
import { fetchIssuePullRequest, fetchPullRequestByNumber, type IssuePullRequestData } from '../overdeck/pull-requests.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import { isIssueOurs, isPrefixOurs } from '../projects/responsible.js';
import { isIssueResting } from '../projects/resting-issue.js';
import { withNetworkLane } from '../network/network-call.js';
import { readGitHubIssueBatch, runPartialGraphql } from '../tracker/github-issue-batch.js';
import { parseGitHubRepos, resolveGitHubIssue, resolveGitHubPullRequestRepo } from '../tracker-utils.js';
import type { AutoCloseOutDeps, AutoCloseOutMerge, AutoCloseOutWait, CloseOutChangeMark, KeptCloseOut } from './auto-close-out-patrol.js';
import type { AutoCloseOutCandidate } from './closed-by-reference.js';
import { adoptedHomePullRequest, hasRegisteredMembers, memberSourceBranch, resolveIssueMembers, reviewBranchFor, type ResolvedIssueMember } from '../workspace-manager/issue-members.js';
import { listLocallyMergedCandidates, localCloseOutContext, localDeployRow, mayEndHere, readLocalMergeTime, readOpenLocalLabels } from './auto-close-out-local.js';
import { sendCloseOutMembershipRefresh } from './close-out-refresh.js';
import { noteCloseOutOutlook } from './close-out-outlook.js';
import { readCloseOutSettings } from './close-out-settings.js';
import { emitOnceOutcome } from './deferred-verification-patrol.js';
import { verifyEveryMemberPr } from './merge-completeness.js';
import { locateIssuePr } from './pr-facts-preview.js';
import { knowsWaitingIssues, listVerifyingOnMainIssues } from './verifying-on-main-listing.js';

const AUTO_CLOSE_OUT_ACTOR = 'deacon-lite:auto-close-out';

const kept = new KeptAnswers<KeptCloseOut>('close-out');

/**
 * PAN-7419: the issue's own `updatedAt`, and the pull requests that name it. Not the newest change of the
 * repository: that one moves with every label and every merge, so nothing would ever count as unchanged.
 * Of an issue that spans projects, the pull requests of every member count (PAN-7441). Undefined when one of them is
 * not on GitHub, or the record of the members cannot be read. `deferred` when the turn of one of the repositories has
 * not come (PAN-7683).
 */
export function closeOutChangeMark({ issueId, updatedAt }: AutoCloseOutCandidate): CloseOutChangeMark | 'deferred' | null | undefined {
  if (mayEndHere(issueId)) return undefined; // PAN-8021: its state is in the records and git, which are read each time.
  const local = gitHubLocalState();
  const repo = local && resolveGitHubPullRequestRepo(issueId);
  if (!local || !repo || !updatedAt) return undefined;
  let members: ResolvedIssueMember[];
  let adopted: number | null;
  let branches: string[];
  try {
    members = hasRegisteredMembers(issueId) ? resolveIssueMembers(issueId) ?? [] : [];
    adopted = adoptedHomePullRequest(issueId);
    branches = [reviewBranchFor(issueId), ...members.filter(({ isHome }) => isHome).map(({ entry }) => memberSourceBranch(issueId, entry))];
  } catch {
    return undefined;
  }
  const others = members.filter(({ isHome }) => !isHome);
  if (others.some(({ config }) => !config.github_repo)) return undefined;

  // Every repository is looked up, so that all that are not known yet are asked for at once.
  const home = knownPullRequests(local, `${repo.owner}/${repo.repo}`);
  const elsewhere = others.map(({ config, entry }) => knownPullRequests(local, config.github_repo!)
    ?.filter(({ key, headBranch }) => key.number === entry.adopted?.number || headBranch === memberSourceBranch(issueId, entry))
    .map((pr) => `${config.github_repo}${textOf(pr)}`) ?? null);
  if (!home || elsewhere.some((known) => known === null)) {
    return [`${repo.owner}/${repo.repo}`, ...others.map(({ config }) => config.github_repo!)].some(isRepositoryDeferred) ? 'deferred' : null;
  }
  const naming = home.filter(({ key, headBranch, title }) => key.number === adopted
    || branches.includes(headBranch ?? '') || branchNamesIssue(headBranch ?? '', issueId) || branchNamesIssue(title ?? '', issueId));
  return { updatedAt, pullRequests: [...naming.map(textOf), ...elsewhere.flatMap((known) => known ?? [])] };
}

const textOf = (pr: LocalPullRequest): string => `#${pr.key.number} ${pr.state} ${pr.updatedAt ?? ''}`;

/** Null while GitHub did not say, and then it is asked. */
function knownPullRequests(local: GitHubLocalState, repository: string): LocalPullRequest[] | null {
  const open = openOrOwn(local, repository);
  const finished = local.finishedPullRequests(repository);
  if (open && finished) return [...open.value, ...finished.value];
  void local.refresh({ repository });
  return null;
}

/**
 * PAN-7465: what one question brought about the issue that is being looked at. The search for its merge (PAN-7522), the
 * holds, the second look at its merge and its labels, and the close-out itself can follow each other within seconds, so
 * they share it.
 */
let shared: { issueId: string; facts: CloseOutFacts } | null = null;

async function sharedFacts(issueId: string): Promise<CloseOutFacts | null> {
  if (shared?.issueId !== issueId) return null;
  const { FACTS_FRESH_MS } = await import('../lifecycle/close-out-gate.js');
  return Date.now() - shared.facts.readAt < FACTS_FRESH_MS ? shared.facts : null;
}

/** The shared answer, or a new one that is shared from now on. Null for an issue that the one question does not cover. */
async function askShared(ctx: LifecycleContext): Promise<CloseOutFacts | null> {
  const { oneQuestionAnswers, readFactsOf } = await import('../lifecycle/close-out-gate.js');
  if (!oneQuestionAnswers(ctx)) return null;
  const known = await sharedFacts(ctx.issueId);
  if (known) return known;
  const { askGitHubAs } = await import('../lifecycle/close-out-facts.js');
  shared = { issueId: ctx.issueId, facts: await readFactsOf(ctx, askGitHubAs('close-out')) };
  return shared.facts;
}

/** PAN-7850: another dashboard lists the repositories that it is responsible for. */
// PAN-8021: no pull request of a repository that stays local is looked for.
const ourRepos = () => parseGitHubRepos().filter(({ owner, repo, prefix }) => isPrefixOurs(prefix) && !staysLocalRepository(`${owner}/${repo}`));

/** The labels GitHub shows on the open issue now; null when it is closed or GitHub does not say. */
async function readOpenLabels(issueId: string): Promise<string[] | null> {
  if (await localLanding(issueId)) return readOpenLocalLabels(issueId);
  const facts = await sharedFacts(issueId);
  if (facts) return 'value' in facts.issue && !facts.issue.value.closed ? facts.issue.value.labels.map(({ name }) => name) : null;
  const github = resolveGitHubIssue(issueId);
  if (!github.isGitHub) return null;
  const [answer] = await withNetworkLane('foreground', () => readGitHubIssueBatch([github], (query) => runPartialGraphql(query, 'close-out')));
  return answer?.kind === 'found' && answer.issue.state !== 'closed' ? answer.issue.labels : null;
}

/** PAN-7611: the labels GitHub shows on an issue that a merge closed; null when it is not so, or GitHub does not say. */
async function readClosedLabels(issueId: string): Promise<string[] | null> {
  const ctx = resolveContext(issueId);
  const facts = ctx && await askShared(ctx);
  // Without all pushed branches the close-out would not judge by these facts, and so not as strictly as an open issue.
  if (!facts || 'error' in facts.issue || 'error' in facts.pushed) return null;
  return facts.issue.value.closedBy === null ? null : facts.issue.value.labels.map(({ name }) => name);
}

/** A closed issue is judged by the one question only (PAN-7611), so one that spans projects is left out. */
async function withoutUncovered(candidates: AutoCloseOutCandidate[]): Promise<AutoCloseOutCandidate[]> {
  if (!candidates.some(({ closed }) => closed)) return candidates;
  const { oneQuestionAnswers } = await import('../lifecycle/close-out-gate.js');
  return candidates.filter(({ issueId, closed }) => {
    const ctx = closed ? resolveContext(issueId) : null;
    return !closed || (ctx !== null && oneQuestionAnswers(ctx));
  });
}

function resolveContext(issueId: string): LifecycleContext | null {
  if (mayEndHere(issueId)) return localCloseOutContext(issueId);
  const project = resolveProjectFromIssueSync(issueId);
  const github = resolveGitHubIssue(issueId);
  if (!project || !github.isGitHub) return null;
  return {
    issueId,
    projectPath: project.projectPath,
    projectName: project.projectName,
    github: { owner: github.owner, repo: github.repo, number: github.number },
  };
}

/**
 * PAN-7259: a pull request from another branch that closes the issue and merged after its own one, or at
 * any time when it has none (null). The delay and the deploy check then count from that merge, because it
 * is the one that finished the issue.
 */
async function laterClosingPullRequest(issueId: string, mergedAt: string | null, facts: CloseOutFacts | null): Promise<IssuePullRequestData | AutoCloseOutWait | null> {
  const github = resolveGitHubIssue(issueId);
  if (!github.isGitHub) return null;
  const { codeRepositoryFor } = await import('../lifecycle/code-repository.js');
  const code = codeRepositoryFor({ issueId, github });
  if (!code) return null;
  const slug = `${code.owner}/${code.repo}`;
  const { listClosingPullRequests } = await import('../lifecycle/dod-closing-pr.js');
  const later = (facts && 'value' in facts.closing ? facts.closing.value : await listClosingPullRequests(github))
    .filter((ref) => ref.state === 'MERGED' && ref.repository.nameWithOwner.toLowerCase() === slug.toLowerCase())
    .filter((ref) => mergedAt === null || Date.parse(ref.mergedAt ?? '') > Date.parse(mergedAt))
    .sort((a, b) => Date.parse(b.mergedAt!) - Date.parse(a.mergedAt!))[0];
  if (!later) return null;
  const { pr, error } = await fetchPullRequestByNumber(issueId, slug, later.number);
  return pr?.mergedAt ? pr : { waitingOn: `PR #${later.number}, which closes the issue, could not be read${error ? `: ${error}` : ''}`, unread: true };
}

/**
 * The merge the delay counts from. An issue that spans projects is merged when
 * every member's PR is (PAN-7123): the time is the last member's merge, the
 * commit is the home PR's. A member without a merge time gives no anchor.
 */
async function readMerge(issueId: string): Promise<AutoCloseOutMerge | AutoCloseOutWait> {
  const local = await readLocalMergeTime(issueId);
  if (local) return local;
  let lastMergedAt: string | undefined;
  if (hasRegisteredMembers(issueId)) {
    const proof = await verifyEveryMemberPr(issueId);
    if (!proof.merged) return { waitingOn: proof.reason, ...(proof.unreadable ? { unread: true } : {}) };
    const times = proof.repos.map((repo) => Date.parse(repo.mergedAt ?? ''));
    const unknown = proof.repos.filter((_, index) => !Number.isFinite(times[index])).map((repo) => repo.repoKey);
    if (unknown.length > 0) return { waitingOn: `the forge gave no merge time for ${unknown.join(', ')}` };
    lastMergedAt = new Date(Math.max(...times)).toISOString();
  }
  const known = lastMergedAt ? undefined : locateIssuePr(issueId);
  // PAN-7396: an open pull request ends the look here; that one merged is read from GitHub.
  if (known?.kind === 'found' && known.pr.state === 'open') return { waitingOn: `PR #${known.pr.key.number} is not merged` };
  const ctx = lastMergedAt ? null : resolveContext(issueId);
  const facts = ctx && await askShared(ctx);
  const { pr, error } = facts ? await (await import('../lifecycle/close-out-gate.js')).pullRequestOf(facts, issueId) : await fetchIssuePullRequest(issueId);
  if (error) return { waitingOn: `the pull request could not be read: ${error}`, unread: true };
  if (pr && !pr.mergedAt) return { waitingOn: `PR #${pr.number} is not merged` };
  const finishing = lastMergedAt ? null : await laterClosingPullRequest(issueId, pr?.mergedAt ?? null, facts);
  if (finishing && 'waitingOn' in finishing) return finishing;
  const last = finishing ?? pr;
  if (!last) return { waitingOn: 'no merged pull request found' };
  const commit = typeof last.mergeCommit === 'string' ? last.mergeCommit : last.mergeCommit?.oid;
  return { mergedAt: lastMergedAt ?? last.mergedAt!, ...(commit ? { mergeCommit: commit } : {}), ...(pr ? {} : { closedBy: last.number }) };
}

export function productionAutoCloseOutDeps(
  opts: { listWorkspaces?: () => ReadonlyArray<{ issueId?: string | null; path?: string | null }> } = {},
): AutoCloseOutDeps {
  // A new patrol starts without an answer of the one before.
  shared = null;
  return {
    async readSettings() {
      const view = await readCloseOutSettings();
      // The raw value: the patrol rejects anything that is not a number of
      // minutes, so `Number(false)` or `Number("")` cannot become a 0 wait.
      return { auto: view.auto.value === true, delayMinutes: view.auto_delay_minutes.value as unknown };
    },
    listCandidates: () => withGitHubCaller('close-out', async () => {
      const labelled = await withoutUncovered(await listVerifyingOnMainIssues(Date.now(), { repos: ourRepos }));
      const { listClosedByReferenceIssues } = await import('./closed-by-reference.js');
      // The kept lists still name the issues of a project that rests (PAN-7684).
      // PAN-8021: an issue that ends on this computer comes from its record, whatever a tracker lists.
      const listed = [...labelled, ...await listClosedByReferenceIssues(Date.now(), { repos: ourRepos })].filter(({ issueId }) => !mayEndHere(issueId));
      return [...listed, ...listLocallyMergedCandidates()].filter(({ issueId }) => !isIssueResting(issueId) && isIssueOurs(issueId));
    }),
    changeMark: closeOutChangeMark,
    kept,
    noteOutlook: noteCloseOutOutlook,
    issuePause: (issueId) => getIssuePause(issueId).status,
    readMerge: (issueId) => withGitHubCaller('close-out', () => readMerge(issueId)),
    resolveContext,
    workspacePath(issueId) {
      const workspace = opts.listWorkspaces?.().find((ws) => ws.issueId?.toUpperCase() === issueId.toUpperCase());
      return workspace?.path ?? getIssueWorkspacePath(issueId);
    },
    async checkDeploy(ctx, merge) {
      if (await localLanding(ctx.issueId)) return localDeployRow();
      const { checkDeployRow } = await import('../lifecycle/dod-gate.js');
      return checkDeployRow(ctx, { ...merge, mergedRowStatus: 'pass' });
    },
    async readHolds(ctx) {
      if (await localLanding(ctx.issueId)) return []; // No pull request and no pushed branch can hold it.
      const { readCloseOutHolds } = await import('../lifecycle/close-out-holds.js');
      const { tellAboutLeftoverBranches } = await import('../lifecycle/leftover-branch-notice.js');
      const { holdDepsOf } = await import('../lifecycle/close-out-gate.js');
      const holds = await withGitHubCaller('close-out', async () => {
        const facts = await askShared(ctx);
        return facts && ctx.github ? readCloseOutHolds(ctx, holdDepsOf(facts, { github: ctx.github })) : readCloseOutHolds(ctx);
      });
      await tellAboutLeftoverBranches(ctx.issueId, holds); // PAN-7453
      return holds;
    },
    async writeRefusal(issueId) {
      const { githubIssueWriteRefusal } = await import('../tracker/github-issue-write.js');
      return withGitHubCaller('close-out', () => githubIssueWriteRefusal(issueId));
    },
    readOpenLabels,
    readClosedLabels: (issueId) => withGitHubCaller('close-out', () => readClosedLabels(issueId)),
    // Else an issue that is left out above would count as finished, and its entry would end.
    knowsWaiting: (issueId) => !isIssueResting(issueId) && isIssueOurs(issueId) && knowsWaitingIssues(issueId),
    setClosedTicketEntry: (issueId, entry) => emitActivityEntryDurable({
      id: `auto-close-out-closed:${issueId}`, source: 'cloister', issueId,
      ...(entry
        ? { level: 'warn', audience: entry.needsYou ? 'feed' : 'timeline', needsYou: entry.needsYou, message: entry.message, details: entry.details }
        : { level: 'info', audience: 'timeline', message: `Nothing is left to do about the close of ${issueId}: it was reopened, closed out or parked, or it was closed more than 7 days ago.` }),
    }).then(() => true, () => false),
    async runCloseOut(ctx) {
      const { closeOut } = await import('../lifecycle/index.js');
      const facts = await sharedFacts(ctx.issueId);
      shared = null;
      return Effect.runPromise(closeOut(ctx, { dodAcceptedBy: AUTO_CLOSE_OUT_ACTOR, ...(facts ? { facts } : {}) }));
    },
    async notifyClosed(issueId) {
      await sendCloseOutMembershipRefresh(issueId);
    },
    announce: emitOnceOutcome,
  };
}
