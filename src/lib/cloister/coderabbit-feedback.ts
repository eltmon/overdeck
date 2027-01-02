/**
 * PAN-4773: route a CodeRabbit review's findings to the issue's work agent.
 *
 * PAN-6464: hold threads in the journal during verification and review.
 * On an approved head ask a live agent for replies only. Otherwise deliver
 * rework and raise Needs-you if no agent accepts it. All three stages keep
 * the threads for post-merge follow-up (PAN-5218).
 *
 * - The trigger is the `pull_request_review` webhook for a CodeRabbit review
 *   on a `feature/` head (`webhook-handlers.ts`). A review with no inline
 *   threads routes nothing.
 * - One delivery per review: the key is the review id, checked against the
 *   journal (`feedback.delivered`, kind `coderabbit`) and against relays still
 *   running in this process, since GitHub can deliver one event twice.
 *
 * Nothing here touches merge readiness, and no merge gate reads it.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { getAgentState } from '../agents/agent-state-read.js';
import { messageAgent, type MessageDeliveryOutcome } from '../agents/messaging.js';
import { runGh } from '../github-quota/run-gh.js';
import { withGitHubEvent } from '../github-quota/event.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import { splitProjectOf } from '../projects/issues-repo.js';
import { advisoryCandidates, advisoryDeliveryData } from './advisory-followup-settlement.js';
import { COMMENTS_MAX_BUFFER, fetchCodeRabbitReviewThreads, type CodeRabbitThread, type GhRunner } from './coderabbit-ingestion.js';
import { feedbackAlreadyDelivered, recordFeedbackDelivered, recordFeedbackUndelivered, recordFeedbackWaiting } from './feedback-delivery-record.js';
import {
  resolveIssueFeedbackTarget,
  surfaceIssueFeedbackNeedsYou,
  type IssueFeedbackTarget,
} from './feedback-target.js';
import { writeFeedbackFile, type WriteFeedbackResult } from './feedback-writer.js';
import { appendPipelineEntry, pipelineRunInFlight, tryReadPipelineJournal, type PipelineJournalEntry } from './pipeline-journal.js';

export type CodeRabbitRelayStage = 'approved' | 'held' | 'rework';
type DeliveryStage = Exclude<CodeRabbitRelayStage, 'held'>;

export const CODERABBIT_LOGIN = 'coderabbitai[bot]';
const SOURCE = 'coderabbit-feedback';

export interface CodeRabbitReviewEvent {
  issueId: string;
  /** owner/name */
  repo: string;
  prNumber: number;
  reviewId: number;
  headRef: string;
  headSha?: string;
}

export type CodeRabbitRelayOutcome =
  | { kind: 'skipped'; reason: string }
  | { kind: 'no-findings' }
  | { kind: 'held'; threads: number }
  | { kind: 'undelivered'; reason: string; threads: number }
  | { kind: 'waiting'; reason: string; threads: number; feedbackPath: string }
  | { kind: 'already-delivered' }
  | { kind: 'delivered'; agentId: string; threads: number; feedbackPath: string }
  | { kind: 'needs-you'; reason: string; threads: number; feedbackPath?: string };

export interface CodeRabbitFeedbackDeps {
  workspacePathFor?: (issueId: string) => string | null;
  fetchThreads?: (repo: string, prNumber: number, reviewId: number) => Promise<CodeRabbitThread[]>;
  writeFeedback?: typeof writeFeedbackFile;
  alreadyDelivered?: (workspacePath: string, dedupKey: string) => boolean;
  recordDelivered?: typeof recordFeedbackDelivered;
  recordUndelivered?: typeof recordFeedbackUndelivered;
  readJournal?: typeof tryReadPipelineJournal;
  appendEntry?: typeof appendPipelineEntry;
  approvedAtHead?: (issueId: string) => Promise<boolean | undefined>;
  reviewDispatchedAt?: (issueId: string, workspacePath: string) => string | undefined;
  resolveTarget?: (issueId: string, stage: DeliveryStage) => Promise<IssueFeedbackTarget>;
  deliver?: (agentId: string, message: string, dedupKey: string, stage: DeliveryStage) => Promise<MessageDeliveryOutcome>;
  surfaceNeedsYou?: (issueId: string, reason: string, details: Record<string, unknown>) => Promise<void>;
  log?: (line: string) => void;
}

const inFlight = new Map<string, Promise<CodeRabbitRelayOutcome>>();

/** Test hook: forget relays still running in this process. */
export function __resetCodeRabbitRelaysForTests(): void {
  inFlight.clear();
}

const ghRunner: GhRunner = async (args, pick) => (await runGh(args, { caller: 'review', timeout: 20_000, maxBuffer: COMMENTS_MAX_BUFFER, pick })).stdout;

function defaultWorkspacePathFor(issueId: string): string | null {
  const project = resolveProjectFromIssueSync(issueId);
  if (!project) return null;
  const path = join(project.projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);
  return existsSync(path) ? path : null;
}

/** Keyed delivery; a transport that cannot enforce the key gets one unkeyed retry (`conflict-repair.ts`). */
async function defaultDeliver(agentId: string, message: string, dedupKey: string, stage: DeliveryStage): Promise<MessageDeliveryOutcome> {
  try {
    return await messageAgent(agentId, message, SOURCE, { owesRework: stage === 'rework', feedbackRedelivery: true, dedupKey });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (!reason.includes('cannot enforce a dedup key')) throw err;
    return messageAgent(agentId, message, SOURCE, { owesRework: stage === 'rework', feedbackRedelivery: true });
  }
}

export function codeRabbitDedupKey(issueId: string, reviewId: number): string {
  return `coderabbit-feedback:${issueId.toLowerCase()}:${reviewId}`;
}

function threadLine(thread: CodeRabbitThread): string {
  const location = thread.path ? `${thread.path}${thread.line != null ? `:${thread.line}` : ''}` : 'general';
  const severity = thread.severity ? ` [${thread.severity}]` : '';
  return `- Thread ${thread.id} · ${location}${severity}: ${thread.title}${thread.url ? `\n  ${thread.url}` : ''}`;
}

/** The feedback file body: every thread, then what to do with each. */
export function buildCodeRabbitFeedbackBody(event: CodeRabbitReviewEvent, threads: readonly CodeRabbitThread[], stage: DeliveryStage = 'rework'): string {
  const id = event.issueId.toUpperCase();
  const header = [
    `# CodeRabbit findings for ${id} (PR #${event.prNumber})`,
    '',
    `CodeRabbit posted ${threads.length} inline finding(s). CodeRabbit is advisory.`,
    '',
    ...threads.map(threadLine),
    '',
    '## What to do',
    '',
  ];
  // PAN-8090: the agent of a private ticket writes nothing on the pull request.
  const isPrivate = splitProjectOf(id) !== null;
  const reject = isPrivate ? 'tell the operator your reason:' : 'reply on its thread with your reason:';
  const reply = isPrivate
    ? `   \`pan ask ${id} "CodeRabbit thread <thread id>: <reason>"\``
    : `   \`gh api repos/${event.repo}/pulls/${event.prNumber}/comments/<thread id>/replies -f body="<reason>"\``;
  const request = `\`pan review request ${id} -m "CodeRabbit <thread ids>: <what you changed>"\``;
  if (stage === 'approved') {
    return [
      ...header,
      `PR #${event.prNumber} is approved. Do not push: a push discards the approval and starts verification, CI and review again.`,
      '',
      '1. Read each thread.',
      `2. If you reject a finding, or it is right but too small to matter, ${reject}`,
      reply,
      '3. If a finding is right and worth fixing, leave its thread unanswered. After the merge Overdeck files a follow-up issue',
      '   for every unanswered thread.',
      '4. One exception: merging as it is would break users, lose data or open a security hole. Then fix it, commit, push, and run',
      `   ${request}.`,
    ].join('\n');
  }
  return [
    ...header,
    '1. Read each thread (open its link, or the code at the path and line).',
    '2. If you agree with a finding, fix it.',
    `3. If you reject a finding, ${reject}`,
    reply,
    `4. If you changed code: run the quality gates on what you touched, commit, push, then run ${request}.`,
    '   If you only replied, you are done.',
    '   Do this before your next `pan review request`. Once verification or review is running on your head, do not push: a push discards that run.',
    `5. If PR #${event.prNumber} has already merged when you read this, stop: after the merge Overdeck files a follow-up issue`,
    '   for every thread with no reply, no later commit to its file, and no re-review request naming its thread id.',
  ].join('\n');
}

/** Route one CodeRabbit review's inline findings to the work agent. Never throws. */
export function relayCodeRabbitReview(
  event: CodeRabbitReviewEvent,
  deps: CodeRabbitFeedbackDeps = {},
): Promise<CodeRabbitRelayOutcome> {
  const key = codeRabbitDedupKey(event.issueId, event.reviewId);
  const running = inFlight.get(key);
  if (running) return running.then(() => ({ kind: 'already-delivered' as const }));
  const issueId = event.issueId.toUpperCase();
  const run = withGitHubEvent('review-remarks', issueId, () => runRelay({ ...event, issueId }, key, deps))
    .catch((err): CodeRabbitRelayOutcome => {
      const reason = err instanceof Error ? err.message : String(err);
      (deps.log ?? console.warn)(`[${SOURCE}] ${event.issueId}: relay of review ${event.reviewId} failed: ${reason}`);
      return { kind: 'skipped', reason };
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

async function readApproval(issueId: string): Promise<boolean | undefined> {
  const { getPrFacts, forgeApprovalAtHead } = await import('./pr-facts.js');
  const facts = await getPrFacts(issueId, {}, { fresh: true });
  return facts.approvedAtHead === true ? true : forgeApprovalAtHead(facts);
}

function reviewDispatchedAt(issueId: string, workspacePath: string): string | undefined {
  const reviewer = getAgentState(`agent-${issueId.toLowerCase()}-review`);
  return reviewer?.workspace === workspacePath ? reviewer.reviewDispatchedAt : undefined;
}

export function runActive(
  issueId: string, workspacePath: string, entries: readonly PipelineJournalEntry[], deps: CodeRabbitFeedbackDeps,
): boolean {
  try {
    return pipelineRunInFlight(entries, (deps.reviewDispatchedAt ?? reviewDispatchedAt)(issueId, workspacePath));
  } catch {
    return true; // An unreadable reviewer state is not evidence of an ended run.
  }
}

/** A negative answer only applies to the pipeline state we asked about. */
export async function approvalAtHead(issueId: string, deps: CodeRabbitFeedbackDeps): Promise<boolean | undefined> {
  try {
    return await (deps.approvedAtHead ?? readApproval)(issueId);
  } catch {
    return undefined;
  }
}

function journalApproves(entries: readonly PipelineJournalEntry[], headSha?: string): boolean {
  const verdict = entries.findLast(entry => entry.type === 'review.verdict')?.data;
  const sha = verdict?.headSha;
  return verdict?.verdict === 'APPROVED' && typeof sha === 'string' && sha.length >= 7 && !!headSha?.startsWith(sha);
}

async function holdReview(
  event: CodeRabbitReviewEvent, threads: readonly CodeRabbitThread[], dedupKey: string,
  workspacePath: string, deps: CodeRabbitFeedbackDeps, reason: string,
): Promise<CodeRabbitRelayOutcome> {
  const { issueId } = event;
  const details = reviewDetails(event, threads);
  const read = deps.readJournal ?? tryReadPipelineJournal;
  const saved = () => {
    const latest = advisoryCandidates(read(workspacePath) ?? []).find(entry => entry.data?.dedupKey === dedupKey);
    if (latest?.type !== 'feedback.held') return false;
    const data = advisoryDeliveryData(latest);
    return data?.reviewId === event.reviewId && data.threads.length === threads.length
      && threads.every((thread, index) => data.threads[index]?.id === thread.id);
  };
  try {
    if (saved()) return { kind: 'held', threads: threads.length };
    (deps.appendEntry ?? appendPipelineEntry)(workspacePath, {
      type: 'feedback.held', issueId, source: SOURCE, data: { kind: 'coderabbit', dedupKey, reason, ...details },
    });
    // appendPipelineEntry returns the stamped event even if persistence failed.
    if (saved()) return { kind: 'held', threads: threads.length };
  } catch (err) {
    (deps.log ?? console.warn)(`[${SOURCE}] ${issueId}: could not save review ${event.reviewId}: ${String(err)}`);
  }
  const failure = `Could not save ${threads.length} CodeRabbit finding(s) for later delivery. Do not push. `
    + `Check the review after the run ends: ${details.reviewUrl}`;
  await (deps.surfaceNeedsYou ?? surfaceIssueFeedbackNeedsYou)(issueId, failure, { specialist: 'coderabbit', dedupKey, ...details });
  return { kind: 'needs-you', reason: failure, threads: threads.length };
}

async function runRelay(event: CodeRabbitReviewEvent, dedupKey: string, deps: CodeRabbitFeedbackDeps): Promise<CodeRabbitRelayOutcome> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const { issueId } = event;
  const skip = (reason: string): CodeRabbitRelayOutcome => {
    log(`[${SOURCE}] ${issueId}: review ${event.reviewId} not routed: ${reason}`);
    return { kind: 'skipped', reason };
  };

  if (!event.headRef.toLowerCase().startsWith('feature/')) return skip(`${event.headRef} is not a pipeline branch`);
  const workspacePath = (deps.workspacePathFor ?? defaultWorkspacePathFor)(issueId);
  if (!workspacePath) return skip('the issue has no pipeline workspace');
  if ((deps.alreadyDelivered ?? feedbackAlreadyDelivered)(workspacePath, dedupKey)) return { kind: 'already-delivered' };

  const fetchThreads = deps.fetchThreads ?? ((repo, pr, review) => fetchCodeRabbitReviewThreads(repo, pr, review, ghRunner));
  const threads = await fetchThreads(event.repo, event.prNumber, event.reviewId);
  if (threads.length === 0) {
    log(`[${SOURCE}] ${issueId}: review ${event.reviewId} has no inline findings; nothing routed`);
    return { kind: 'no-findings' };
  }

  const read = deps.readJournal ?? tryReadPipelineJournal;
  const before = read(workspacePath)?.length;
  const approved = await approvalAtHead(issueId, deps);
  const entries = read(workspacePath);
  if (entries?.some(entry => entry.type === 'feedback.delivered' && entry.data?.dedupKey === dedupKey)) {
    return { kind: 'already-delivered' };
  }
  if (!entries || entries.length !== before || entries.some(entry => entry.type === 'merge.completed')) {
    return holdReview(event, threads, dedupKey, workspacePath, deps, 'pipeline changed or could not be verified during approval lookup');
  }
  if (approved === true || (approved === undefined && journalApproves(entries, event.headSha))) {
    return deliverCodeRabbitThreads(event, threads, 'approved', dedupKey, workspacePath, deps);
  }
  if (approved === undefined || runActive(issueId, workspacePath, entries, deps)) {
    return holdReview(event, threads, dedupKey, workspacePath, deps,
      approved === undefined ? 'approval could not be verified' : 'held while verification or review was running');
  }
  return deliverCodeRabbitThreads(event, threads, 'rework', dedupKey, workspacePath, deps);
}

function reviewDetails(event: CodeRabbitReviewEvent, threads: readonly CodeRabbitThread[]) {
  return {
    repo: event.repo, prNumber: event.prNumber, reviewId: event.reviewId,
    reviewUrl: `https://github.com/${event.repo}/pull/${event.prNumber}#pullrequestreview-${event.reviewId}`,
    threads: threads.map(({ id, path, line, severity, title, url }) => ({ id, path, line, severity, title, url })),
  };
}

export async function deliverCodeRabbitThreads(
  event: CodeRabbitReviewEvent, threads: readonly CodeRabbitThread[], stage: DeliveryStage,
  dedupKey: string, workspacePath: string, deps: CodeRabbitFeedbackDeps,
): Promise<CodeRabbitRelayOutcome> {
  const { issueId } = event;
  const log = deps.log ?? console.log;
  const details = { ...reviewDetails(event, threads), stage };
  // Writing the file and resolving a live target can both span a new dispatch.
  const read = deps.readJournal ?? tryReadPipelineJournal;
  const before = stage === 'rework' ? read(workspacePath)?.length : undefined;
  const reworkChanged = () => {
    if (stage !== 'rework') return false;
    const entries = read(workspacePath);
    return !entries || entries.length !== before || runActive(issueId, workspacePath, entries, deps);
  };
  const undelivered = async (reason: string, feedbackPath?: string): Promise<CodeRabbitRelayOutcome> => {
    (deps.recordUndelivered ?? recordFeedbackUndelivered)(workspacePath, {
      issueId, kind: 'coderabbit', dedupKey, reason, source: SOURCE, details: { ...details, ...(feedbackPath && stage !== 'approved' ? { feedbackPath } : {}) },
    });
    if (stage === 'approved') return { kind: 'undelivered', reason, threads: threads.length };
    // PAN-7274: the entry is what raises Needs-you (undelivered-feedback-patrol.ts).
    return { kind: 'needs-you', reason, threads: threads.length, ...(feedbackPath ? { feedbackPath } : {}) };
  };

  const file: WriteFeedbackResult = await (deps.writeFeedback ?? writeFeedbackFile)({
    issueId,
    workspacePath,
    specialist: 'coderabbit',
    outcome: 'findings',
    summary: `CodeRabbit: ${threads.length} finding(s) on PR #${event.prNumber}`,
    markdownBody: buildCodeRabbitFeedbackBody(event, threads, stage),
  });
  if (reworkChanged()) return holdReview(event, threads, dedupKey, workspacePath, deps, 'pipeline changed while writing feedback');
  if (!file.success || !file.filePath) {
    return undelivered(`CodeRabbit posted ${threads.length} finding(s) on PR #${event.prNumber}, and the feedback file could not be written: ${file.error ?? 'unknown error'}`);
  }

  const target = deps.resolveTarget
    ? await deps.resolveTarget(issueId, stage)
    : await resolveIssueFeedbackTarget(issueId, stage === 'approved' ? { revivePipelinePausedAgent: async () => false } : undefined);
  if (reworkChanged()) return holdReview(event, threads, dedupKey, workspacePath, deps, 'pipeline changed during target selection');

  const header = `CODERABBIT FINDINGS for ${issueId}: ${threads.length} inline finding(s) on PR #${event.prNumber}`;
  const fileNotice = `\n\nMUST READ: ${file.filePath}\n\n`;
  const message = stage === 'approved'
    ? `${header}, which is already approved.${fileNotice}`
      + `Do not push. ${splitProjectOf(issueId) ? 'Tell the operator with pan ask why you reject a thread' : 'Reply on the threads you reject'}. ` + 'Leave a thread unanswered if it deserves a follow-up issue.'
    : `${header}.${fileNotice}`
      + `Fix each finding you agree with. For each one you reject, ${splitProjectOf(issueId) ? 'tell the operator' : 'reply on its PR thread with'} your reason (the file has the command). `
      + `If you changed code, commit, push, and run pan review request ${issueId} -m "CodeRabbit <thread ids>: <what you changed>". `
      + 'Do not push while verification or review is running.';
  if ('waitsForMemory' in target && recordFeedbackWaiting(workspacePath, {
    issueId, kind: 'coderabbit', dedupKey, message, reason: target.reason, source: SOURCE, details: { ...details, feedbackPath: file.filePath },
  })) {
    return { kind: 'waiting', reason: target.reason, threads: threads.length, feedbackPath: file.filePath };
  }
  if (!('agentId' in target)) {
    return undelivered(`CodeRabbit posted ${threads.length} finding(s) on PR #${event.prNumber}, and no work agent can take them: ${target.reason}`, file.filePath);
  }
  let outcome: MessageDeliveryOutcome;
  try {
    outcome = await (deps.deliver ?? defaultDeliver)(target.agentId, message, dedupKey, stage);
  } catch (err) {
    return undelivered(`CodeRabbit findings could not reach ${target.agentId}: ${err instanceof Error ? err.message : String(err)}`, file.filePath);
  }
  if (!outcome.delivered) {
    return undelivered(`CodeRabbit findings could not reach ${target.agentId}: ${outcome.reason ?? 'delivery was not accepted'}`, file.filePath);
  }
  (deps.recordDelivered ?? recordFeedbackDelivered)(workspacePath, {
    issueId, kind: 'coderabbit', dedupKey, agentId: target.agentId, source: SOURCE, details,
  });
  log(`[${SOURCE}] ${issueId}: routed ${threads.length} CodeRabbit finding(s) from review ${event.reviewId} to ${target.agentId}`);
  return { kind: 'delivered', agentId: target.agentId, threads: threads.length, feedbackPath: file.filePath };
}

/**
 * The webhook's entry: relay a submitted CodeRabbit review, ignore anything
 * else. Returns null when the payload is not one.
 */
export function maybeRelayCodeRabbitReview(payload: {
  action?: string;
  repository?: { full_name?: string };
  pull_request?: { number: number; head: { ref: string; sha?: string } };
  review?: { id?: number; state?: string; user?: { login?: string } | null };
}, issueId: string): Promise<CodeRabbitRelayOutcome> | null {
  const { review, pull_request: pr, repository } = payload;
  if (payload.action !== 'submitted' || !review || !pr || !repository?.full_name) return null;
  if (review.user?.login !== CODERABBIT_LOGIN || typeof review.id !== 'number') return null;
  if ((review.state ?? '').toLowerCase() === 'dismissed') return null;
  return relayCodeRabbitReview({
    issueId,
    repo: repository.full_name,
    prNumber: pr.number,
    reviewId: review.id,
    headRef: pr.head.ref,
    headSha: pr.head.sha,
  });
}
