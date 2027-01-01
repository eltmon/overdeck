/**
 * Send a worker brief to a registered external A2A agent and follow it to one
 * report (PAN-8205, FR-2).
 *
 * `sendClient` writes the receipt (a stand-in, `remote-standin.ts`) and returns
 * its worker id at once; the run goes on in this process, the dashboard. The
 * receipt holds the message id before anything is sent and the agent's task id
 * as soon as it is known, so after a restart `resumeClientRuns` either follows
 * the task again or says that nobody knows whether it arrived. It never sends
 * the brief a second time.
 *
 * Limits: 10 minutes for a run; one more try, after one second and with the
 * same message id, only when the gateway says 502; no more tries for a refusal.
 * While a known task cannot be read, the receipt says since when
 * (`unreachableSince`), and Overdeck goes on asking, less often, until the time
 * is over. A run whose parent has ended is stopped.
 *
 * One agent does one job at a time until the operator says otherwise (PAN-8212, `queue-admit.ts`). When its places are taken,
 * `sendClient` answers with the worker id and the position, and nothing is reserved, read or sent. `queue-drain.ts` calls it again
 * with `turnOf` when the turn comes, and every check here is made again.
 *
 * The brief ends with the house rules that may leave this Overdeck (PAN-8209, `policy-apply.ts`).
 *
 * What the agent answers is data of somebody else (`client-parts.ts`): it
 * becomes the text and the files of a report, and never a state, an id or an
 * address outside the `a2a` block.
 */
import { randomUUID } from 'node:crypto';

import type { DelegationQueueTicket } from '@overdeck/contracts';

import { admitDelegatedGroup, releaseUnlaunched } from '../cloister/factory-limits-gate.js';
import { agentsRoot, allocateWorkerId, isWorkerId, workerDir } from '../agents/worker/ids.js';
import {
  A2A_ENVIRONMENT, type A2aOutcome, type A2aRun, listRemoteStandIns, readRemoteStandIn, type RemoteStandIn, writeRemoteStandIn,
} from '../agents/worker/remote-standin.js';
import { defaultParentGone } from '../agents/worker/parent-gone.js';
import { writeQueuedFacts } from '../agents/worker/queued.js';
import { latestWorkerReport, type WorkerReportFile, type WorkerReportStatus, writeWorkerReport } from '../agents/worker/report.js';
import { removeAgentStateDir } from '../agents/state-dir-removal.js';
import { contextKeyOf, readContext, storeContext } from './client-context.js';
import { type ClientParts, partsClient } from './client-parts.js';
import { findClientAgent } from './client-register.js';
import { DelegationCanceledError, ledgerLog } from './log-ledger.js';
import { requireNoCredential } from './owner-restrict.js';
import { applyPolicy, briefFor, type PolicySnapshot, receiptOf, requireAllowed } from './policy-apply.js';
import { a2aQueueTarget, abandonQueue, admitQueue, type QueueRecheck, startedQueue } from './queue-admit.js';
import { type A2aAgent, A2aError, type A2aTransportDeps, callA2aAgent, credentialHeaders, isRecord } from './client-transport.js';

export const RUN_LIMIT_MS = 10 * 60_000;
export const RETRY_DELAY_MS = 1_000;
export const POLL_MS = 2_000;
/** The longest pause between two looks while the agent does not answer them. */
const SLOW_POLL_MS = 30_000;
export const PARENT_CHECK_MS = 10_000;
const POLL_TIMEOUT_MS = 30_000;
const CANCEL_TIMEOUT_MS = 10_000;
const MAX_ID_LENGTH = 1_000;

export interface SendClientRequest {
  /** The id of a registered agent. */
  agentId: string;
  task: string;
  issueId: string;
  /** Who gets the report. */
  parentId: string | null;
  /** From the credential of the request; `source` names the door it came through. */
  caller: { kind: string; id: string; source: string };
  /** The parent, when Overdeck knows such an agent or conversation; only then the agent is told. */
  knownParentId: string | null;
  freshContext?: boolean;
  name?: string;
  /** Its row in the delegation log (PAN-8211). */
  delegationId?: string | null;
  /** Asked just before the send (PAN-8208); it throws when the agent may not get this work any more. */
  confirm?: () => Promise<void>;
  /** The policy that this job was matched with (PAN-8209). Absent: the policy as it is now. A door never takes it from a request. */
  policy?: PolicySnapshot;
  /** What is asked again when the job had to wait for a place (PAN-8212). Absent: only whether its parent is still there. */
  recheck?: QueueRecheck;
}

/** What is kept of a waiting job until its turn. */
export type QueuedClientRequest = Omit<SendClientRequest, 'confirm' | 'policy' | 'delegationId'>;

export interface SendClientDeps extends A2aTransportDeps {
  reserveBudget?: (worker: { id: string; issueId: string; agentId: string }) => Promise<unknown>;
  releaseBudget?: (id: string) => Promise<void>;
  parentGone?: (parentId: string) => Promise<boolean | null>;
  /** The worker id of a job that waited and has its place now. Only `queue-drain.ts` sets it. */
  turnOf?: string;
}

/** An unknown price under a hard budget needs the operator's word, as for a model without a price (PAN-7866). */
const reserveBudget = ({ id, issueId, agentId }: { id: string; issueId: string; agentId: string }): Promise<unknown> =>
  admitDelegatedGroup({ issueId, groupId: id, launch: `worker ${id} at the external agent ${agentId}`, members: [{ agentId: id, role: 'worker', model: `a2a:${agentId}` }] });

interface Run {
  id: string;
  agent: A2aAgent;
  receipt: RemoteStandIn;
  a2a: A2aRun;
  /** The message to send; null for a run that was found after a restart. */
  message: Record<string, unknown> | null;
  /** Aborted by a stop, with the reason a waiting parent reads. */
  stop: AbortController;
  /** Aborted by a stop or when the time is over. */
  signal: AbortSignal;
  deps: SendClientDeps;
}

type Reply = { kind: 'message'; message: Record<string, unknown> } | { kind: 'task'; task: Record<string, unknown>; state: string };

interface Ending {
  outcome: A2aOutcome;
  status: WorkerReportStatus;
  body: string;
  files?: readonly WorkerReportFile[];
}

const running = new Map<string, { run: Run; done: Promise<void> }>();

/** Start one run, or put it in the line of the agent; then it has a `queue`. Throws `A2aError` or a budget refusal before anything is written or sent. */
export async function sendClient(request: SendClientRequest, deps: SendClientDeps = {}): Promise<{ id: string; agentId: string; done: Promise<void>; queue?: DelegationQueueTicket }> {
  const agent = await findClientAgent(request.agentId);
  const policy = request.policy ?? await applyPolicy({ issueId: request.issueId });
  requireAllowed(policy, `a2a/${agent.id}`);
  await requireNoCredential(request.task);
  await credentialHeaders(agent.endpoint, agent, deps);
  const issueId = request.issueId.toUpperCase();
  const { kind, id: principalId, source } = request.caller;
  const contextKey = contextKeyOf({ principal: { kind, id: principalId }, agent, parentId: request.parentId, issueId });

  const id = deps.turnOf ?? await allocateWorkerId(issueId);
  try {
    if (deps.turnOf === undefined) {
      const { confirm: _confirm, policy: _policy, delegationId = null, ...kept } = request;
      const admission = admitQueue({ workerId: id, delegationId, target: a2aQueueTarget(agent), request: { ...kept, agentId: agent.id, issueId } satisfies QueuedClientRequest });
      if (admission.state === 'waiting') {
        const { ticket } = admission;
        await writeQueuedFacts({ id, issueId, parentId: request.parentId, name: request.name ?? null, target: ticket.target, queuedAt: ticket.queuedAt });
        return { id, agentId: agent.id, done: Promise.resolve(), queue: ticket };
      }
    }
    await (deps.reserveBudget ?? reserveBudget)({ id, issueId, agentId: agent.id });
    await request.confirm?.();
    if (!ledgerLog.admit(request.delegationId ?? null, id)) throw new DelegationCanceledError();
    ledgerLog.governed(request.delegationId ?? null, receiptOf(policy, 'external'));
    const startedAt = new Date();
    const createdAt = startedAt.toISOString();
    if (request.freshContext) await storeContext(contextKey, { contextId: null, taskId: null }, createdAt);
    const context = await readContext(contextKey);
    const a2a: A2aRun = {
      agentId: agent.id, registeredAt: agent.registeredAt, messageId: randomUUID(), taskId: null, contextKey,
      deadlineAt: new Date(startedAt.getTime() + RUN_LIMIT_MS).toISOString(), outcome: null, endedAt: null,
    };
    const receipt: RemoteStandIn = {
      v: 1, environmentId: A2A_ENVIRONMENT, label: agent.id, remoteId: agent.id, parentId: request.parentId, issueId, createdAt,
      state: 'running', lastSeq: 0, lastSeenAt: null, lastAssistantMessage: null, idleAgeMs: null, unreachableSince: null, a2a,
      ...(request.name ? { name: request.name } : {}),
    };
    await writeRemoteStandIn(id, receipt);
    startedQueue(id);
    const message = {
      messageId: a2a.messageId,
      role: 'ROLE_USER',
      ...(context.contextId === null ? {} : { contextId: context.contextId }),
      ...(context.taskId === null ? {} : { taskId: context.taskId }),
      parts: [{ text: briefFor(policy, request.task, 'external') }],
      metadata: { via: 'overdeck', caller: { kind, id: principalId, source }, parent: request.knownParentId, issue: issueId },
    };
    return { id, agentId: agent.id, done: start(id, agent, receipt, a2a, message, deps) };
  } catch (error) {
    abandonQueue(id, error instanceof Error ? error.message : String(error));
    // Somebody may wait for one that stood in line, and reads there why it did not start.
    if (deps.turnOf === undefined) await removeAgentStateDir(workerDir(id), agentsRoot()).catch(() => undefined);
    await (deps.releaseBudget ?? releaseUnlaunched)(id).catch(() => undefined);
    throw error;
  }
}

function start(id: string, agent: A2aAgent, receipt: RemoteStandIn, a2a: A2aRun, message: Run['message'], deps: SendClientDeps): Promise<void> {
  const stop = new AbortController();
  const time = new AbortController();
  const timer = setTimeout(() => time.abort(), Math.max(0, Date.parse(a2a.deadlineAt) - Date.now()));
  const run: Run = { id, agent, receipt, a2a, message, stop, signal: AbortSignal.any([stop.signal, time.signal]), deps };
  const done = follow(run)
    .catch((error: unknown) => console.warn(`[a2a] the run of ${id} could not be recorded: ${error instanceof Error ? error.message : 'unknown error'}`))
    .finally(() => {
      clearTimeout(timer);
      unwatch();
      running.delete(id);
    });
  const unwatch = watchParent(run);
  running.set(id, { run, done });
  return done;
}

/** Stop the run when its parent has ended: nobody would read the report. Two checks in a row must say so. */
function watchParent({ receipt: { parentId }, stop, deps }: Run): () => void {
  if (parentId === null) return () => {};
  let timer: NodeJS.Timeout;
  let gone = 0;
  let over = false;
  const next = () => {
    timer = setTimeout(() => void check(), PARENT_CHECK_MS);
    timer.unref?.();
  };
  const check = async () => {
    gone = await (deps.parentGone ?? defaultParentGone)(parentId).catch(() => null) === true ? gone + 1 : 0;
    if (over) return;
    if (gone >= 2) stop.abort(PARENT_ENDED);
    else next();
  };
  next();
  return () => {
    over = true;
    clearTimeout(timer);
  };
}
const PARENT_ENDED = 'parent ended';

async function follow(run: Run): Promise<void> {
  let ending: Ending;
  try {
    ending = await converse(run);
  } catch (error) {
    ending = await endingOfFailure(run, error);
  }
  if (ending.outcome === 'stopped') {
    await save(run, { state: 'stopped', unreachableSince: null, lastAssistantMessage: ending.body }, { outcome: 'stopped', endedAt: new Date().toISOString() });
    return;
  }
  const seq = await writeWorkerReport(run.id, { status: ending.status, body: ending.body, files: ending.files });
  await save(run, { state: 'exited', unreachableSince: null, lastSeq: seq }, { outcome: ending.outcome, endedAt: new Date().toISOString() });
}

async function save(run: Run, fields: Partial<RemoteStandIn>, a2a: Partial<A2aRun> = {}): Promise<void> {
  run.a2a = { ...run.a2a, ...a2a };
  run.receipt = { ...run.receipt, ...fields, a2a: run.a2a };
  await writeRemoteStandIn(run.id, run.receipt);
}

async function converse(run: Run): Promise<Ending> {
  let reply: Reply | null = run.a2a.taskId === null ? await deliver(run) : await look(run, run.a2a.taskId);
  let misses = 0;
  for (;;) {
    if (reply?.kind === 'message') return completed(run.agent, await partsClient(run.id, run.agent.id, reply.message));
    const ending = reply && await endingOfTask(run, reply);
    if (ending) return ending;
    misses = reply ? 0 : misses + 1;
    await pause(Math.min(POLL_MS * 2 ** misses, SLOW_POLL_MS), run.signal);
    reply = await look(run, run.a2a.taskId!);
  }
}

/** Send the message, and once more after a 502. */
async function deliver(run: Run): Promise<Reply> {
  const body = { message: run.message!, configuration: { returnImmediately: true } };
  const send = () => callA2aAgent(run.agent, { method: 'SendMessage', body }, run.signal, run.deps);
  let result: Record<string, unknown>;
  try {
    result = await send();
  } catch (error) {
    if (!(error instanceof A2aError) || error.code !== 'bad-gateway') throw error;
    // The first try can have reached the agent. It gets the same id, so a second copy is not new work.
    await pause(RETRY_DELAY_MS, run.signal);
    result = await send().catch((second: unknown) => {
      // Whatever the second try says, the first one can have arrived.
      if (!(second instanceof A2aError) || second.mayHaveArrived) throw second;
      throw new A2aError('bad-gateway', `${error.message} The second try failed too.`);
    });
  }
  const reply = decodeReply(run.agent, result);
  const contextId = idIn(reply.kind === 'task' ? reply.task : reply.message, 'contextId');
  if (reply.kind === 'task') await save(run, { lastSeenAt: new Date().toISOString() }, { taskId: idIn(reply.task, 'id') });
  if (contextId !== null) await keepContext(run, contextId, reply);
  return reply;
}

/** Read the task; null while the agent cannot be reached. */
async function look(run: Run, taskId: string): Promise<Reply | null> {
  const now = new AbortController();
  const timer = setTimeout(() => now.abort(), POLL_TIMEOUT_MS);
  try {
    const task = await callA2aAgent(run.agent, { method: 'GetTask', taskId }, AbortSignal.any([run.signal, now.signal]), run.deps);
    const reply = decodeReply(run.agent, { task });
    if (reply.kind !== 'task' || reply.task['id'] !== taskId) throw malformed(run.agent);
    await save(run, { lastSeenAt: new Date().toISOString(), unreachableSince: null });
    const contextId = idIn(reply.task, 'contextId');
    if (contextId !== null) await keepContext(run, contextId, reply);
    return reply;
  } catch (error) {
    if (run.signal.aborted || !(error instanceof A2aError) || !PASSING.has(error.code)) throw error;
    // The other two are answers: the agent's side is there, or this side did not ask.
    if (run.receipt.unreachableSince === null && error.code !== 'not-now' && error.code !== 'queue-full') await save(run, { unreachableSince: new Date().toISOString() });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Failures of a look that can be over at the next one. */
const PASSING: ReadonlySet<string> = new Set(['unreachable', 'disconnected', 'timeout', 'bad-gateway', 'server-error', 'not-now', 'queue-full']);

const keepContext = (run: Run, contextId: string, reply: Reply): Promise<void> =>
  storeContext(run.a2a.contextKey, { contextId, taskId: reply.kind === 'task' && reply.state === 'INPUT_REQUIRED' ? run.a2a.taskId : null }, run.receipt.createdAt);

const malformed = (agent: A2aAgent): A2aError => new A2aError('malformed-response', `${agent.id} answered with something that is not an A2A task or message.`);
const STATES: ReadonlySet<string> = new Set(['SUBMITTED', 'WORKING', 'COMPLETED', 'FAILED', 'CANCELED', 'REJECTED', 'INPUT_REQUIRED', 'AUTH_REQUIRED']);

function idIn(value: Record<string, unknown>, field: string): string | null {
  const id = value[field];
  return typeof id === 'string' && id !== '' && id.length <= MAX_ID_LENGTH ? id : null;
}

function decodeReply(agent: A2aAgent, { task, message }: Record<string, unknown>): Reply {
  if (isRecord(message) && task === undefined && Array.isArray(message['parts'])) return { kind: 'message', message };
  if (!isRecord(task) || message !== undefined || idIn(task, 'id') === null || !isRecord(task['status'])) throw malformed(agent);
  const state = String(task['status']['state']).replace(/^TASK_STATE_/, '');
  if (!STATES.has(state)) throw malformed(agent);
  return { kind: 'task', task, state };
}

/** What each end of a task means here, and what Overdeck says above the agent's answer. */
const ENDINGS: Readonly<Record<string, { outcome: A2aOutcome; status: WorkerReportStatus; says: (agent: string) => string }>> = {
  FAILED: { outcome: 'failed', status: 'failed', says: (agent) => `${agent} says that the task failed.` },
  REJECTED: { outcome: 'rejected', status: 'failed', says: (agent) => `${agent} did not take the task.` },
  CANCELED: { outcome: 'canceled', status: 'failed', says: (agent) => `The task was canceled at ${agent}.` },
  INPUT_REQUIRED: { outcome: 'needs-input', status: 'blocked', says: (agent) => `${agent} needs an answer. Send it to the same agent without a fresh context, and it goes on with this task.` },
  AUTH_REQUIRED: { outcome: 'needs-sign-in', status: 'blocked', says: (agent) => `${agent} needs a sign-in that only the operator can do. Overdeck did not open any address from the answer.` },
};

async function endingOfTask({ id, agent }: Run, { state, task }: Reply & { kind: 'task' }): Promise<Ending | null> {
  if (state === 'COMPLETED') return completed(agent, await partsClient(id, agent.id, task));
  const ending = ENDINGS[state];
  if (!ending) return null;
  const { body, files, problem } = await partsClient(id, agent.id, task);
  const lost = problem === null ? '' : ` Its answer could not be used in full: ${problem} No file was saved.`;
  return { outcome: ending.outcome, status: ending.status, body: `${ending.says(agent.id)}${lost}\n\n${body}`, files };
}

const completed = (agent: A2aAgent, { body, files, problem }: ClientParts): Ending => (problem === null
  ? { outcome: 'completed', status: 'done', body, files }
  : { outcome: 'failed', status: 'failed', body: `${agent.id} finished, but its answer could not be used in full: ${problem} No file was saved.\n\n${body}` });

async function endingOfFailure(run: Run, error: unknown): Promise<Ending> {
  const { agent, a2a } = run;
  const stopped = run.stop.signal.reason === PARENT_ENDED ? 'Stopped, because its parent has ended' : 'Stopped';
  // Nobody follows the task from here on, so the agent is asked to end it.
  const canceled = a2a.taskId === null || (error instanceof A2aError && error.code === 'task-not-found') ? ''
    : await cancel(run, a2a.taskId) ? 'It confirmed that the task is canceled.' : 'It did not confirm that it canceled the task, so it can still work on it.';
  if (run.signal.aborted && a2a.taskId !== null) {
    return run.stop.signal.aborted
      ? { outcome: 'stopped', status: 'failed', body: `${stopped}. ${canceled}` }
      : { outcome: 'timed-out', status: 'failed', body: `${agent.id} took the task and did not finish it within ${RUN_LIMIT_MS / 60_000} minutes. ${canceled}` };
  }
  if (run.stop.signal.aborted && error instanceof A2aError && error.code === 'queue-full') return { outcome: 'stopped', status: 'failed', body: `${stopped}, before anything was sent to ${agent.id}.` };
  if (run.stop.signal.aborted) return { outcome: 'stopped', status: 'failed', body: `${stopped}, before ${agent.id} confirmed the task, so it can still work on it.` };
  if (!(error instanceof A2aError)) {
    console.warn(`[a2a] the run of ${run.id} failed: ${error instanceof Error ? error.name : 'unknown error'}`);
    return { outcome: a2a.taskId === null ? 'unknown-delivery' : 'lost', status: 'failed', body: `Overdeck failed while it followed the task at ${agent.id}. Check with the agent before you send it again.` };
  }
  if (a2a.taskId !== null) return { outcome: 'lost', status: 'failed', body: `${error.message} The agent had taken the task, and its result is not known. ${canceled}`.trimEnd() };
  return error.mayHaveArrived
    ? { outcome: 'unknown-delivery', status: 'failed', body: `${error.message} It is not known whether the task arrived. Check with the agent before you send it again.` }
    : { outcome: 'not-delivered', status: 'failed', body: error.message };
}

/** Ask the agent to end the task. True only when it says that it did. */
async function cancel(run: Run, taskId: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CANCEL_TIMEOUT_MS);
  try {
    const reply = decodeReply(run.agent, { task: await callA2aAgent(run.agent, { method: 'CancelTask', taskId }, controller.signal, run.deps) });
    return reply.kind === 'task' && reply.state === 'CANCELED';
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const leave = () => {
      clearTimeout(timer);
      reject(new A2aError('timeout', 'The time for the task is over.'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', leave);
      resolve();
    }, ms);
    if (signal.aborted) leave();
    else signal.addEventListener('abort', leave, { once: true });
  });
}

/**
 * Stop a run and ask the agent to cancel its task. False for a worker that is
 * no run of an external agent, or that ended before.
 */
export async function stopClientRun(id: string, deps: SendClientDeps = {}): Promise<boolean> {
  if (!running.has(id)) await resume(id, deps);
  const held = running.get(id);
  if (!held) return false;
  held.run.stop.abort();
  await held.done;
  return (await readRemoteStandIn(id))?.state === 'stopped';
}

/** After a start of the dashboard: go on with every run that was open, without sending anything again. */
export async function resumeClientRuns(deps: SendClientDeps = {}): Promise<void> {
  for (const { localId, standIn } of await listRemoteStandIns()) {
    if (standIn.a2a && standIn.state === 'running') await resume(localId, deps);
  }
}

async function resume(id: string, deps: SendClientDeps): Promise<void> {
  const receipt = await readRemoteStandIn(id);
  if (!receipt?.a2a || receipt.state !== 'running' || running.has(id)) return;
  const { a2a } = receipt;
  const end = async (outcome: A2aOutcome, body: string): Promise<void> => {
    // The process can have ended between the report and the receipt.
    if (await latestWorkerReport(id) === null) await writeWorkerReport(id, { status: 'failed', body });
    await writeRemoteStandIn(id, { ...receipt, state: 'exited', unreachableSince: null, a2a: { ...a2a, outcome, endedAt: new Date().toISOString() } });
  };
  if (await latestWorkerReport(id) !== null) return end(a2a.outcome ?? 'lost', '');
  if (a2a.taskId === null) {
    return end('unknown-delivery', `Overdeck stopped while it sent the task to ${a2a.agentId}. It is not known whether the task arrived. Check with the agent before you send it again.`);
  }
  const agent = await findClientAgent(a2a.agentId).catch(() => null);
  if (agent?.registeredAt !== a2a.registeredAt) {
    return end('lost', `The registration of ${a2a.agentId} was removed or changed while it worked on the task, so its result is not known.`);
  }
  void start(id, agent, receipt, a2a, null, deps);
}

/** Whether `id` is a run of an external agent. */
export async function isClientRun(id: string): Promise<boolean> {
  return isWorkerId(id) && (await readRemoteStandIn(id))?.a2a !== undefined;
}
