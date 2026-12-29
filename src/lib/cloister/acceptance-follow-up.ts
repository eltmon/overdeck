/**
 * PAN-7865: send a failed acceptance criterion back to its responsible worker.
 *
 * Role: name the agent that owns the item of a failed criterion, say whether a
 * message can reach it, and compose that message. The dashboard routes and
 * `pan acceptance follow-up` both use this module, so both give the same
 * preview and the same refusals.
 *
 * Owner (D-1): the item's `claimedBy` plus each registered worker of the issue
 * that is named after the item. Two different agents are `ambiguous`; nobody is
 * picked. {@link resolveCandidates} is the only place that knows these sources.
 * `claimedBy` sits in a file agents can write, so it only suggests a target.
 *
 * Senders (D-3): the operator, an operator conversation, or an agent of this
 * issue, which may target only registered agents of this issue. The check runs
 * before any read, because the request gate lets a `tell` token reach the route.
 *
 * Sending (D-5 to D-7): under a lock per criterion and scenario, a send records
 * the follow-up, delivers it, then records the outcome. `after` names the newest
 * follow-up the lead saw, so a second click or a retry after a lost reply gets
 * the existing follow-up back. A repeat after a message that may have arrived
 * is the operator's decision.
 *
 * Only a failure at the current head can be sent (FR-7). Nothing here writes to
 * the plan, the continue file, a receipt or the pipeline journal (NFR-1).
 */

import { getAgentResumeGateBlockReason } from '../agents/agent-state.js';
import { getAgentState, listAgentStatesAsync, type AgentState } from '../agents/agent-state-read.js';
import { normalizeAgentId } from '../agents/identity.js';
import { isAlive, isConfirmedDead, type LivenessVerdict } from '../agents/liveness.js';
import { messageAgent, type MessageDeliveryOutcome } from '../agents/messaging.js';
import { getAgentRuntimeStateSync } from '../agents/runtime-state.js';
import { isWorkerId } from '../agents/worker/ids.js';
import { listWorkers } from '../agents/worker/list.js';
import { readRemoteStandIn } from '../agents/worker/remote-standin.js';
import { getConversationByAgentId } from '../overdeck/conversations.js';
import { readIssuePlan } from '../overdeck/issue-documents.js';
import { isOperatorConversation } from '../terminal-backends/prompt-guard.js';
import type { PromptSender } from '../terminal-backends/types.js';
import type { ContinueItemsMap } from '../xbrief/continue-state.js';
import type { XBriefDocument, XBriefItem } from '../xbrief/types.js';
import {
  nextFollowUpNumber,
  writeFollowUp,
  writeFollowUpAnswer,
  writeFollowUpOutcome,
  type FollowUpAnswerStatus,
  type FollowUpOutcome,
  type FollowUpRecord,
  type StoredFollowUp,
} from './acceptance-follow-up-store.js';
import { acquireEvaluationLock, criterionKey, readReceipt, receiptKey, type AcceptanceReceipt } from './factory-receipts.js';
import {
  acceptanceViewDeps,
  buildIssueAcceptanceView,
  resolveAcceptanceHead,
  type AcceptanceCriterionView,
  type AcceptanceViewDeps,
} from './factory-results.js';
import { resolveAcceptanceConfig } from './factory-verification.js';

export type OwnerState = 'ready' | 'unclaimed' | 'ambiguous' | 'unmanaged' | 'missing' | 'other-issue' | 'remote' | 'on-hold';

export interface FollowUpTarget {
  id: string;
  kind: 'work' | 'worker' | 'conversation' | 'other';
  state: OwnerState;
  /** A full sentence that explains `state`. */
  detail: string;
  /** Null when the liveness probe had no answer. */
  running: boolean | null;
}

export type FollowUpRefusalReason =
  | 'sender-not-allowed'
  | 'self'
  | 'disabled'
  | 'unknown-result'
  | 'not-available'
  | 'not-failed'
  | 'stale'
  | 'superseded'
  | 'repeat-stopped'
  | 'in-flight'
  | 'changed'
  | Exclude<OwnerState, 'ready'>;

export interface FollowUpRefusal {
  reason: FollowUpRefusalReason;
  /** A full sentence for the lead. */
  detail: string;
}

export interface FollowUpPreviewInput {
  projectKey: string;
  issueId: string;
  evaluationId: string;
  /** The agent to write to; the owner when absent. */
  target?: string;
  sender: PromptSender;
  /** The operator, not an operator conversation or an agent. */
  operator: boolean;
}

export interface FollowUpPreview {
  /** The one responsible agent; null when there is none, or more than one. */
  owner: FollowUpTarget | null;
  /** Null when the preview was refused before the owner was looked up. */
  ownerState: OwnerState | null;
  candidates: FollowUpTarget[];
  /** The other registered agents of the issue. Overdeck never picks one of them. */
  alternatives: FollowUpTarget[];
  /** Who the message would go to: the named target, else the owner. */
  target: FollowUpTarget | null;
  message: string | null;
  /** Earlier follow-ups of this criterion and scenario, at any commit, oldest first. */
  series: StoredFollowUp[];
  /** Why a send to `target` would be refused now. */
  refusal: FollowUpRefusal | null;
}

export interface FollowUpSendInput extends FollowUpPreviewInput {
  /** Sending always names the agent (D-2). */
  target: string;
  /** The newest follow-up number of the series that the lead saw; 0 for none (D-6). */
  after: number;
}

export type FollowUpSendResult =
  | { status: 'sent' | 'existing'; followUp: StoredFollowUp }
  | ({ status: 'refused' } & FollowUpRefusal);

export interface FollowUpDeps extends Omit<AcceptanceViewDeps, 'readPlan'> {
  readIssuePlan(projectPath: string, issueId: string): Promise<{ doc: XBriefDocument; items: ContinueItemsMap } | null>;
  readReceipt(projectKey: string, issueId: string, evaluationId: string): Promise<AcceptanceReceipt | null>;
  getAgentState(agentId: string): AgentState | null;
  listAgentStates(): Promise<AgentState[]>;
  listWorkers(issueId: string): Promise<Array<{ id: string; name: string | null }>>;
  /** The machine a stand-in worker runs on; null for an agent of this machine. */
  remoteMachineOf(agentId: string): Promise<string | null>;
  getConversation(agentId: string): { tmuxSession: string; issueId: string | null } | null;
  isSuspended(agentId: string): boolean;
  isAlive(agentId: string): Promise<LivenessVerdict>;
  messageAgent: (agentId: string, message: string, caller: string, options: { sender: PromptSender; dedupKey?: string }) => Promise<MessageDeliveryOutcome>;
}

const defaultDeps: FollowUpDeps = {
  ...acceptanceViewDeps,
  readIssuePlan,
  readReceipt,
  getAgentState,
  // Conversations have no issue agent state, and `ext-*` agents take no messages.
  listAgentStates: () => listAgentStatesAsync({ skip: (name) => name.startsWith('conv-') || name.startsWith('ext-') }),
  listWorkers: async (issueId) => (await listWorkers({ issueId })).map(({ id, facts }) => ({ id, name: facts?.name ?? null })),
  remoteMachineOf: async (agentId) => (isWorkerId(agentId) ? (await readRemoteStandIn(agentId))?.label ?? null : null),
  getConversation: getConversationByAgentId,
  // The same in-process read `messageAgent` makes before it decides to resume.
  isSuspended: (agentId) => getAgentRuntimeStateSync(agentId)?.state === 'suspended',
  isAlive: (agentId) => isAlive(agentId),
  messageAgent,
};

function sameId(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function isConversationId(id: string): boolean {
  return id.toLowerCase().startsWith('conv-');
}

/** D-3. `target` is the agent to write to, when it is known already. */
function senderRefusal(input: Pick<FollowUpPreviewInput, 'sender' | 'operator' | 'issueId'>, target: string | null): FollowUpRefusal | null {
  const { sender, operator } = input;
  const issueId = input.issueId.toUpperCase();
  if (!operator && !isOperatorConversation(sender) && !(sender.issue && sameId(sender.issue, issueId))) {
    return { reason: 'sender-not-allowed', detail: `${sender.id} may not send follow-ups for ${issueId}: only the operator, an operator conversation or an agent of ${issueId} may.` };
  }
  if (target === null) return null;
  if (sameId(sender.id, target)) return { reason: 'self', detail: `${target} is the sender, so it already has this work.` };
  if (sender.issue && isConversationId(target)) {
    return { reason: 'sender-not-allowed', detail: `${sender.id} is an agent of ${issueId} and may not write to the conversation ${target}.` };
  }
  return null;
}

const HEAD_CHARS = 8;

interface FailedResult {
  receipt: AcceptanceReceipt;
  criterion: AcceptanceCriterionView;
  /** The plan's item; the criterion comes from this plan, so the item is there. */
  item: XBriefItem;
  items: ContinueItemsMap;
}

function refuse(reason: FollowUpRefusalReason, detail: string): { refusal: FollowUpRefusal } {
  return { refusal: { reason, detail } };
}

/** The result, when it is the one that makes its criterion fail at the current head (FR-7). */
async function loadFailedResult(
  d: FollowUpDeps,
  { projectKey, issueId, evaluationId }: Pick<FollowUpPreviewInput, 'projectKey' | 'issueId' | 'evaluationId'>,
): Promise<FailedResult | { refusal: FollowUpRefusal }> {
  const project = d.project(projectKey);
  if (!project) return refuse('not-available', `The project ${projectKey} is not registered.`);
  if (!resolveAcceptanceConfig(project.config).enabled) return refuse('disabled', 'Acceptance checks are off for this project.');
  const receipt = await d.readReceipt(projectKey, issueId, evaluationId);
  if (!receipt) return refuse('unknown-result', `${issueId} has no acceptance result ${evaluationId}.`);

  let plan: Awaited<ReturnType<FollowUpDeps['readIssuePlan']>> = null;
  const view = await buildIssueAcceptanceView(projectKey, project.path, issueId, {
    ...d,
    readPlan: async (path, id) => (plan = await d.readIssuePlan(path, id))?.doc ?? null,
  });
  if (view.status === 'unavailable') return refuse('not-available', `The acceptance state of ${issueId} cannot be read (${view.reason}).`);
  const { itemId, subItemId } = receipt.criterion;
  const criterion = view.criteria.find((c) => c.itemId === itemId && c.subItemId === subItemId);
  // TypeScript does not see the assignment inside `readPlan`.
  const { doc, items } = plan as unknown as { doc: XBriefDocument; items: ContinueItemsMap };
  const item = doc.plan.items.find((candidate) => candidate.id === itemId);
  if (!criterion?.receipt || !item) return refuse('not-available', `The plan of ${issueId} has no checked criterion ${itemId}/${subItemId}.`);
  if (view.head === null) return refuse('not-available', `The current commit of ${issueId} cannot be read (head-unknown).`);

  const deciding = criterion.receipt.evaluationId;
  if (criterion.status === 'passed') {
    return refuse('not-failed', deciding === evaluationId ? `Result ${evaluationId} did not fail.` : `The criterion passes now: see result ${deciding}.`);
  }
  if (criterion.status === 'stale') {
    return refuse('stale', criterion.reason === 'scenario-changed'
      ? `The scenario ${criterion.scenarioId} changed after result ${evaluationId}. Run the acceptance checks again.`
      : `Result ${evaluationId} is for commit ${receipt.commit.slice(0, HEAD_CHARS)}, but the current commit is ${view.head.sha.slice(0, HEAD_CHARS)}. Run the acceptance checks again.`);
  }
  if (deciding !== evaluationId) return refuse('superseded', `Result ${evaluationId} was replaced by the newer result ${deciding}.`);
  if (criterion.status !== 'failed') return refuse('not-failed', `Result ${evaluationId} did not fail: the evaluation gave no answer (${criterion.reason ?? 'unknown'}).`);
  return { receipt, criterion, item, items };
}

/** D-1: the item's claim holder, then each worker of the issue that is named after the item. */
async function resolveCandidates(d: FollowUpDeps, issueId: string, itemId: string, items: ContinueItemsMap): Promise<string[]> {
  const holder = items[itemId]?.claimedBy;
  const workers = (await d.listWorkers(issueId)).filter(({ name }) => name === itemId).map(({ id }) => id);
  const ids: string[] = [];
  for (const id of [...(holder ? [holder] : []), ...workers]) {
    if (!ids.some((known) => sameId(known, id))) ids.push(id);
  }
  return ids;
}

/** Whether a message can reach this agent. It follows what `messageAgent` does with a held or stopped agent. */
async function resolveTarget(d: FollowUpDeps, issueId: string, rawId: string): Promise<FollowUpTarget> {
  if (rawId.startsWith('cli-')) {
    return { id: rawId, kind: 'other', state: 'unmanaged', detail: `The item was claimed from a shell (${rawId}), so no agent has it.`, running: null };
  }
  let id: string;
  try {
    id = normalizeAgentId(rawId);
  } catch {
    return { id: rawId, kind: 'other', state: 'missing', detail: `${rawId} is not an agent ID.`, running: null };
  }
  const worker = isWorkerId(id);
  const machine = await d.remoteMachineOf(id);
  if (machine !== null) {
    return { id, kind: 'worker', state: 'remote', detail: `${id} runs on the machine ${machine}. Send the message from there.`, running: null };
  }

  if (isConversationId(id)) {
    const at = (state: OwnerState, detail: string, running: boolean | null, session = id): FollowUpTarget => ({ id: session, kind: 'conversation', state, detail, running });
    const row = d.getConversation(id);
    if (!row) return at('missing', `The conversation ${id} does not exist or is archived.`, null);
    const session = row.tmuxSession;
    if (row.issueId && !sameId(row.issueId, issueId)) return at('other-issue', `The conversation ${id} belongs to ${row.issueId.toUpperCase()}.`, null, session);
    const verdict = await d.isAlive(session);
    if (verdict.alive) return at('ready', `The conversation ${id} is running.`, true, session);
    if (isConfirmedDead(verdict)) return at('missing', `The conversation ${id} is not running, and a message does not start it.`, false, session);
    return at('ready', `Whether the conversation ${id} is running is not known.`, null, session);
  }

  const state = d.getAgentState(id);
  if (!state) return { id, kind: worker ? 'worker' : 'other', state: 'missing', detail: `Overdeck has no record of the agent ${id}.`, running: null };
  const kind = worker ? 'worker' : state.role === 'work' ? 'work' : 'other';
  if (!sameId(state.issueId, issueId)) return { id, kind, state: 'other-issue', detail: `${id} works on ${state.issueId.toUpperCase()}.`, running: null };
  if (!(await d.exists(state.workspace))) return { id, kind, state: 'missing', detail: `The workspace of ${id} is gone.`, running: null };

  const verdict = await d.isAlive(id);
  const running = verdict.alive ? true : isConfirmedDead(verdict) ? false : null;
  const block = getAgentResumeGateBlockReason(state);
  if (block && (state.paused === true || state.status === 'stopped' || d.isSuspended(id))) {
    return { id, kind, state: 'on-hold', detail: `${id} is on hold: ${block.reason}.`, running };
  }
  const detail = running === null ? `Whether ${id} is running is not known.`
    : running ? `${id} is running.` : `${id} is stopped. Sending starts it again.`;
  return { id, kind, state: 'ready', detail, running };
}

const MAX_VALUE_CHARS = 2_000;
const NONE_RECORDED = 'none recorded';

function capped(value: string): string {
  return value.length > MAX_VALUE_CHARS ? `${value.slice(0, MAX_VALUE_CHARS - 1)}…` : value;
}

/** The message to the owner (FR-3). Pure. */
export function composeFollowUpMessage(input: {
  number: number;
  issueId: string;
  criterionTitle: string;
  itemId: string;
  item: XBriefItem;
  receipt: AcceptanceReceipt;
  /** Numbers of the earlier follow-ups of this criterion. */
  earlier: readonly number[];
}): string {
  const { number, issueId, itemId, item, receipt, earlier } = input;
  const failed = receipt.observations.filter((o) => !o.passed);
  const checks = failed.length > 0
    ? failed.map((o) => `- ${capped(o.name)}: expected ${capped(o.expected)}, observed ${capped(o.actual)}`)
    : [`- ${receipt.reason ?? 'no reason recorded'}: ${capped(receipt.detail ?? 'no detail recorded')}`];
  return [
    `ACCEPTANCE FOLLOW-UP ${number} for ${issueId}: ${capped(input.criterionTitle)}`,
    `Your item: ${itemId} "${capped(item.title)}"`,
    `Assignment: ${capped(item.narrative?.Action || NONE_RECORDED)}`,
    `Files in scope: ${capped((item.metadata?.files_scope ?? []).join(', ') || NONE_RECORDED)}`,
    `Scenario: ${receipt.scenarioId}. Expected: ${capped(receipt.scenario?.expected || NONE_RECORDED)}`,
    'Failed checks:',
    ...checks,
    `Result: ${receipt.evaluationId} at commit ${receipt.commit}`,
    `Earlier follow-ups for this criterion: ${earlier.join(', ') || 'none'}`,
    'Fix only this criterion and commit on your branch. Do not edit the plan and do not reopen other items.',
    `Then answer: pan acceptance answer ${issueId} ${number} --file <path> [--status done|blocked|failed]`,
    'Your answer does not pass the check. A new evaluation of the new commit does.',
  ].join('\n');
}

function refusedPreview(refusal: FollowUpRefusal): FollowUpPreview {
  return { owner: null, ownerState: null, candidates: [], alternatives: [], target: null, message: null, series: [], refusal };
}

/** All follow-ups of the result's criterion with its scenario digest, oldest first. */
async function readSeries(d: FollowUpDeps, receipt: AcceptanceReceipt): Promise<StoredFollowUp[]> {
  const key = criterionKey(receipt.criterion);
  return (await d.listFollowUps(receipt.projectKey, receipt.issueId)).filter(
    ({ record }) => criterionKey(record.criterion) === key && record.scenarioDigest === receipt.scenarioDigest,
  );
}

/** D-7: once a message may have arrived, only the operator sends the next one. */
function repeatRefusal(operator: boolean, series: readonly StoredFollowUp[]): FollowUpRefusal | null {
  const newest = series.at(-1);
  if (operator || !newest || newest.outcome?.state === 'not-sent') return null;
  return { reason: 'repeat-stopped', detail: `Follow-up ${newest.record.number} was sent for this check already. Only the operator can send it again.` };
}

function targetRefusal(input: FollowUpPreviewInput, target: FollowUpTarget): FollowUpRefusal | null {
  return senderRefusal(input, target.id) ?? (target.state === 'ready' ? null : { reason: target.state, detail: target.detail });
}

/** Who owns the failure and what would be sent. Writes nothing. */
export async function previewFollowUp(input: FollowUpPreviewInput, deps?: Partial<FollowUpDeps>): Promise<FollowUpPreview> {
  const d = { ...defaultDeps, ...deps };
  const issueId = input.issueId.toUpperCase();
  const denied = senderRefusal(input, input.target ?? null);
  if (denied) return refusedPreview(denied);

  const failure = await loadFailedResult(d, { ...input, issueId });
  if ('refusal' in failure) return refusedPreview(failure.refusal);
  const { receipt, criterion, item, items } = failure;

  const candidateIds = await resolveCandidates(d, issueId, item.id, items);
  const candidates = await Promise.all(candidateIds.map((id) => resolveTarget(d, issueId, id)));
  const owner = candidates.length === 1 ? candidates[0]! : null;
  const ownerState: OwnerState = owner?.state ?? (candidates.length > 1 ? 'ambiguous' : 'unclaimed');
  const others = (await d.listAgentStates()).filter((state) =>
    state.issueId && sameId(state.issueId, issueId) && !state.id.startsWith('ext-') && !candidates.some((c) => sameId(c.id, state.id)));
  const alternatives = await Promise.all(others.map((state) => resolveTarget(d, issueId, state.id)));
  const target = input.target === undefined ? owner : await resolveTarget(d, issueId, input.target);

  const series = await readSeries(d, receipt);

  let refusal: FollowUpRefusal | null;
  if (target) {
    refusal = targetRefusal(input, target) ?? repeatRefusal(input.operator, series);
  } else if (candidates.length > 1) {
    refusal = { reason: 'ambiguous', detail: `More than one agent may own ${item.id}: ${candidates.map((c) => c.id).join(', ')}. Choose one.` };
  } else {
    refusal = { reason: 'unclaimed', detail: `No agent is recorded for the item ${item.id}.` };
  }
  const message = composeFollowUpMessage({
    number: await nextFollowUpNumber(input.projectKey, issueId),
    issueId, criterionTitle: criterion.title, itemId: item.id, item, receipt, earlier: series.map(({ record }) => record.number),
  });
  return { owner, ownerState, candidates, alternatives, target, message, series, refusal };
}

const CALLER = 'acceptance-follow-up';
/** A send refreshes its lock while it runs, so only the lock of a dead process gets this old. */
const SEND_LOCK_STALE_MS = 5 * 60_000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Deliver a recorded follow-up. Null when nobody can say whether the message arrived. */
async function deliver(d: FollowUpDeps, record: FollowUpRecord, sender: PromptSender): Promise<Omit<FollowUpOutcome, 'at'> | null> {
  const { target, message, projectKey, issueId, number } = record;
  let outcome: MessageDeliveryOutcome;
  try {
    outcome = await d.messageAgent(target, message, CALLER, { sender, dedupKey: `acceptance-follow-up:${projectKey}:${issueId}:${number}` });
  } catch (error) {
    if (error instanceof Error && error.name === 'AmbiguousKeyedDeliveryError') return null;
    if (!errorText(error).includes('cannot enforce a dedup key')) return { state: 'not-sent', reason: errorText(error) };
    // The transport refused the key before it typed anything, so one call without it is no repeat.
    try {
      outcome = await d.messageAgent(target, message, CALLER, { sender });
    } catch {
      return null;
    }
  }
  if (outcome.delivered) return { state: 'delivered', reason: null };
  if (outcome.senderRefusal) return { state: 'not-sent', reason: outcome.senderRefusal };
  return { state: outcome.queuedToMail ? 'queued' : 'not-sent', reason: outcome.reason ?? null };
}

/** Send one follow-up for one failed result, at most once unless the operator repeats it (FR-4, FR-5). */
export async function sendFollowUp(input: FollowUpSendInput, deps?: Partial<FollowUpDeps>): Promise<FollowUpSendResult> {
  const d = { ...defaultDeps, ...deps };
  const { projectKey, evaluationId, sender } = input;
  const issueId = input.issueId.toUpperCase();
  const refused = (refusal: FollowUpRefusal): FollowUpSendResult => ({ status: 'refused', ...refusal });

  const denied = senderRefusal(input, input.target);
  if (denied) return refused(denied);
  const known = await d.readReceipt(projectKey, issueId, evaluationId);
  if (!known) return refused(refuse('unknown-result', `${issueId} has no acceptance result ${evaluationId}.`).refusal);

  const lock = await acquireEvaluationLock(
    `follow-up:${criterionKey(known.criterion)}:${known.scenarioDigest}`, projectKey, issueId, SEND_LOCK_STALE_MS,
  );
  if (!lock) return refused({ reason: 'in-flight', detail: 'A follow-up for this check is being sent now.' });
  try {
    // Before the other checks, so a retry after a lost reply finds its follow-up whatever changed since.
    const series = await readSeries(d, known);
    const newest = series.at(-1);
    if ((newest?.record.number ?? 0) !== input.after) {
      if (newest?.record.receiptKey === receiptKey(known)) return { status: 'existing', followUp: newest };
      return refused({ reason: 'changed', detail: 'The follow-ups of this check changed. Read the preview again.' });
    }

    const failure = await loadFailedResult(d, { projectKey, issueId, evaluationId });
    if ('refusal' in failure) return refused(failure.refusal);
    const { receipt, criterion, item } = failure;
    const target = await resolveTarget(d, issueId, input.target);
    const stopped = targetRefusal(input, target) ?? repeatRefusal(input.operator, series);
    if (stopped) return refused(stopped);

    let record: FollowUpRecord;
    do {
      const number = await nextFollowUpNumber(projectKey, issueId);
      record = {
        version: 1, number, projectKey, issueId, criterion: receipt.criterion, scenarioId: receipt.scenarioId, scenarioDigest: receipt.scenarioDigest,
        evaluationId, receiptKey: receiptKey(receipt), commit: receipt.commit, observations: receipt.observations,
        target: target.id, sentBy: sender.id,
        message: composeFollowUpMessage({
          number, issueId, criterionTitle: criterion.title, itemId: item.id, item, receipt, earlier: series.map((earlier) => earlier.record.number),
        }),
        createdAt: new Date().toISOString(),
      };
      // Another series of this issue may take the number first.
    } while (!(await writeFollowUp(record)));

    const delivered = await deliver(d, record, sender);
    const outcome = delivered && { ...delivered, at: new Date().toISOString() };
    if (outcome) await writeFollowUpOutcome(record, outcome);
    return { status: 'sent', followUp: { record, outcome, answers: [] } };
  } finally {
    await lock.release();
  }
}

/** An answer longer than this is refused. */
const MAX_ANSWER_BYTES = 64 * 1024;

export type FollowUpAnswerResult =
  | { status: 'recorded'; seq: number }
  | { status: 'refused'; reason: 'unknown-follow-up' | 'not-target' | 'empty' | 'too-large'; detail: string };

/**
 * Store the owner's numbered answer (FR-6). It never changes the criterion: only
 * a new evaluation does. `from` is null for an operator shell, which may answer too.
 */
export async function answerFollowUp(
  input: { projectKey: string; issueId: string; number: number; from: string | null; status: FollowUpAnswerStatus; body: string },
  deps?: Partial<FollowUpDeps>,
): Promise<FollowUpAnswerResult> {
  const d = { ...defaultDeps, ...deps };
  const { projectKey, number, from, status, body } = input;
  const issueId = input.issueId.toUpperCase();
  const record = (await d.listFollowUps(projectKey, issueId)).find((followUp) => followUp.record.number === number)?.record;
  if (!record) return { status: 'refused', reason: 'unknown-follow-up', detail: `${issueId} has no follow-up ${number}.` };
  if (from !== null && !sameId(from, record.target)) {
    return { status: 'refused', reason: 'not-target', detail: `Follow-up ${number} went to ${record.target}, so ${from} may not answer it.` };
  }
  if (!body.trim()) return { status: 'refused', reason: 'empty', detail: 'The answer is empty.' };
  if (Buffer.byteLength(body) > MAX_ANSWER_BYTES) return { status: 'refused', reason: 'too-large', detail: 'The answer is larger than 64 KiB.' };

  const project = d.project(projectKey);
  const head = project && (await resolveAcceptanceHead(project.path, issueId, d));
  const seq = await writeFollowUpAnswer(record, { status, body, from: from ?? 'operator', commit: head?.sha ?? null, at: new Date().toISOString() });
  return { status: 'recorded', seq };
}
