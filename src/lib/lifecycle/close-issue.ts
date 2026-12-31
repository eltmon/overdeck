/**
 * close-issue — Transition issue to closed/done state + label management.
 *
 * Uses the IssueTracker abstraction when available, with fallback to
 * direct API calls for contexts where the tracker isn't set up (e.g.,
 * standalone CLI).
 *
 * Operations:
 *   1. Transition issue to closed state
 *   2. Add 'closed-out' label
 *   3. Remove all current-phase workflow labels (WORKFLOW_LABELS)
 *   4. Add completion comment
 */

import { Effect } from 'effect';
import type { IssueTracker } from '../tracker/interface.js';
import type { LifecycleContext, StepResult } from './types.js';
import { stepOk, stepSkipped, stepFailed, getLinearApiKey } from './types.js';
import { extractNumber, extractPrefix, normalizeIssueId } from '../issue-id.js';
import { getAgentState, markAgentStoppedState, saveAgentState } from '../agents.js';
import { resolveTrackerType } from '../tracker-utils.js';
import { commentOnJiraIssue, linkJiraPullRequest, transitionJiraIssue } from '../tracker/jira-lifecycle.js';
import { issueResponsibility } from '../projects/responsible.js';
import { githubIssueWrite } from '../tracker/github-issue-write.js';
import { TICKET_STATUS_KEPT, trackerOwnsStatus } from '../tracker/status-owner.js';
import { printLines } from '../github-quota/gh-pick.js';
import { runGh } from '../github-quota/run-gh.js';
import type { CloseOutFacts } from './close-out-facts.js';
import { codeRepositoryFor } from './code-repository.js';
import { writeCloseOut } from './close-out-write.js';
import { ownRepositoryRows } from '../pr-head-repository.js';
import { trackerOwnsStatusMessage, trackerOwnsTicketStatus } from '../tracker/ticket-status-owner.js';
import { localLanding } from '../overdeck/derived-local-review.js';

const CLOSED_OUT_LABEL = 'closed-out';
const CLOSED_OUT_COLOR = '1d4ed8';
/**
 * Canonical set of current-phase pipeline labels. A closed/done issue is in no
 * phase, so close paths strip ALL of these. Single source of truth — close-out
 * imports this rather than keeping its own (previously divergent, missing
 * `planned`) list, which had left ~82 closed issues falsely labelled in-review/
 * in-progress/planned.
 */
export const WORKFLOW_LABELS = [
  'in-progress', 'in-review', 'planned', 'in-planning',
  'needs-close-out', 'verifying-on-main', 'ready-for-merge',
];

export const POST_MERGE_RESIDUE_LABELS = ['merged', 'ready'];
const CLOSE_OUT_LABELS_TO_REMOVE = [...WORKFLOW_LABELS, ...POST_MERGE_RESIDUE_LABELS];

/** Options for close-issue */
export interface CloseIssueOptions {
  /** IssueTracker instance (preferred — uses abstraction layer) */
  tracker?: IssueTracker;
  /** Reason for closing */
  reason?: string;
  /** Comment to add when closing */
  comment?: string;
  /** Apply the closed-out label. Default: true */
  applyLabel?: boolean;
  /** Only apply label (skip state transition). Default: false */
  labelOnly?: boolean;
  /** What the close-out read of the issue: comment, close and labels then go to GitHub in one request (PAN-7465). */
  facts?: CloseOutFacts;
}

/**
 * Close an issue and manage labels.
 *
 * If a tracker is provided, uses the abstraction layer.
 * Otherwise, falls back to direct gh CLI (GitHub) or Linear SDK calls.
 */
async function markWorkAgentStoppedForIssue(issueId: string): Promise<void> {
  const agentId = `agent-${normalizeIssueId(issueId)}`;
  const state = getAgentState(agentId);
  if (!state) return;
  markAgentStoppedState(state);
  await Effect.runPromise(saveAgentState(state));
}

/** PAN-7108 (D-9): the tracker owns this ticket's status. Link the PR (Jira only), stop the agent, write nothing else. */
async function leaveTicketToTracker(ctx: LifecycleContext): Promise<StepResult> {
  if (ctx.prUrl && resolveTrackerType(ctx.issueId) === 'jira') {
    await linkJiraPullRequest(ctx.issueId, ctx.prUrl);
  }
  await markWorkAgentStoppedForIssue(ctx.issueId);
  return stepSkipped('close-issue:transition', [`Ticket left as it is: ${TICKET_STATUS_KEPT}`]);
}

type Known<F> = Extract<F, { value: unknown }>;

/** The id of the label `closed-out`, created now; undefined when GitHub refuses it. */
async function createClosedOutLabel({ owner, repo }: NonNullable<LifecycleContext['github']>): Promise<string | undefined> {
  try {
    const { stdout } = await runGh(
      ['api', '--method', 'POST', `repos/${owner}/${repo}/labels`, '-f', `name=${CLOSED_OUT_LABEL}`, '-f', `color=${CLOSED_OUT_COLOR}`, '-f', 'description=Verified and closed out', '--jq', '.node_id'],
      { caller: 'lifecycle', timeout: 0 },
    );
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The same three steps as below, in one request. No pull request is open on `feature/<issue>`: the last look of the
 * close-out stopped for one. An issue that is closed already gets no comment, as `gh issue close` gives none. Only the
 * automatic close-out of one that a merge closed leaves it, because nobody has recorded anything there yet (PAN-7611).
 */
async function closeInOneWrite(
  ctx: LifecycleContext, github: NonNullable<LifecycleContext['github']>,
  { value: issue }: Known<CloseOutFacts['issue']>, { value: label }: Known<CloseOutFacts['closedOutLabel']>, comment?: string,
): Promise<StepResult[]> {
  // A label that is there already is not written, so a refused close does not take it away.
  const labelled = issue.labels.some(({ name }) => name.toLowerCase() === CLOSED_OUT_LABEL);
  const addLabel = labelled ? undefined : label ?? await createClosedOutLabel(github);
  const { closeError, labelError, commentError } = await writeCloseOut({
    issueNodeId: issue.nodeId, ...(issue.closed ? { closed: true } : {}), ...(comment && (!issue.closed || (ctx.auto && issue.closedBy !== null)) ? { comment } : {}), ...(addLabel === undefined ? {} : { addLabel }),
    removeLabels: issue.labels.filter(({ name }) => CLOSE_OUT_LABELS_TO_REMOVE.includes(name)).map(({ id }) => id),
  });
  if (closeError !== null) return [stepFailed('close-issue:transition', `GitHub issue close failed: ${closeError}`)];
  await markWorkAgentStoppedForIssue(ctx.issueId);
  const refused = labelError ?? (addLabel === undefined && !labelled ? `the label '${CLOSED_OUT_LABEL}' could not be created` : null);
  return [
    stepOk('close-issue:transition', [
      `Closed GitHub issue #${github.number} on ${github.owner}/${github.repo}`,
      ...(commentError === null ? [] : [`GitHub refused the comment with the Definition of Done: ${commentError}`]),
    ]),
    stepSkipped('close-issue:close-pr', ['No open PR found for branch']),
    refused === null ? stepOk('close-issue:label', [`Applied '${CLOSED_OUT_LABEL}' label on GitHub`]) : stepSkipped('close-issue:label', [`Label management failed (non-fatal): ${refused}`]),
  ];
}

export function closeIssue(
  ctx: LifecycleContext,
  opts: CloseIssueOptions = {},
): Effect.Effect<StepResult[]> {
  return Effect.gen(function* () {
    // PAN-7850: another dashboard on this machine closes this one. Its agent is not stopped here either.
    const here = issueResponsibility(ctx.issueId);
    if (!here.ours) return [stepFailed('close-issue:transition', here.reason)];

    // PAN-6979: a ticket gathered from existing PRs on Jira, Linear or Rally keeps
    // the status its own workflow gives it: no transition, no close comment, no PR
    // link and no labels. The work agent still stops. Checked before the milder
    // status_owner: tracker case (PAN-7108, below), which still links the PR.
    if (trackerOwnsTicketStatus(ctx.issueId)) {
      yield* Effect.promise(() => markWorkAgentStoppedForIssue(ctx.issueId));
      const message = trackerOwnsStatusMessage(ctx.issueId);
      console.log(`[close-issue] ${message}`);
      return [stepSkipped('close-issue:transition', [message])];
    }

    if (trackerOwnsStatus(ctx.issueId)) {
      return [yield* Effect.promise(() => leaveTicketToTracker(ctx))];
    }

    // PAN-7293: GitHub #n may be something else than this ticket.
    const write = ctx.github ? yield* Effect.promise(() => githubIssueWrite(ctx.issueId)) : null;
    if (write && !write.may) {
      if (write.kind === 'unknown' || write.kind === 'elsewhere') return [stepFailed('close-issue:transition', write.reason)];
      yield* Effect.promise(() => markWorkAgentStoppedForIssue(ctx.issueId));
      return [stepSkipped('close-issue:transition', [write.reason])];
    }

    const results: StepResult[] = [];
    const { applyLabel = true, labelOnly = false, comment, facts } = opts;
    if (ctx.github && !opts.tracker && applyLabel && !labelOnly && facts && 'value' in facts.issue && 'value' in facts.closedOutLabel) {
      return yield* Effect.promise(() => closeInOneWrite(ctx, ctx.github!, facts.issue as Known<CloseOutFacts['issue']>, facts.closedOutLabel as Known<CloseOutFacts['closedOutLabel']>, comment));
    }

    // Step 1: Transition to closed (unless labelOnly)
    if (!labelOnly) {
      const closeResult = opts.tracker
        ? yield* closeViaTracker(ctx, opts.tracker, comment)
        : yield* closeViaDirect(ctx, comment);
      results.push(closeResult);

      // If close failed, don't bother with labels
      if (!closeResult.success && !closeResult.skipped) {
        return results;
      }
    }

    // Step 2: Close any open PR for the feature branch (GitHub only; PAN-8021: none was opened for an issue that ends here)
    if (ctx.github && (yield* Effect.promise(() => localLanding(ctx.issueId))) === null) {
      const prResult = yield* closeGitHubPr(ctx);
      results.push(prResult);
    }

    // Step 3: Apply closed-out label + remove workflow labels
    if (applyLabel) {
      const labelResult = yield* applyClosedOutLabel(ctx, opts.tracker);
      results.push(labelResult);
    }

    return results;
  });
}

/**
 * Close via IssueTracker abstraction.
 */
function closeViaTracker(
  ctx: LifecycleContext,
  tracker: IssueTracker,
  comment?: string,
): Effect.Effect<StepResult> {
  const step = 'close-issue:transition';
  return Effect.gen(function* () {
    yield* tracker.transitionIssue(ctx.issueId, 'closed');
    yield* Effect.promise(() => markWorkAgentStoppedForIssue(ctx.issueId));
    if (comment) {
      // Best-effort comment — swallow errors
      yield* tracker.addComment(ctx.issueId, comment).pipe(
        Effect.catch(() => Effect.void),
      );
    }
    return stepOk(step, [`Closed ${ctx.issueId} via ${tracker.name} tracker`]);
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepFailed(step, `Failed to close via tracker: ${(err as Error).message ?? String(err)}`)),
    ),
  );
}

/**
 * Close via direct API calls (fallback when no tracker configured).
 * Determines issue type from context and uses appropriate method.
 */
function closeViaDirect(
  ctx: LifecycleContext,
  comment?: string,
): Effect.Effect<StepResult> {
  const step = 'close-issue:transition';

  if (ctx.github) {
    return closeGitHubDirect(ctx, comment);
  }

  // Rally issue
  if (ctx.rally) {
    return closeRallyDirect(ctx);
  }

  // Jira issue (PAN-5152): the seam never rejects, so a Jira write never blocks close-out.
  if (resolveTrackerType(ctx.issueId) === 'jira') {
    return Effect.promise(() => closeJiraDirect(ctx));
  }

  // Try Linear
  return Effect.gen(function* () {
    const linearApiKey = yield* Effect.promise(() => getLinearApiKey());
    if (linearApiKey) {
      return yield* closeLinearDirect(ctx, linearApiKey);
    }
    return stepFailed(step, 'No tracker available and cannot determine issue type');
  });
}

/** Link the merged PR, move the Jira issue to Done and post the close comment (D-9). */
async function closeJiraDirect(ctx: LifecycleContext): Promise<StepResult> {
  const step = 'close-issue:transition';
  const prUrl = ctx.prUrl;
  if (prUrl) await linkJiraPullRequest(ctx.issueId, prUrl);
  const moved = await transitionJiraIssue(ctx.issueId, 'done');
  await commentOnJiraIssue(ctx.issueId, prUrl ? `Closed by Overdeck after merge of ${prUrl}.` : 'Closed by Overdeck.');
  await markWorkAgentStoppedForIssue(ctx.issueId);
  return moved.kind === 'error' || moved.kind === 'no-transition'
    ? stepOk(step, [`Jira: ${moved.message}`])
    : stepOk(step, ['Jira issue moved to Done']);
}

/**
 * Close a GitHub issue via gh CLI.
 */
function closeGitHubDirect(ctx: LifecycleContext, comment?: string): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: () => closeGitHubDirectImpl(ctx, comment),
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepFailed('close-issue:transition', `gh issue close failed: ${(err as Error).message}`)),
    ),
  );
}

async function closeGitHubDirectImpl(ctx: LifecycleContext, comment?: string): Promise<StepResult> {
  const step = 'close-issue:transition';
  if (!ctx.github) {
    return stepFailed(step, 'GitHub config not provided');
  }
  const { owner, repo, number } = ctx.github;
  const code = codeRepositoryFor(ctx);

  // Refuse to close a GitHub issue when its feature branch still has an open,
  // unmerged PR. PAN-1030 closed the issue while PR #1046 was open with 1152
  // lines of real changes — the close-out path trusted the operator without
  // verifying the merge. Fail loudly so the operator notices and either
  // merges the PR first or tells us why the issue should still close.
  const branchName = `feature/${ctx.issueId.toLowerCase()}`;
  try {
    const pr = code && await readOwnOpenPr(code.owner, code.repo, branchName);
    if (pr?.number && !pr.mergedAt && !pr.mergeCommit) {
      return stepFailed(
        step,
        `Refusing to close issue #${number}: open PR #${pr.number} on ${branchName} has not been merged. Merge or close the PR first, or rename the branch if it is unrelated.`,
      );
    }
  } catch {
    // gh query failed or its answer was unparseable — don't block close-out on a flaky network call.
  }

  try {
    const args = ['issue', 'close', String(number), '--repo', `${owner}/${repo}`];
    // PAN-5702: the close comment carries teardown details (branch names from `git ls-remote`); argv only.
    // PAN-8020: the comment names pull requests. In another repository `#44` would link ticket 44.
    const elsewhere = code && `${code.owner}/${code.repo}`.toLowerCase() !== `${owner}/${repo}`.toLowerCase();
    if (comment) args.push('--comment', elsewhere ? comment.replace(/(?<![\w/&])#(?=\d)/g, `${code.owner}/${code.repo}#`) : comment);
    await runGh(args, { caller: 'lifecycle', timeout: 0 });
    await markWorkAgentStoppedForIssue(ctx.issueId);
    return stepOk(step, [`Closed GitHub issue #${number} on ${owner}/${repo}`]);
  } catch (err) {
    return stepFailed(step, `gh issue close failed: ${(err as Error).message}`);
  }
}

/**
 * Close any open GitHub PR for the feature branch.
 */
function closeGitHubPr(ctx: LifecycleContext): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: () => closeGitHubPrImpl(ctx),
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepSkipped('close-issue:close-pr', [`PR close failed (non-fatal): ${(err as Error).message}`])),
    ),
  );
}

interface OpenPrRow { number?: number; mergedAt?: string | null; mergeCommit?: unknown; isCrossRepository?: boolean }

/** The open PR on `branch` whose head is in `owner/repo` itself; a fork's PR on the same name is not the issue's (PAN-6285). */
async function readOwnOpenPr(owner: string, repo: string, branch: string): Promise<OpenPrRow | undefined> {
  const { stdout } = await runGh(
    ['pr', 'list', '--repo', `${owner}/${repo}`, '--head', branch, '--state', 'open', '--json', 'number,mergedAt,mergeCommit,isCrossRepository', '--limit', '100'],
    { caller: 'lifecycle', timeout: 0 },
  );
  return ownRepositoryRows(JSON.parse(stdout.trim() || '[]') as OpenPrRow[])[0];
}

async function closeGitHubPrImpl(ctx: LifecycleContext): Promise<StepResult> {
  const step = 'close-issue:close-pr';
  const code = codeRepositoryFor(ctx);
  if (!code) {
    return stepSkipped(step, [ctx.github ? 'No repository has pull requests of this issue' : 'Not a GitHub issue']);
  }
  const { owner, repo } = code;
  const issueLower = ctx.issueId.toLowerCase();
  const branchName = `feature/${issueLower}`;

  try {
    // Pull number + merge status. Closing without checking can land us in the
    // PAN-1030 state: issue closed + PR left OPEN with real unmerged code,
    // or worse — close a not-yet-merged PR with a "Merged via Overdeck
    // lifecycle" comment that lies about what happened.
    const pr = await readOwnOpenPr(owner, repo, branchName);
    if (!pr) {
      return stepSkipped(step, ['No open PR found for branch']);
    }
    if (!pr.number) {
      return stepSkipped(step, ['Open PR query returned no number']);
    }
    if (!pr.mergedAt && !pr.mergeCommit) {
      // PR is open but NOT merged — refuse to close. The close-out flow must
      // not pretend an unmerged PR was merged. Fail loudly so the operator
      // notices the inconsistency rather than the PR silently disappearing.
      return stepFailed(
        step,
        `Refusing to close PR #${pr.number} on ${owner}/${repo}: PR is not merged. Investigate why close-out fired without a merge.`,
      );
    }
    await runGh(
      ['pr', 'close', String(pr.number), '--repo', `${owner}/${repo}`, '--comment', 'Merged via Overdeck lifecycle'],
      { caller: 'lifecycle', timeout: 0 },
    );
    return stepOk(step, [`Closed PR #${pr.number} on ${owner}/${repo}`]);
  } catch (err) {
    return stepSkipped(step, [`PR close failed (non-fatal): ${(err as Error).message}`]);
  }
}

/**
 * Rate limit circuit breaker for Linear API.
 * After hitting a rate limit, stop all Linear API calls for COOLDOWN_MS.
 * This prevents the 24,626-call storm that exhausted Linear's 5000 req/hr limit (PAN-328).
 */
let _linearRateLimitUntil = 0;
const LINEAR_RATE_LIMIT_COOLDOWN_MS = 60 * 60 * 1000; // 1 hour (matches Linear's 5000/hr window)

/**
 * Close a Linear issue via SDK (find by identifier, transition to Done).
 */
function closeLinearDirect(ctx: LifecycleContext, apiKey: string): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: () => closeLinearDirectImpl(ctx, apiKey),
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepFailed('close-issue:transition', `Linear close failed: ${(err as Error).message}`)),
    ),
  );
}

async function closeLinearDirectImpl(ctx: LifecycleContext, apiKey: string): Promise<StepResult> {
  const step = 'close-issue:transition';

  // Circuit breaker: if we recently hit a rate limit, fail fast without making API calls
  if (Date.now() < _linearRateLimitUntil) {
    const remainingMin = Math.ceil((_linearRateLimitUntil - Date.now()) / 60000);
    return stepFailed(step, `Linear rate limit cooldown active (${remainingMin}min remaining). Issue will be closed during close-out ceremony.`);
  }

  try {
    const { createLinearClient } = await import('../tracker/linear-client.js');
    const client = createLinearClient(apiKey);

    const issueNumber = extractNumber(ctx.issueId);
    const issuePrefix = extractPrefix(ctx.issueId);
    if (issueNumber === null || issuePrefix === null) {
      return stepFailed(step, `Could not parse issue ID: ${ctx.issueId}`);
    }
    const results = await client.issues({
      filter: {
        number: { eq: issueNumber },
        team: { key: { eq: issuePrefix } },
      },
      first: 1,
    });

    if (results.nodes.length === 0) {
      return stepFailed(step, `Issue ${ctx.issueId} not found in Linear`);
    }

    const issue = results.nodes[0];
    const team = await issue.team;
    if (team) {
      const states = await team.states();
      const doneState = states.nodes.find(s => s.name === 'Done') ||
        states.nodes.find(s => s.type === 'completed');
      if (doneState) {
        await issue.update({ stateId: doneState.id });
      }
    }

    await markWorkAgentStoppedForIssue(ctx.issueId);
    return stepOk(step, [`Moved Linear issue ${ctx.issueId} to Done`]);
  } catch (err) {
    const message = (err as Error).message;

    // Detect rate limit errors and activate circuit breaker
    if (message.includes('Rate limit') || message.includes('rate limit') || message.includes('429')) {
      _linearRateLimitUntil = Date.now() + LINEAR_RATE_LIMIT_COOLDOWN_MS;
      console.warn(`[close-issue] Linear rate limit hit — circuit breaker activated for 1 hour`);
      return stepFailed(step, `Linear rate limit exceeded. Circuit breaker activated — no Linear API calls for 1 hour. Issue will be closed during close-out ceremony.`);
    }

    return stepFailed(step, `Linear close failed: ${message}`);
  }
}

/**
 * Close a Rally issue via RallyTracker.
 */
function closeRallyDirect(ctx: LifecycleContext): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: () => closeRallyDirectImpl(ctx),
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepFailed('close-issue:transition', `Rally close failed: ${(err as Error).message ?? String(err)}`)),
    ),
  );
}

async function closeRallyDirectImpl(ctx: LifecycleContext): Promise<StepResult> {
  const step = 'close-issue:transition';
  if (!ctx.rally) {
    return stepFailed(step, 'Rally config not provided');
  }
  const { RallyTracker } = await import('../tracker/rally.js');
  const tracker = new RallyTracker({
    apiKey: ctx.rally.apiKey,
    server: ctx.rally.server,
    workspace: ctx.rally.workspace,
    project: ctx.rally.project,
  });
  // RallyTracker.transitionIssue returns Effect (migrated in PAN-1249).
  await Effect.runPromise(tracker.transitionIssue(ctx.issueId, 'closed'));
  await markWorkAgentStoppedForIssue(ctx.issueId);
  return stepOk(step, [`Closed Rally issue ${ctx.issueId}`]);
}

/**
 * Apply 'closed-out' label and remove workflow labels.
 * Uses tracker if available, falls back to direct calls.
 */
function applyClosedOutLabel(
  ctx: LifecycleContext,
  tracker?: IssueTracker,
): Effect.Effect<StepResult> {
  const step = 'close-issue:label';

  if (tracker) {
    return applyLabelViaTracker(ctx, tracker);
  }

  if (ctx.github) {
    return applyLabelGitHub(ctx);
  }

  // PAN-5152 (FR-5): Overdeck writes no workflow labels to Jira.
  if (resolveTrackerType(ctx.issueId) === 'jira') {
    return Effect.succeed(stepSkipped(step, ['Jira: Overdeck writes no workflow labels']));
  }

  return Effect.gen(function* () {
    const linearApiKey = yield* Effect.promise(() => getLinearApiKey());
    if (linearApiKey) {
      return yield* applyLabelLinear(ctx, linearApiKey);
    }
    return stepSkipped(step, ['No tracker available for label management']);
  });
}

function applyLabelViaTracker(
  ctx: LifecycleContext,
  tracker: IssueTracker,
): Effect.Effect<StepResult> {
  const step = 'close-issue:label';
  return Effect.gen(function* () {
    const issue = yield* tracker.getIssue(ctx.issueId);
    const newLabels = issue.labels.filter((l: string) => !CLOSE_OUT_LABELS_TO_REMOVE.includes(l));
    if (!newLabels.includes(CLOSED_OUT_LABEL)) {
      newLabels.push(CLOSED_OUT_LABEL);
    }
    yield* tracker.updateIssue(ctx.issueId, { labels: newLabels });
    return stepOk(step, [`Applied '${CLOSED_OUT_LABEL}' label via ${tracker.name} tracker`]);
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepSkipped(step, [`Label management failed (non-fatal): ${(err as Error).message ?? String(err)}`])),
    ),
  );
}

function applyLabelGitHub(ctx: LifecycleContext): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: () => applyLabelGitHubImpl(ctx),
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepSkipped('close-issue:label', [`Label management failed (non-fatal): ${(err as Error).message}`])),
    ),
  );
}

async function applyLabelGitHubImpl(ctx: LifecycleContext): Promise<StepResult> {
  const step = 'close-issue:label';
  if (!ctx.github) return stepSkipped(step);
  const { owner, repo, number } = ctx.github;

  try {
    // Ensure label exists
    try {
      await runGh(
        ['label', 'create', CLOSED_OUT_LABEL, '--repo', `${owner}/${repo}`, '--color', CLOSED_OUT_COLOR, '--description', 'Verified and closed out', '--force'],
        { caller: 'lifecycle', timeout: 0 },
      );
    } catch {
      // The shell form ended in `|| true`: a failed label create never stopped the edit below.
    }
    // Only remove labels actually on the issue — `gh issue edit` fails the
    // whole edit if any --remove-label names a label missing from the repo.
    const { stdout: labelsJson } = await runGh(
      ['issue', 'view', String(number), '--repo', `${owner}/${repo}`, '--json', 'labels'],
      { caller: 'lifecycle', timeout: 0, pick: (json) => printLines([(json as { labels: Array<{ name: string }> }).labels.map((label) => label.name)]) },
    );
    const currentLabels: string[] = JSON.parse(labelsJson.trim() || '[]');
    const removeLabelArgs = CLOSE_OUT_LABELS_TO_REMOVE
      .filter(label => currentLabels.includes(label))
      .flatMap(label => ['--remove-label', label]);
    await runGh(
      ['issue', 'edit', String(number), '--repo', `${owner}/${repo}`, '--add-label', CLOSED_OUT_LABEL, ...removeLabelArgs],
      { caller: 'lifecycle', timeout: 0 },
    );
    return stepOk(step, [`Applied '${CLOSED_OUT_LABEL}' label on GitHub`]);
  } catch (err) {
    return stepSkipped(step, [`Label management failed (non-fatal): ${(err as Error).message}`]);
  }
}

function applyLabelLinear(ctx: LifecycleContext, apiKey: string): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: () => applyLabelLinearImpl(ctx, apiKey),
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepSkipped('close-issue:label', [`Linear label management failed (non-fatal): ${(err as Error).message}`])),
    ),
  );
}

async function applyLabelLinearImpl(ctx: LifecycleContext, apiKey: string): Promise<StepResult> {
  const step = 'close-issue:label';
  try {
    const { createLinearClient } = await import('../tracker/linear-client.js');
    const client = createLinearClient(apiKey);

    const issueNum = extractNumber(ctx.issueId);
    const teamKey = extractPrefix(ctx.issueId);
    if (issueNum === null || teamKey === null) {
      return stepFailed(step, `Could not parse issue ID: ${ctx.issueId}`);
    }
    const results = await client.issues({
      filter: {
        number: { eq: issueNum },
        team: { key: { eq: teamKey } },
      },
      first: 1,
    });
    if (results.nodes.length === 0) {
      return stepSkipped(step, ['Issue not found for label management']);
    }

    const issue = results.nodes[0];

    // Find or create closed-out label
    const labels = await client.issueLabels({ filter: { name: { eq: CLOSED_OUT_LABEL } } });
    let labelId: string;
    if (labels.nodes.length > 0) {
      labelId = labels.nodes[0].id;
    } else {
      const created = await client.createIssueLabel({ name: CLOSED_OUT_LABEL, color: `#${CLOSED_OUT_COLOR}` });
      const createdLabel = await created.issueLabel;
      labelId = createdLabel ? createdLabel.id : '';
    }

    if (labelId) {
      const existingLabels = await issue.labels();
      const labelIds = existingLabels.nodes
        .filter(l => !CLOSE_OUT_LABELS_TO_REMOVE.includes(l.name))
        .map(l => l.id);
      if (!labelIds.includes(labelId)) {
        labelIds.push(labelId);
      }
      await issue.update({ labelIds });
    }

    return stepOk(step, [`Applied '${CLOSED_OUT_LABEL}' label on Linear`]);
  } catch (err) {
    return stepSkipped(step, [`Linear label management failed (non-fatal): ${(err as Error).message}`]);
  }
}
