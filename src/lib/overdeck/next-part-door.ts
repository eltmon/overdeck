/**
 * The door of `pan plan next-part` (PAN-8466): from a merged part of a ticket to the plan of the next one.
 *
 * `requestNextPart` checks and records the request while the work agent still runs, so a refusal
 * costs nothing: the agent reads what to do next and goes on. Everything after the 202 answer is
 * `finish`. It runs on the server, because the command that asked dies with the pane of its caller.
 *
 * After the stop nobody else is left to act, so `finish` ends in one of three ways: the planner runs;
 * or the work agent is back with the reason; or, when that was already tried for this pull request,
 * one "needs you" entry says so.
 */
import { existsSync, lstatSync, renameSync } from 'node:fs';
import { join } from 'node:path';

import { Effect } from 'effect';

import { emitActivityEntry, type EmitActivityOptions } from '../activity-logger.js';
import { clearAgentPausedSync } from '../agents/agent-state.js';
import { getAgentDir, getAgentState } from '../agents/agent-state-read.js';
import { isAlive, isConfirmedDead, type LivenessVerdict } from '../agents/liveness.js';
import { planningHandoffStartedBy } from '../agents/provenance.js';
import { readLiveTrackerIssueState } from '../cloister/issue-closed.js';
import { appendPipelineEntry, readPipelineJournal } from '../cloister/pipeline-journal.js';
import { POST_MERGE_PAUSE_REASON } from '../cloister/post-merge-agent-release.js';
import { postMergeInFlight, resetPostMergeState } from '../cloister/post-merge-guard.js';
import type { SyncMainResult } from '../cloister/sync-main-workspace.js';
import { internalDashboardOrigin } from '../cloister/work-agent-start.js';
import { getInternalToken, INTERNAL_TOKEN_HEADER } from '../internal-token.js';
import { finishesIssue } from '../issue-pr-reference.js';
import { NEXT_PART_NOTES, partNotesPath, readNextPart, readRequestedParts, type NextPart } from '../planning/next-part.js';
import { issueStaysLocal } from '../projects/stays-local.js';
import { loadWorkspaceMetadata } from '../remote/workspace-metadata.js';
import { resolveGitHubPullRequestRepo } from '../tracker-utils.js';
import { readIssueMembersSync } from '../workspace-manager/issue-members.js';
import { readItemStatuses } from '../xbrief/continue-state.js';
import { continuePlanHomeForWorkspace, findPlanSync, readPlanSync } from '../xbrief/io.js';
import { choosePrForBranch, prFromGhRow } from './derived-issue-state.js';
import { getIssueWorkspacePath, resolveProjectForIssue } from './issue-projects.js';
import { readMergedPullRequestForBranch, readRepoPullRequestsNow } from './pr-listing.js';
import { fetchPullRequestByNumber } from './pull-requests.js';
import { removeCompletionMarker } from './workspace-hygiene.js';

export type NextPartRefusalCode =
  | 'not-this-agent' | 'not-supported' | 'issue-closed' | 'pr-unreadable' | 'part-not-merged' | 'ticket-finished'
  | 'merge-not-settled' | 'items-open' | 'planner-running' | 'paused' | 'main-conflict' | 'not-recorded';

export interface NextPartRefusal { error: string; code: NextPartRefusalCode }
export interface NextPartAccepted { part: number; mergedPart: number; mergedPr: number; message: string }

export interface NextPartAnswer {
  status: number;
  body: NextPartRefusal | NextPartAccepted;
  /** Only with 202: what the server does after the answer. Never rejects. */
  finish?: () => Promise<void>;
}

/** The pull request of the part, as the listing shows it: it holds no body. */
export interface PartPullRequest { number: number; url: string; merged: boolean; mergedAt?: string | null }

export interface PlannerStart { ok: boolean; reason?: string }

/** Every step outside this module, so that a test never stops a real agent or asks a forge. */
export interface NextPartDeps {
  /** Why this ticket has no next part here (D-11), or null. */
  unsupported(issueId: string, workspacePath: string | null): string | null;
  workspacePath(issueId: string): string | null;
  isIssueClosed(issueId: string): Promise<boolean>;
  /** Undefined when the forge did not answer, null when the branch has no open or merged pull request. */
  readPullRequest(issueId: string, branch: string): Promise<PartPullRequest | null | undefined>;
  /** Null when the body was not read. */
  readPullRequestBody(issueId: string, prNumber: number): Promise<string | null>;
  /** Whether this server still does what follows a merge: it pauses the agents and removes the stack. */
  postMergeRuns(issueId: string): boolean;
  /** The items of the plan with the recorded status of each, null for one without a record. */
  readPlanItems(issueId: string, workspacePath: string): Array<{ id: string; status: string | null }>;
  readAgent(agentId: string): { paused?: boolean; pausedReason?: string; startedBy?: string } | null;
  isAlive(agentId: string): Promise<LivenessVerdict>;
  syncMain(workspacePath: string, issueId: string): Promise<SyncMainResult>;
  stopAgent(agentId: string): Promise<unknown>;
  resetPostMergeState(issueId: string): void;
  startPlanner(issueId: string, startedBy: string): Promise<PlannerStart>;
  /** Clears the pause that the merge set, and no other one (D-5). */
  clearPostMergePause(agentId: string): void;
  clearSessionPointers(agentId: string): Promise<unknown>;
  removeCompletionMarkers(agentId: string): Promise<void>;
  resumeAgent(agentId: string, message: string): Promise<{ success: boolean; messageDelivered?: boolean; error?: string }>;
  emit(entry: EmitActivityOptions): void;
}

/** The waits before the second and the third start of the planner. */
const PLANNER_RETRY_WAITS_MS = [5_000, 30_000];

/** The sweep that finds a merge nobody reported runs every 5 minutes; after two of them no entry will come. */
const MERGE_ENTRY_WAIT_MS = 10 * 60_000;
/** How far the clock of this computer may be behind the one of GitHub. */
const CLOCK_SKEW_MS = 60_000;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

// ─── the outside steps ───────────────────────────────────────────────────────

function unsupportedReason(issueId: string, workspacePath: string | null): string | null {
  if (loadWorkspaceMetadata(issueId)?.location === 'remote') return 'its workspace is on a remote machine';
  if (issueStaysLocal(issueId)) return 'its project stays on this computer and has no pull requests';
  let members: number;
  try {
    members = readIssueMembersSync(issueId)?.members.length ?? 0;
  } catch (error) {
    return errorText(error);
  }
  if (members > 1) return 'it spans several projects';
  if (members === 1) return 'its pull request is not on the branch of its own workspace';
  const workspace = resolveProjectForIssue(issueId)?.workspace;
  if (workspace?.type === 'polyrepo' || (workspace?.repos?.length ?? 0) > 1) return 'its project has several repositories';
  if (!resolveGitHubPullRequestRepo(issueId)) return 'its project has no GitHub repository';
  if (!workspacePath || !existsSync(workspacePath)) return 'it has no workspace on this computer';
  return null;
}

async function readPartPullRequest(issueId: string, branch: string): Promise<PartPullRequest | null | undefined> {
  const projectPath = resolveProjectForIssue(issueId)?.path;
  if (!projectPath) return undefined;
  const rows = await readRepoPullRequestsNow(projectPath);
  if (!rows) return undefined;
  const listed = choosePrForBranch(rows, branch);
  if (listed) return { ...listed, mergedAt: rows.find(({ number }) => number === listed.number)?.mergedAt };
  const older = await readMergedPullRequestForBranch(projectPath, branch);
  const pr = older ? prFromGhRow(older) : null;
  return pr ? { ...pr, mergedAt: older?.mergedAt } : null;
}

async function readPartPullRequestBody(issueId: string, prNumber: number): Promise<string | null> {
  const repo = resolveGitHubPullRequestRepo(issueId);
  if (!repo) return null;
  const { pr } = await fetchPullRequestByNumber(issueId, `${repo.owner}/${repo.repo}`, prNumber);
  return typeof pr?.body === 'string' ? pr.body : null;
}

/** In the spec itself every item stays `pending`; the continue file holds what became of it. */
function readPlanItems(issueId: string, workspacePath: string): Array<{ id: string; status: string | null }> {
  const planPath = findPlanSync(workspacePath);
  if (!planPath) return [];
  const statuses = readItemStatuses(continuePlanHomeForWorkspace(workspacePath, issueId), issueId);
  return (readPlanSync(planPath).plan.items ?? []).map(({ id }) => ({ id, status: statuses[id] ?? null }));
}

/**
 * Starts the planner through its own route (D-7). The route answers with an event stream, and only
 * its `complete` event says that the planner runs.
 */
export async function startPlannerThroughRoute(
  issueId: string,
  startedBy: string,
  { origin = internalDashboardOrigin(), fetchImpl = fetch }: { origin?: string; fetchImpl?: typeof fetch } = {},
): Promise<PlannerStart> {
  const token = getInternalToken();
  const response = await fetchImpl(new URL(`/api/issues/${issueId}/start-planning`, origin), {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, ...(token ? { [INTERNAL_TOKEN_HEADER]: token } : {}) },
    body: JSON.stringify({ auto: true, autoStart: true, startedBy }),
  });
  const text = await response.text();
  if (!response.ok || !(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    let error: unknown;
    try { error = (JSON.parse(text) as { error?: unknown }).error; } catch { /* no JSON: the status says it */ }
    return { ok: false, reason: typeof error === 'string' ? error : `the planner start answered HTTP ${response.status}` };
  }
  let failure = 'the planner start ended without an answer';
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    let event: { type?: unknown; error?: unknown };
    try { event = JSON.parse(line.slice('data: '.length)) as typeof event; } catch { continue; }
    if (event.type === 'complete') return { ok: true };
    if (event.type === 'error' && typeof event.error === 'string') failure = event.error;
  }
  return { ok: false, reason: failure };
}

const DEFAULT_DEPS: NextPartDeps = {
  unsupported: unsupportedReason,
  workspacePath: getIssueWorkspacePath,
  // No clear answer is not "closed": the start of the planner reads the ticket itself.
  isIssueClosed: async (issueId) => (await readLiveTrackerIssueState(issueId).catch(() => 'open')) === 'closed',
  readPullRequest: readPartPullRequest,
  readPullRequestBody: readPartPullRequestBody,
  postMergeRuns: (issueId) => [issueId, issueId.toLowerCase()].some((id) => postMergeInFlight.has(id)),
  readPlanItems,
  readAgent: getAgentState,
  isAlive: (agentId) => isAlive(agentId),
  syncMain: async (workspacePath, issueId) => (await import('../cloister/merge-agent.js')).syncMainIntoWorkspace(workspacePath, issueId),
  // `system`: the cause `operator` would mark the agent as stopped by its user.
  stopAgent: async (agentId) => Effect.runPromise((await import('../agents/termination.js')).stopAgent(agentId, 'system')),
  resetPostMergeState,
  startPlanner: (issueId, startedBy) => startPlannerThroughRoute(issueId, startedBy),
  clearPostMergePause: (agentId) => { clearAgentPausedSync(agentId, (state) => state.pausedReason === POST_MERGE_PAUSE_REASON); },
  clearSessionPointers: async (agentId) => (await import('../agents/session-pointers.js')).clearAgentSessionPointers(agentId),
  removeCompletionMarkers: async (agentId) => {
    for (const marker of ['completed', 'completed.processed']) await removeCompletionMarker(join(getAgentDir(agentId), marker));
  },
  resumeAgent: async (agentId, message) => (await import('../agents/resume.js')).resumeAgent(agentId, message, { resumeCause: 'system' }),
  emit: emitActivityEntry,
};

// ─── the request ─────────────────────────────────────────────────────────────

/** Tickets whose request is being recorded, or whose `finish` still runs. */
const inFlight = new Set<string>();

const refuse = (status: number, code: NextPartRefusalCode, error: string): NextPartAnswer => ({ status, body: { error, code } });

const isClosedItem = (status: string | null): boolean => status === 'completed' || status === 'cancelled';

/**
 * Moves the proposal to its place for part `part`, or back. A rename never reads the file: an
 * isolated agent writes it, and a link in its place must not make the server copy what it names.
 */
function moveNotes(workspacePath: string, from: string, to: string): boolean {
  try {
    if (!lstatSync(join(workspacePath, from)).isFile()) return false;
    renameSync(join(workspacePath, from), join(workspacePath, to));
    return true;
  } catch {
    return false;
  }
}

/** Writes the entry and reads it back, because nothing else holds the fact and a failed append is silent. */
function recordRequest(issueId: string, workspacePath: string, request: Omit<NextPart, 'notes'>): boolean {
  const notes = partNotesPath(request.part);
  const moved = moveNotes(workspacePath, NEXT_PART_NOTES, notes);
  appendPipelineEntry(workspacePath, {
    type: 'part.next-requested',
    issueId,
    source: 'next-part-door',
    data: { ...request, ...(moved || existsSync(join(workspacePath, notes)) ? { notes } : {}) },
  });
  const recorded = readNextPart(workspacePath);
  if (recorded?.mergedPr === request.mergedPr && recorded.part === request.part) return true;
  if (moved) moveNotes(workspacePath, notes, NEXT_PART_NOTES);
  return false;
}

/**
 * Whether Overdeck has done its own work after this merge. A request before that would be lost: the
 * late `merge.completed` ends the recorded part, and the same steps close the new planner.
 */
function mergeSettled(issueId: string, workspacePath: string, mergedAt: string | null | undefined, deps: NextPartDeps): boolean {
  if (deps.postMergeRuns(issueId)) return false;
  const merged = Date.parse(mergedAt ?? '');
  if (!Number.isFinite(merged) || Date.now() - merged >= MERGE_ENTRY_WAIT_MS) return true;
  return readPipelineJournal(workspacePath).some(({ type, at }) => type === 'merge.completed' && Date.parse(at) >= merged - CLOCK_SKEW_MS);
}

/**
 * Checks whether the ticket can go on with its next part, records it, and answers 202 with the rest
 * of the work in `finish`. A refusal stops nothing and says what the agent does next.
 */
export async function requestNextPart(
  rawIssueId: string,
  { callerAgentId }: { callerAgentId?: string | null },
  overrides: Partial<NextPartDeps> = {},
): Promise<NextPartAnswer> {
  const deps: NextPartDeps = { ...DEFAULT_DEPS, ...overrides };
  const issueId = rawIssueId.toUpperCase();
  const agentId = `agent-${issueId.toLowerCase()}`;
  const plannerId = `planning-${issueId.toLowerCase()}`;
  const followUp = `Open a follow-up ticket for the rest and finish ${issueId} with what is merged.`;

  if (callerAgentId?.startsWith('agent-') && callerAgentId !== agentId) {
    return refuse(403, 'not-this-agent', `Only the work agent of ${issueId} itself (${agentId}) asks for its next part. Report to it that your item is done.`);
  }
  const workspacePath = deps.workspacePath(issueId);
  const unsupported = deps.unsupported(issueId, workspacePath);
  if (unsupported || !workspacePath) {
    return refuse(409, 'not-supported', `${issueId} cannot go on with a next part: ${unsupported ?? 'it has no workspace on this computer'}. ${followUp}`);
  }
  if (await deps.isIssueClosed(issueId)) {
    return refuse(409, 'issue-closed', `${issueId} is closed. Open a follow-up ticket for the rest.`);
  }

  const branch = `feature/${issueId.toLowerCase()}`;
  const pr = await deps.readPullRequest(issueId, branch);
  if (pr === undefined) return refuse(503, 'pr-unreadable', 'GitHub did not answer, so nobody knows which part is merged. Run the command again in a minute.');
  if (!pr?.merged) {
    return refuse(409, 'part-not-merged', pr
      ? `Pull request #${pr.number} of ${branch} is still open. Finish this part first and run the command after its merge.`
      : `No pull request of ${branch} is merged. Finish this part first: run pan done ${issueId}, and run this command after the merge.`);
  }
  const body = await deps.readPullRequestBody(issueId, pr.number);
  if (body === null) {
    return refuse(503, 'pr-unreadable', `The text of pull request #${pr.number} could not be read, so nobody knows whether it finished the ticket. Run the command again in a minute.`);
  }
  if (finishesIssue(body, issueId)) {
    return refuse(409, 'ticket-finished', `Pull request #${pr.number} finished ${issueId}: its text does not call itself a part. Open a follow-up ticket for the rest.`);
  }
  if (!mergeSettled(issueId, workspacePath, pr.mergedAt, deps)) {
    return refuse(503, 'merge-not-settled', `Overdeck still finishes the merge of pull request #${pr.number}. Run the command again in a minute.`);
  }

  const items = deps.readPlanItems(issueId, workspacePath);
  const open = items.filter(({ status }) => !isClosedItem(status)).map(({ id }) => id);
  if (open.length > 0) {
    return refuse(409, 'items-open', `The plan of ${issueId} still has open items: ${open.join(', ')}. Build them in this session, or cancel the ones that are no longer needed, before you ask for the next part.`);
  }
  const requested = readRequestedParts(workspacePath);
  const earlier = requested.find(({ mergedPr }) => mergedPr === pr.number);
  const closedItems = items.map(({ id }) => id);
  // The part after this pull request is planned already, and built without a merge of its own.
  if (earlier && closedItems.some((id) => !earlier.closedItems.includes(id))) {
    return refuse(409, 'part-not-merged', `Part ${earlier.part} of ${issueId} is built but not merged. Finish it first: run pan done ${issueId}, and run this command after the merge.`);
  }

  const beingPlanned = `The next part of ${issueId} is being planned already. There is nothing to do.`;
  // No await between the look and the claim, so a second request cannot pass beside this one.
  if (inFlight.has(issueId)) return refuse(409, 'planner-running', beingPlanned);
  inFlight.add(issueId);
  let accepted = false;
  try {
    if ((await deps.isAlive(plannerId)).alive) return refuse(409, 'planner-running', beingPlanned);
    const agent = deps.readAgent(agentId);
    if (agent?.paused && agent.pausedReason !== POST_MERGE_PAUSE_REASON) {
      return refuse(409, 'paused', `${agentId} is paused${agent.pausedReason ? ` (${agent.pausedReason})` : ''}. Stop here: who paused the agent starts it again.`);
    }
    const sync = await deps.syncMain(workspacePath, issueId);
    if (!sync.success) {
      const what = sync.conflictFiles?.length
        ? `origin/main conflicts with your branch in: ${sync.conflictFiles.join(', ')}. Run git merge origin/main, solve these files and commit`
        : `origin/main could not be merged into your branch: ${sync.reason ?? 'no reason given'}. Solve that`;
      return refuse(409, 'main-conflict', `${what}, then run the command again.`);
    }

    const mergedPart = earlier?.mergedPart ?? requested.length + 1;
    const part = earlier?.part ?? mergedPart + 1;
    if (!recordRequest(issueId, workspacePath, { part, mergedPart, mergedPr: pr.number, mergedPrUrl: pr.url, closedItems })) {
      return refuse(503, 'not-recorded', `The request for part ${part} could not be written to .overdeck/pipeline.jsonl. Run the command again. If it fails twice, name the fault with pan ask ${issueId}.`);
    }

    accepted = true;
    return {
      status: 202,
      body: {
        part, mergedPart, mergedPr: pr.number,
        message: `Part ${mergedPart} (#${pr.number}) is merged. This session ends now. The planner starts, and a new work agent builds part ${part} after the plan is final.`,
      },
      finish: () => finishNextPart({ issueId, agentId, part, startedBy: agent?.startedBy, secondRequest: earlier !== undefined }, deps)
        .finally(() => { inFlight.delete(issueId); }),
    };
  } finally {
    if (!accepted) inFlight.delete(issueId);
  }
}

// ─── after the answer ────────────────────────────────────────────────────────

interface AcceptedRequest {
  issueId: string;
  agentId: string;
  part: number;
  startedBy: string | undefined;
  /** The journal held an entry for the same pull request before this run. */
  secondRequest: boolean;
}

async function stopWorkSession(agentId: string, deps: NextPartDeps): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await deps.stopAgent(agentId);
    if (isConfirmedDead(await deps.isAlive(agentId))) return;
  }
  throw new Error(`the session of ${agentId} could not be ended`);
}

async function startPlannerWithRetries(issueId: string, startedBy: string, deps: NextPartDeps): Promise<void> {
  let reason = '';
  for (const waitMs of [0, ...PLANNER_RETRY_WAITS_MS]) {
    if (waitMs > 0) await wait(waitMs);
    const start = await deps.startPlanner(issueId, startedBy).catch((error: unknown): PlannerStart => ({ ok: false, reason: errorText(error) }));
    if (start.ok) return;
    reason = start.reason ?? 'no reason given';
    console.warn(`[next-part] The planner for ${issueId} did not start: ${reason}`);
  }
  throw new Error(reason);
}

/** D-8: gives the ticket back to its work agent once; the second time only a person can help. */
async function handBack({ issueId, agentId, part, secondRequest }: AcceptedRequest, reason: string, deps: NextPartDeps): Promise<void> {
  let why = reason;
  if (!secondRequest) {
    try {
      deps.clearPostMergePause(agentId);
      const resumed = await deps.resumeAgent(agentId, `The planner for part ${part} did not start: ${reason}. Run pan plan next-part ${issueId} again.`);
      if (resumed.success && resumed.messageDelivered !== false) return;
      why = `${reason}; the work agent could not be resumed: ${resumed.error ?? 'the message did not arrive'}`;
    } catch (error) {
      why = `${reason}; the work agent could not be resumed: ${errorText(error)}`;
    }
  }
  needsYou(issueId, `Part ${part} of ${issueId} is not being planned: the planner did not start. Run pan plan next-part ${issueId} to try again.`, why, deps);
}

const activityId = (issueId: string): string => `next-part:${issueId}`;

function needsYou(issueId: string, message: string, details: string, deps: NextPartDeps): void {
  deps.emit({ id: activityId(issueId), source: 'plan', level: 'error', audience: 'feed', needsYou: true, message, details, issueId });
}

async function finishNextPart(request: AcceptedRequest, deps: NextPartDeps): Promise<void> {
  const { issueId, agentId, part } = request;
  try {
    await stopWorkSession(agentId, deps);
    // Without this the merge of the next part in the same server process skips its post-merge steps.
    for (const id of new Set([issueId, issueId.toLowerCase()])) deps.resetPostMergeState(id);
    await startPlannerWithRetries(issueId, planningHandoffStartedBy(request.startedBy), deps);
  } catch (error) {
    await handBack(request, errorText(error), deps);
    return;
  }
  // Only now: until the planner runs, the saved session is the way back (D-8).
  try {
    deps.clearPostMergePause(agentId);
    await deps.clearSessionPointers(agentId);
    await deps.removeCompletionMarkers(agentId);
  } catch (error) {
    needsYou(issueId, `Part ${part} of ${issueId} is being planned, but its work agent will not start by itself. Run pan start ${issueId} --fresh after the plan is final.`, errorText(error), deps);
    return;
  }
  if (request.secondRequest) {
    deps.emit({ id: activityId(issueId), source: 'plan', level: 'success', audience: 'timeline', message: `Part ${part} of ${issueId} is being planned`, issueId });
  }
}
