import { Effect } from 'effect';
/**
 * pan show <id> — unified observation command
 *
 * Default: compact summary (derived issue state, the last few pipeline journal
 * entries, health, recent CV entries) — kept short so it stays skimmable.
 *
 * Flags scope the output to specific views (full detail):
 *   --cv        Agent work history (CV)
 *   --context   Context engineering state
 *   --health    Health + heartbeat only
 */

import chalk from 'chalk';
import { cvCommand } from './cv.js';
import { contextCommand } from './context.js';
import { healthCommand } from './health.js';
import { pingAgent } from '../../lib/health.js';
import { readAgentCV, type AgentCV } from '../../lib/cv.js';
import { getAgentRuntimeStateSync, getAgentState } from '../../lib/agents.js';
import { getAgentEffectiveLastActivityMs, isAlive, type LivenessVerdict } from '../../lib/agents/liveness.js';
import { resolveBareNumericId } from '../../lib/issue-id.js';
import { getDerivedIssueState } from '../../lib/overdeck/derived-issue-state.js';
import { isDeaconGloballyPaused } from '../../lib/overdeck/control-settings.js';
import { getReviewWorkspacePath } from '../../lib/overdeck/issue-projects.js';
import { readPipelineJournal, type PipelineJournalEntry } from '../../lib/cloister/pipeline-journal.js';
import { describeReviewRoute, type ReviewRouteView } from '../../lib/cloister/review-route.js';
import { listReviewRoutes } from '../../lib/cloister/review-route-records.js';
import { issueRecordsFolder } from '../../lib/workspaces/kept-records.js';
import { reviewWaitsForForge } from '../../lib/flywheel/board.js';
import type { DerivedIssueState } from '@overdeck/contracts';
import { hostTerminalBackendName } from '../../lib/terminal-backends/select.js';

interface ShowOptions {
  cv?: boolean;
  context?: boolean;
  health?: boolean;
  json?: boolean;
}

function relativeTime(iso: string | null | undefined): string {
  if (!iso) return 'never';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return 'unknown';
  const diffMs = Date.now() - then;
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

/**
 * The backend's liveness verdict as a health line. An indeterminate probe is
 * `unknown`, never `dead` — a backend that did not answer has not reported a
 * death (the `isConfirmedDead` rule).
 */
export function describeLiveness(
  verdict: LivenessVerdict,
  agentStatus?: string,
  runtimeStatus?: string,
): { status: 'alive' | 'dead' | 'stopped' | 'unknown'; detail: string } {
  if (agentStatus === 'stopped' || runtimeStatus === 'stopped') {
    return { status: 'stopped', detail: 'agent was stopped' };
  }
  if (verdict.alive) return { status: 'alive', detail: 'running' };
  if (agentStatus === 'starting' && verdict.reason === 'no-session') {
    // #6414: spawnClaimedAgent and startPlanningSession write status
    // 'starting' before the pane exists, so a no-session verdict here is a
    // launch in flight, not a dead agent.
    return { status: 'unknown', detail: 'launch pending: the agent is starting and has no session yet' };
  }
  switch (verdict.reason) {
    case 'no-session': return { status: 'dead', detail: 'no agent by that name' };
    case 'pane-dead': return { status: 'dead', detail: 'the agent exited' };
    case 'runtime-missing': return { status: 'dead', detail: 'the harness process is gone' };
    default: return { status: 'unknown', detail: 'liveness probe did not answer' };
  }
}

/**
 * #6414: `pan show --health` on an issue with no work-agent record at all
 * (planning, or already cleaned up) has nothing to ping — the planning
 * agent's liveness, if any, is the only signal worth a line.
 */
export function describeNoWorkAgent(
  planningAgentId: string,
  planning: { status: 'alive' | 'dead' | 'stopped' | 'unknown'; detail: string } | null,
): string {
  if (!planning) return 'no work agent record and no planning agent record';
  switch (planning.status) {
    case 'alive': return `no work agent record — ${planningAgentId} is running`;
    case 'stopped': return `no work agent record — ${planningAgentId} was stopped`;
    case 'dead': return `no work agent record — ${planningAgentId} is not running (${planning.detail})`;
    case 'unknown': return `no work agent record — ${planningAgentId} status unknown (${planning.detail})`;
  }
}

/**
 * #6414: the --health path for an issue with no work-agent record. Never
 * pings — `pingAgent` is for a work agent that exists; this reports the
 * planning agent's liveness instead, or says neither record exists.
 */
async function printNoWorkAgentHealth(
  issueId: string,
  agentId: string,
  planningAgentId: string,
  json: boolean | undefined,
): Promise<void> {
  const planningState = getAgentState(planningAgentId);
  const planningRuntime = getAgentRuntimeStateSync(planningAgentId);
  const hasPlanningRecord = Boolean(planningState || planningRuntime);

  const planning = hasPlanningRecord
    ? describeLiveness(
      await isAlive(planningAgentId).catch((): LivenessVerdict => ({ alive: false, reason: 'runtime-indeterminate' })),
      planningState?.status,
      planningRuntime?.state,
    )
    : null;

  const summary = describeNoWorkAgent(planningAgentId, planning);

  if (json) {
    console.log(JSON.stringify({
      issueId,
      agentId,
      health: null,
      planning: planning ? { agentId: planningAgentId, status: planning.status, detail: planning.detail } : null,
      summary,
    }, null, 2));
    return;
  }

  console.log(summary);
}

/**
 * The CV with this issue's outcome derived from its PR (PAN-3420).
 *
 * `startWork` records an `in_progress` entry at spawn, and nothing records the
 * outcome, so a merged, closed-out issue would read "0% success, 1 active"
 * forever. The PR owns that fact: a merged PR is a success. `closed` outranks
 * `merged` in the derived state, and the forge attaches only an open or merged
 * PR, so a closed issue with a PR merged too. A closed issue without one keeps
 * its entry as it was — cancelled work is not a success. Nothing is written.
 */
export function deriveCvOutcome(
  cv: AgentCV | null,
  issueId: string,
  issueState: Pick<DerivedIssueState, 'state' | 'pr'>,
): AgentCV | null {
  if (!cv) return null;
  const shipped = issueState.state === 'merged' || (issueState.state === 'closed' && issueState.pr !== undefined);
  if (!shipped) return cv;
  const target = issueId.toUpperCase();
  let flipped = 0;
  const recentWork = (cv.recentWork ?? []).map((entry) => {
    if (entry.outcome !== 'in_progress' || entry.issueId?.toUpperCase() !== target) return entry;
    flipped++;
    return { ...entry, outcome: 'success' as const };
  });
  if (flipped === 0) return cv;
  const successCount = cv.stats.successCount + flipped;
  const completed = successCount + cv.stats.failureCount + cv.stats.abandonedCount;
  return {
    ...cv,
    recentWork,
    stats: { ...cv.stats, successCount, successRate: completed > 0 ? successCount / completed : 0 },
  };
}

/** How many journal entries the compact view shows, newest last. */
const JOURNAL_LINES = 6;

function shortSha(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, 8) : String(value ?? '');
}

/**
 * One line of "what Overdeck did" per journal entry. The journal is not
 * authority — the `state` line above it is derived from the PR — so this reads
 * as a log, never as a status.
 */
export function summarizePipelineEntry(entry: PipelineJournalEntry): string {
  const data = entry.data ?? {};
  switch (entry.type) {
    case 'verification.started':
    case 'verification.passed':
      return data.head ? `head=${shortSha(data.head)}` : '';
    case 'verification.failed':
      return `${data.failedCheck ?? 'unknown check'}${data.cycleCount ? ` (attempt ${data.cycleCount})` : ''}`;
    case 'verification.deferred':
      return `${data.failedCheck ?? 'unknown check'} could not run${data.reason ? ` — ${data.reason}` : ''}`;
    case 'verification.retry-refused':
      return data.settled === true
        ? `retry not needed${data.refusal ? ` (${data.refusal})` : ''}`
        : `retry refused ${data.refusals ?? '?'}x${data.refusal ? ` (${data.refusal})` : ''}`;
    case 'verification.refused':
      return `${data.detail ?? 'not a worktree'}${data.fix ? ` — ${data.fix}` : ''}`;
    case 'verification.deferral-escalated':
      return data.cause === 'retry-refused'
        ? `needs you — the retry was refused${data.refusal ? ` (${data.refusal})` : ''}`
        : `needs you — ${data.failedCheck ?? 'a check'} could not run ${data.deferrals ?? '?'} times at one head`;
    case 'review.requested':
      return entry.source ?? '';
    case 'review.dispatched':
    case 'review.redispatched': {
      const count = Array.isArray(data.reviewers) ? data.reviewers.length : data.launched;
      const run = data.runId ? ` (run ${shortSha(data.runId)})` : '';
      const why = data.reason ? ` — ${data.reason}` : '';
      return `${count ?? '?'} reviewers${run}${why}`;
    }
    case 'review.halted': {
      const count = Array.isArray(data.stopped) ? data.stopped.length : '?';
      return `${count} reviewers stopped${data.reason ? ` — ${data.reason}` : ''}`;
    }
    case 'review.verdict':
      return `${data.verdict ?? 'unknown'}${data.subRole ? ` (${data.subRole})` : ''}`;
    case 'review.started':
      return `beside verification${data.runId ? ` (run ${shortSha(String(data.runId).split('-').at(-1))})` : ''}`;
    case 'review.verdict-held':
      return `${data.status ?? 'unknown'} waits for verification of its commit`;
    case 'review.reminded':
      return `${data.reviewer ?? 'reviewer'} had no verdict after ${data.idleMinutes ?? '?'} min`;
    case 'review.verdict-refused':
      return `${data.status ?? 'unknown'} refused${typeof data.caller === 'string' ? ` (${data.caller})` : ''}`;
    case 'review.verdict-deferred':
      return `${data.status ?? 'unknown'} deferred${typeof data.reason === 'string' ? ` — ${data.reason}` : ''}`;
    case 'review.verdict-replay-gave-up':
      return `replay gave up (${data.reason ?? 'unknown'})`;
    case 'review.stalled': {
      const silentFor = typeof data.silentForMs === 'number' ? ` ${Math.round(data.silentForMs / 60_000)}m` : '';
      return `${data.reviewer ?? 'reviewer'} silent${silentFor} (pane ${data.paneState ?? '?'}) — re-dispatched`;
    }
    case 'review.stall-escalated':
      return `${data.reviewer ?? 'reviewer'} needs you — ${data.reason ?? 'stalled again'} (pane ${data.paneState ?? '?'})`;
    case 'review.dispatch-failed':
      return reviewWaitsForForge(entry) ?? `${data.reviewer ?? 'reviewer'} never started — ${data.error ?? 'kickoff failed'}; request review again once fixed`;
    case 'review.resume-declined':
      return `${data.reason ?? 'resume declined'}${typeof data.head === 'string' ? ` head=${shortSha(data.head)}` : ''}; deacon-lite re-requests review`;
    case 'review.budget-refused':
      return `${data.reason ?? 'refused by its budget'}; deacon-lite asks again once the budget allows it`;
    case 'review.skipped-merged':
      return `${data.reason ?? 'not dispatched: the PR is merged'}; open a follow-up PR on the branch to review new work`;
    case 'review.approval-carried':
      return `approval carried ${shortSha(data.from)} → ${shortSha(data.to)} (patch unchanged by the merge-train rebase)`;
    case 'uat.verdict':
      return `${data.status ?? 'unknown'}${typeof data.anchor === 'string' ? ` head=${shortSha(data.anchor)}` : ''}`;
    case 'feedback.delivered':
      return `${data.kind ?? 'verdict'} feedback to ${data.agentId ?? 'the work agent'}`;
    case 'feedback.skipped':
      return `${data.kind ?? 'verdict'} feedback already delivered; not re-sent`;
    case 'feedback.held':
      return `${data.kind ?? 'verdict'} feedback held until the review ends`;
    case 'feedback.undelivered':
      return `${data.kind ?? 'verdict'} feedback not delivered — ${data.reason ?? 'unknown'}`;
    case 'feedback.waiting':
      return `${data.kind ?? 'verdict'} feedback waits until memory is free`;
    case 'feedback.followup_filed':
      return `${data.kind ?? 'verdict'} follow-up filed: #${data.issueNumber ?? '?'}`;
    case 'feedback.followup_failed':
      return `${data.kind ?? 'verdict'} follow-up not filed — ${data.reason ?? 'unknown'}`;
    case 'feedback.followup_settled':
      return `${data.kind ?? 'verdict'} remarks all settled, no follow-up`;
    case 'operator.push-requested': {
      const count = Array.isArray(data.repos) ? data.repos.length : 0;
      return count > 0 ? `waiting for your push in ${count} repo(s)` : 'nothing to push';
    }
    case 'operator.push-observed':
      return `your push arrived${Array.isArray(data.repos) ? ` in ${data.repos.length} repo(s)` : ''}`;
    case 'merge.attempted':
      return typeof data.kind === 'string' ? data.kind : '';
    case 'merge.completed':
    case 'merge.failed':
      return typeof data.reason === 'string' ? data.reason : '';
    case 'merge.retrying':
      return `tried again since ${data.since ?? 'now'}: ${data.reason ?? 'no reason recorded'}`;
    case 'merge.repair-requested':
      return `head=${shortSha(data.head)} asked ${data.agentId ?? 'the work agent'} to merge main`;
    case 'merge.refusal-escalated':
      return `head=${shortSha(data.head)} needs you — ${data.reason ?? 'unknown'}`;
    case 'conflict.repair-requested':
      return `head=${shortSha(data.head)} sync-main repair to ${data.agentId ?? 'the work agent'}`;
    case 'conflict.repair-escalated':
      return `head=${shortSha(data.head)} needs you — ${data.reason ?? 'unknown'}`;
    case 'review.stale-approval-rerequested':
      return `head=${shortSha(data.head)} stale approval, review re-requested (${data.outcome ?? 'unknown'})`;
    case 'blocked.declared':
      return `${data.item ?? 'item'} waits on ${Array.isArray(data.blockers) ? data.blockers.join(', ') : '?'}`;
    case 'blocked.woken':
      return `${data.item ?? 'item'} ${data.outcome === 'unreachable' ? 'needs you — agent unreachable' : `woke ${data.agentId ?? 'the work agent'}`}`;
    case 'strike.landed':
      return `worktree ${data.worktreeRemoved ? 'removed' : 'kept'}, branch ${data.branchDeleted ? 'deleted' : 'kept'}`;
    case 'handoff.requested':
      return `work agent start requested; resumed after ${typeof data.nextRetryAt === 'string' ? data.nextRetryAt : '?'} if it never answers`;
    case 'handoff.deferred':
    case 'handoff.retried':
      return `attempt ${data.attempt ?? 0}: ${data.skipReason ?? data.reason ?? 'refused'}`;
    case 'handoff.started':
      return `${data.agentId ?? 'work agent'} on attempt ${data.attempt ?? '?'}`;
    case 'handoff.abandoned':
      return `${data.outcome ?? 'abandoned'}${typeof data.reason === 'string' ? ` — ${data.reason}` : typeof data.error === 'string' ? ` — ${data.error}` : ''}`;
    case 'workspace.adopted':
      return `PR #${data.prNumber ?? '?'} at ${shortSha(data.headSha)}`;
    case 'workspace.adoption-failed':
      return `${data.reason ?? 'failed'}${typeof data.detail === 'string' ? ` — ${data.detail}` : ''}`;
    case 'workspace.synced-to-pr-head':
      return `${data.repo ? `${data.repo}: ` : ''}${shortSha(data.from)} → PR head ${shortSha(data.to)} (${data.mode ?? 'moved'})`;
    default:
      return '';
  }
}

function journalClock(at: string): string {
  const when = new Date(at);
  return Number.isNaN(when.getTime()) ? '--:--:--' : when.toTimeString().slice(0, 8);
}

/** How many review routes the compact view shows, newest last. */
const REVIEW_ROUTE_LINES = 3;

/** PAN-7867: the recorded review routes of an issue, or null when they cannot be read. Needs no workspace. */
function readReviewRoutes(issueId: string): ReviewRouteView[] | null {
  try {
    return listReviewRoutes(issueId);
  } catch {
    return null;
  }
}

function printReviewRoutes(routes: readonly ReviewRouteView[] | null): void {
  if (!routes) {
    console.log(`  ${chalk.dim('review routes:')} could not be read`);
    return;
  }
  if (routes.length === 0) return;
  console.log(chalk.dim('  review routes:'));
  for (const view of routes.slice(-REVIEW_ROUTE_LINES)) {
    const { decision, outcome } = describeReviewRoute(view);
    const when = new Date(view.decidedAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    console.log(`    ${chalk.dim(when)}  ${decision}`);
    if (outcome) console.log(`    ${' '.repeat(when.length)}  ${outcome}`);
  }
  console.log('');
}

/**
 * PAN-4210: a deferred hand-off retry only ever runs from `runDeaconLite()`,
 * which returns immediately while `deacon.globally_paused` is true — so a
 * pending deferral silently never retries while the Deacon is frozen. Says so
 * when the journal's last hand-off entry is still pending and the freeze is on.
 */
export function pendingHandoffHold(
  journal: readonly PipelineJournalEntry[],
  deaconPaused: boolean,
  issueId: string,
): string | null {
  if (!deaconPaused) return null;
  const lastHandoff = [...journal].reverse().find((entry) => entry.type.startsWith('handoff.'));
  if (!lastHandoff) return null;
  if (lastHandoff.type === 'handoff.requested') {
    // The first start request may still be running; only its automatic retry is held.
    return 'Work-agent start was requested. If it never answers, its automatic retry is held while the Deacon is frozen; unfreeze the Deacon to keep that retry.';
  }
  if (lastHandoff.type !== 'handoff.deferred' && lastHandoff.type !== 'handoff.retried') return null;
  return `Deferred work-agent start is held: the Deacon is frozen. Unfreeze it or run pan start ${issueId}.`;
}

export async function showCommand(id: string, options: ShowOptions = {}): Promise<void> {
  const { cv, context, health, json } = options;

  // Normalize input: accept bare numbers (1148), prefixed issue IDs (PAN-1148),
  // and prefixed agent IDs (agent-pan-1148). Bare numbers are resolved by probing
  // ~/.overdeck/agents/ for a unique state dir, since the CLI doesn't otherwise
  // know which project a bare number belongs to.
  const resolved = resolveBareNumericId(id);
  if (!resolved) {
    console.error(chalk.red(`Could not resolve issue ID "${id}"`));
    console.error(chalk.dim(
      'Pass a fully-qualified ID like "PAN-1148", or ensure the agent state dir exists at ~/.overdeck/agents/agent-<prefix>-<num>/',
    ));
    return;
  }
  const normalizedId = resolved.toLowerCase();
  const issueId = resolved;
  const agentId = `agent-${normalizedId}`;

  // Scoped views delegate to the full sub-commands
  if (cv) return cvCommand(issueId, { json });
  if (context) return contextCommand('state', agentId, undefined, { json });
  if (health) {
    return (getAgentState(agentId) || getAgentRuntimeStateSync(agentId))
      ? healthCommand('ping', issueId, { json })
      : printNoWorkAgentHealth(issueId, agentId, `planning-${normalizedId}`, json);
  }

  const issueState = await getDerivedIssueState(issueId);
  const runtimeState = getAgentRuntimeStateSync(agentId);
  const agentState = getAgentState(agentId);
  const hasAgent = Boolean(agentState || runtimeState);

  // PAN-3917 (W12): `pingAgent` asks tmux directly — `sessionExists` — so on a
  // Herdr host it calls every healthy agent dead (and writes that verdict to
  // health.json). The backend-aware oracle answers instead there; tmux hosts
  // keep the full health classifier, thresholds and all.
  const backend = await hostTerminalBackendName();
  const healthData = hasAgent && backend === 'tmux'
    ? await Effect.runPromise(
      pingAgent(agentId).pipe(Effect.catch(() => Effect.succeed(null))),
    )
    : null;
  const liveness = hasAgent && backend !== 'tmux'
    ? await isAlive(agentId).catch((): LivenessVerdict => ({ alive: false, reason: 'runtime-indeterminate' }))
    : null;
  const cvData = deriveCvOutcome(readAgentCV(agentId), issueId, issueState);

  // What Overdeck DID, from the workspace's append-only journal. No forge call
  // is added: this is a local file read, and the derived `state` above still
  // wins wherever the two disagree.
  const workspacePath = getReviewWorkspacePath(issueId);
  const journal = workspacePath ? readPipelineJournal(issueRecordsFolder(issueId, workspacePath)) : [];
  const reviewRoutes = readReviewRoutes(issueId);

  if (json) {
    console.log(JSON.stringify({
      issueId,
      agentId,
      state: issueState.state,
      attention: issueState.attention ?? null,
      prOutsidePipeline: issueState.prOutsidePipeline ?? null,
      operatorPush: issueState.operatorPush ?? null,
      pr: issueState.pr,
      mergedSlice: issueState.mergedSlice ?? null,
      ticket: issueState.ticket ?? null,
      branch: issueState.branch,
      health: healthData,
      liveness: liveness ? { backend, ...liveness } : null,
      cv: cvData,
      journal,
      reviewRoutes,
      effort: agentState?.effort ?? null,
      effortSource: agentState?.effortSource ?? null,
    }, null, 2));
    return;
  }

  console.log('');
  console.log(chalk.bold.cyan(issueId));

  // Derived state — nothing here is stored; it is read from the tracker, the
  // pull request, git, and agent liveness every time (FR-6).
  console.log(`  ${chalk.dim('state')}    ${chalk.cyan(issueState.state)}`);
  // PAN-5279: an open epic's merged PR is one slice, not the epic landing.
  if (issueState.mergedSlice) console.log(`  ${chalk.dim('slice')}    #${issueState.mergedSlice.number} merged — more slices to land`);
  if (issueState.attention) {
    console.log(`  ${chalk.dim('needs')}    ${chalk.yellow(issueState.attention)}`);
    if (issueState.prOutsidePipeline) console.log(`  ${chalk.dim('fix')}      ${issueState.prOutsidePipeline.fix}`);
  }
  // PAN-7128: push_policy is operator; what waits for the operator's push.
  if (issueState.operatorPush) {
    console.log(`  ${chalk.dim('push')}     ${issueState.operatorPush.status}`);
    for (const line of issueState.operatorPush.fix.split('\n')) console.log(`  ${chalk.dim('fix')}      ${line}`);
    for (const repo of issueState.operatorPush.repos) {
      for (const commit of repo.commits) console.log(`           ${repo.branch}  ${commit.sha.slice(0, 8)} ${commit.subject}`);
    }
  }
  // PAN-7108: a merged, kept ticket's own status — Overdeck never wrote it.
  if (issueState.ticket) {
    const trackerLabel = { jira: 'Jira', linear: 'Linear', rally: 'Rally' }[issueState.ticket.tracker];
    console.log(`  Ticket: ${issueState.ticket.status ?? 'status unknown'} in ${trackerLabel} (status owned by the tracker)`);
    if (issueState.ticket.closedOut) console.log(`  Closed out in Overdeck`);
  }

  // What Overdeck DID — the last few journal entries, newest last. This is a
  // log of actions, not a status: where it disagrees with `state` above, the
  // PR wins and the journal is simply stale.
  const recentJournal = journal.slice(-JOURNAL_LINES);
  if (recentJournal.length > 0) {
    console.log('');
    console.log(chalk.dim('  pipeline:'));
    for (const entry of recentJournal) {
      const summary = summarizePipelineEntry(entry);
      console.log(`    ${chalk.dim(journalClock(entry.at))}  ${entry.type.padEnd(21)} ${chalk.dim(summary)}`);
    }
    console.log('');
  }
  printReviewRoutes(reviewRoutes);

  // PAN-4210: a pending deferred hand-off silently never retries while the
  // Deacon is frozen — say so. An unreadable pause flag reads as unpaused.
  let deaconPaused = false;
  try {
    deaconPaused = isDeaconGloballyPaused();
  } catch { /* treat as unpaused */ }
  const handoffHold = pendingHandoffHold(journal, deaconPaused, issueId);
  if (handoffHold) {
    console.log(`  ${chalk.yellow(handoffHold)}`);
  }

  // Health line
  if (healthData) {
    const statusText = healthData.status;
    const statusColor = statusText === 'healthy'
      ? chalk.green
      : statusText === 'warning'
        ? chalk.yellow
        : statusText === 'stopped'
          ? chalk.gray
          : chalk.red;
    const activityAt = healthData.lastActivity ?? runtimeState?.lastActivity;
    const activityText = activityAt ? relativeTime(activityAt) : 'unknown';
    const extras: string[] = [`last activity ${activityText}`];
    if (runtimeState?.state === 'waiting-on-human') {
      extras.push('waiting on human');
    }
    console.log(`  ${chalk.dim('health')}   ${statusColor(statusText)}  ${chalk.dim('·')} ${extras.join(` ${chalk.dim('·')} `)}`);
  } else if (liveness) {
    const { status, detail } = describeLiveness(liveness, agentState?.status, runtimeState?.state);
    const statusColor = status === 'alive'
      ? chalk.green
      : status === 'stopped'
        ? chalk.gray
        : status === 'unknown'
          ? chalk.yellow
          : chalk.red;
    const activityMs = getAgentEffectiveLastActivityMs(agentId);
    const activityText = activityMs !== null ? relativeTime(new Date(activityMs).toISOString()) : 'unknown';
    const extras = [`${backend}: ${detail}`, `last activity ${activityText}`];
    console.log(`  ${chalk.dim('health')}   ${statusColor(status)}  ${chalk.dim('·')} ${extras.join(` ${chalk.dim('·')} `)}`);
  } else {
    console.log(`  ${chalk.dim('health')}   ${chalk.dim('(no agent state)')}`);
  }

  if (agentState?.effort) {
    console.log(`  ${chalk.dim('effort')}   ${agentState.effort}${agentState.effortSource ? chalk.dim(` (${agentState.effortSource})`) : ''}`);
  }

  // CV line (stats summary)
  const stats = cvData?.stats;
  if (stats && stats.totalIssues > 0) {
    const successPct = (stats.successRate * 100).toFixed(0);
    const avg = stats.avgDuration > 0 ? `${stats.avgDuration}m avg` : '—';
    const completedCount = stats.successCount + stats.failureCount + stats.abandonedCount;
    const inProgressCount = Math.max(0, stats.totalIssues - completedCount);
    const countsLabel = inProgressCount > 0
      ? `${stats.totalIssues} total (${completedCount} done, ${inProgressCount} active)`
      : `${stats.totalIssues} total`;
    console.log(`  ${chalk.dim('cv    ')}   ${countsLabel}  ${chalk.dim('·')} ${successPct}% success  ${chalk.dim('·')} ${avg}`);
  } else {
    console.log(`  ${chalk.dim('cv    ')}   ${chalk.dim('(no work history)')}`);
  }

  // Recent CV entries (up to 3)
  const recent = cvData?.recentWork?.slice(-3).reverse() ?? [];
  if (recent.length > 0) {
    console.log('');
    console.log(chalk.dim('  recent:'));
    for (const entry of recent) {
      const outcome = entry.outcome ?? 'unknown';
      const outcomeColor = outcome === 'success'
        ? chalk.green
        : outcome === 'failed' || outcome === 'abandoned'
          ? chalk.red
          : chalk.dim;
      const label = (entry.issueId ?? '(unknown)').slice(0, 60);
      // A derived outcome has no completion time; say when the work started.
      const when = outcome === 'in_progress' || !entry.completedAt
        ? `${relativeTime(entry.startedAt)} started`
        : relativeTime(entry.completedAt);
      console.log(`    ${outcomeColor(outcome.padEnd(11))} ${chalk.dim(when.padEnd(18))} ${label}`);
    }
  }

  console.log('');
  console.log(chalk.dim('  use --cv, --health, or --context for full detail'));
  console.log('');
}
