/**
 * Self worker routes (PAN-4938, PAN-4927 W-DEL1): an agent delegates a worker
 * on its own issue and follows the workers it started.
 *
 * - `POST /api/self/workers { task, harness?, model?, effort?, readOnly?, name?, machine?, needs?, chrome? }`
 *   (`operate`, D-1) → `fleet-work.handleFleetWorker` with `issueId` = the
 *   caller's issue and `parentId` = `workerParentOf(caller)` (D-2). Body
 *   `issueId` and `parentId` are never read. A caller without an issue gets
 *   409 `no-issue`. Answers `{ workerId, machine, remote, reason, next }`,
 *   `next` being the `task_wait` call to make. `chrome: true` (PAN-7838) starts
 *   a helper in the operator's own Chrome here, and never reaches the fleet
 *   door: only an agent on this machine may start one.
 *   `a2a: <agent>` with `freshContext` (PAN-8205) sends the task to a registered
 *   external agent (`a2a-workers.ts`) and never reaches the fleet door either.
 *   `capabilities`, `target` and `taskType` (PAN-8208) choose who gets the task by what it can do:
 *   `workers.ts` `startMatchedWorker`, which also starts it.
 *   The request gets its row in the delegation log (PAN-8211) before any check,
 *   and the id goes on to the door that starts the work.
 * - `POST /api/self/workers/:id/stop` (`operate`, PAN-8205) ends a run at an
 *   external agent that the caller started; any other worker has its own route.
 * - `GET /api/self/workers/:id/files/:name` (`read:state`, PAN-8205) serves a file
 *   that such a run brought back.
 * - `GET /api/self/workers/:id/wait?afterSeq=<n>&timeoutMs=<1..50000>`
 *   (`read:state`, D-3, D-5) → `worker/wait-any.waitForAnyWorker` for one of
 *   the caller's workers, local or a stand-in, for at most 50 s. Answers
 *   `done` with the report, `ended` (`exited-without-report` or
 *   `idle-without-report`) with the last assistant message, or `running` with
 *   `next`. The startup grace is what remains of 60 s since the worker's
 *   launch, so a worker that died before this chunk began is judged at once.
 * - `GET /api/self/workers` (`read:state`, D-6) → `{ workers }`: the caller's
 *   local workers and stand-ins, each a `SelfWorkerEntry` with live state,
 *   idle age and the newest report's seq, time and status (no body).
 * - `GET /api/self/workers/:id` (`read:state`, D-6) → one `SelfWorkerEntry`.
 *
 * Under a hard budget a running wait answer and each entry also carry
 * `reservation` (PAN-7866): what the worker reserved, what it recorded, and when
 * it was asked for a checkpoint.
 *
 * While every place at the target is taken (PAN-8212), the answer of a start, of a wait and each entry carry `queue`: the limit, how
 * many work there, the caller's own position and until when it waits. They name nobody else.
 *
 * Ownership (D-3): a worker is the caller's when its `worker.json` or its
 * stand-in `remote.json` names `workerParentOf(caller)` as parent
 * (case-insensitive). Any other id, including another agent's worker,
 * answers 404 `unknown-worker`.
 *
 * Auth: the route-scope table judges the scope; the handler then requires an
 * agent token (`self-caller.ts`), so every other credential gets 403
 * `not-an-agent-token` and a token whose agent is gone gets 404 `agent-gone`.
 * The agent, its issue and the worker's parent come from the token only.
 */
import { type DelegationQueueTicket, permissionWaitLabel, type WorkerReservation } from '@overdeck/contracts';
import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/http';

import { idleAgeMs, isAlive, isConfirmedDead, type LivenessVerdict } from '../../../lib/agents/liveness.js';
import { readWorkerFacts } from '../../../lib/agents/worker/facts.js';
import { isWorkerId } from '../../../lib/agents/worker/ids.js';
import { listWorkers } from '../../../lib/agents/worker/list.js';
import { readQueuedFacts, stillQueued } from '../../../lib/agents/worker/queued.js';
import { type A2aOutcome, listRemoteStandIns, readRemoteStandIn, type RemoteStandIn } from '../../../lib/agents/worker/remote-standin.js';
import { latestWorkerReport, type WorkerReport, type WorkerReportStatus } from '../../../lib/agents/worker/report.js';
import { WAIT_STARTUP_GRACE_MS, waitForWorkerReport, type WaitOptions, type WaitOutcome } from '../../../lib/agents/worker/wait.js';
import { type StartWorkerOptions, startWorker } from '../../../lib/agents/worker/start.js';
import { waitForAnyWorker } from '../../../lib/agents/worker/wait-any.js';
import { openReservationOf } from '../../../lib/cloister/budget-reservations.js';
import { budgetRefusalResponse } from '../../../lib/cloister/factory-limits-gate.js';
import { stopClientRun } from '../../../lib/fleet/client-send.js';
import { openDelegation, recordAnswer } from '../../../lib/fleet/log-open.js';
import { policyRefusalResponse } from '../../../lib/fleet/policy-apply.js';
import { type QueueGrant, queueTicketOf } from '../../../lib/fleet/queue-admit.js';
import { cancelWaiting } from '../../../lib/fleet/queue-drain.js';

import { channelOfRequest } from '../channel-peer.js';
import { jsonResponse } from '../http-helpers.js';
import { grantOf } from '../queue-grant.js';
import { buildNeedsYou } from '../services/needs-you-feed.js';
import { type SelfCaller, type SelfCallerDeps, selfCallerFromCredential, workerParentOf } from '../self-caller.js';
import { type DashboardCredential, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { clientFileResponse, handleA2aWorkerStart } from './a2a-workers.js';
import { type FleetCaller, fleetCaller, handleFleetWorker, readFleetBody } from './fleet-work.js';
import { httpHandler } from './http-handler.js';
import { isolatedLaunchRefusal } from '../isolated-agent-fence.js';
import { refuseFleetRequest } from './machines-fleet.js';
import { readJsonResponse } from './machines-work.js';
import { parseWaitTimeoutMs, type SelfRouteResult } from './self-jobs.js';
import { ownerWrites } from '../services/managed-bots/write-route.js';
import { asksForMatch, type MatchedWorkerDeps, matchInputs, parseStartWorkerBody, startMatchedWorker, startingNow } from './workers.js';

export const NO_ISSUE = { code: 'no-issue', error: 'delegate_task needs an issue; use start_conversation' } as const;
export const UNKNOWN_WORKER = { code: 'unknown-worker', error: 'no such worker' } as const;
const BAD_TIMEOUT = { code: 'bad-timeout', error: 'timeoutMs must be an integer from 1 to 50000' } as const;
const BAD_AFTER_SEQ = { code: 'bad-after-seq', error: 'afterSeq must be a non-negative integer' } as const;

export interface OwnedWorker {
  id: string;
  issueId: string;
  name: string | null;
  launchedAt: string;
  remote: RemoteStandIn | null;
  /** PAN-8212: it stood in the line of its target and was never started, or not yet. */
  queued?: true;
}

export interface OwnedWorkerDeps {
  readFacts?: typeof readWorkerFacts;
  readStandIn?: typeof readRemoteStandIn;
}

const sameParent = (parentId: string | null | undefined, caller: SelfCaller): boolean =>
  typeof parentId === 'string' && parentId.toLowerCase() === workerParentOf(caller).toLowerCase();

/** D-3: the worker when `caller` is its parent (local worker.json or stand-in remote.json), else null. */
export async function ownedWorker(id: string, caller: SelfCaller, deps: OwnedWorkerDeps = {}): Promise<OwnedWorker | null> {
  if (!isWorkerId(id)) return null;
  const facts = await (deps.readFacts ?? readWorkerFacts)(id);
  if (facts && sameParent(facts.parentId, caller)) {
    return { id, issueId: facts.issueId, name: facts.name, launchedAt: facts.startedAt, remote: null };
  }
  const standIn = await (deps.readStandIn ?? readRemoteStandIn)(id);
  if (standIn && sameParent(standIn.parentId, caller)) {
    return { id, issueId: standIn.issueId, name: standIn.name ?? null, launchedAt: standIn.createdAt, remote: standIn };
  }
  const queued = facts || standIn ? null : await readQueuedFacts(id);
  return queued && sameParent(queued.parentId, caller) ? { id, issueId: queued.issueId, name: queued.name, launchedAt: queued.queuedAt, remote: null, queued: true } : null;
}

/** Optional worker fields copied as-is from the body; `handleFleetWorker` validates them. */
const PASSED_FIELDS = ['model', 'harness', 'effort', 'readOnly', 'name', 'machine', 'needs'] as const;

export interface SelfWorkerStartDeps {
  caller?: SelfCallerDeps;
  startFleetWorker?: (body: Record<string, unknown>, caller: FleetCaller) => Promise<HttpServerResponse.HttpServerResponse>;
  startChromeHelper?: (options: StartWorkerOptions) => Promise<{ id: string; queue?: DelegationQueueTicket }>;
  startA2aWorker?: typeof handleA2aWorkerStart;
  matched?: Omit<MatchedWorkerDeps, 'caller'>;
}

async function startChromeHelper(body: Record<string, unknown>, parentId: string, delegationId: string | null, grant: QueueGrant | null, deps: SelfWorkerStartDeps): Promise<SelfRouteResult> {
  if (body['machine'] !== undefined || body['needs'] !== undefined) {
    return { status: 400, body: { error: "chrome cannot be combined with machine or needs: the helper uses the operator's Chrome on this machine" } };
  }
  const parsed = parseStartWorkerBody(body);
  if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
  try {
    const { id, queue }: { id: string; queue?: DelegationQueueTicket } = await (deps.startChromeHelper ?? startWorker)({ ...parsed.value, parentId, chrome: true, delegationId, recheck: { grant } });
    return { status: 200, body: { workerId: id, remote: false, reason: null, ...(queue ? { queue } : {}), next: { tool: 'task_wait', arguments: { workerId: id } } } };
  } catch (error) {
    const refusal = budgetRefusalResponse(error) ?? policyRefusalResponse(error);
    if (refusal) return { status: refusal.status, body: { ...refusal.body } };
    return { status: 400, body: { error: error instanceof Error ? error.message : String(error) } };
  }
}

/** `POST /api/self/workers`. */
export async function handleSelfWorkerStart(
  credential: DashboardCredential | null,
  raw: unknown,
  deps: SelfWorkerStartDeps = {},
): Promise<SelfRouteResult> {
  const resolved = selfCallerFromCredential(credential, deps.caller);
  if (!resolved.ok) return { status: resolved.status, body: resolved.body };
  const { caller } = resolved;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { status: 400, body: { error: 'body must be an object' } };
  const input = raw as Record<string, unknown>;
  const task = input['task'];
  // Before the first check, so that a refusal has a row too. A request without a task asks for nothing.
  // Field by field: the body must not say who asks. Only the credential does.
  const { model, harness, machine, needs, a2a, readOnly, chrome, capabilities, target } = input;
  const delegationId = typeof task === 'string' && task.trim()
    ? await openDelegation({ issueId: caller.issueId, parentId: workerParentOf(caller), task, model, harness, machine, needs, a2a, readOnly, chrome, capabilities, target, ...(asksForMatch(input) ? { inputs: matchInputs(input) } : {}) })
    : null;
  return recordAnswer(delegationId, () => startSelfWorker(credential, caller, input, delegationId, deps), (answer) => answer);
}

async function startSelfWorker(
  credential: DashboardCredential | null,
  caller: SelfCaller,
  input: Record<string, unknown>,
  delegationId: string | null,
  deps: SelfWorkerStartDeps,
): Promise<SelfRouteResult> {
  if (caller.issueId === null) return { status: 409, body: NO_ISSUE };
  // PAN-5754: what an isolated agent starts stays isolated.
  const launchRefusal = isolatedLaunchRefusal(credential, input);
  if (launchRefusal) return { status: 403, body: launchRefusal };
  const task = input['task'];
  if (typeof task !== 'string' || !task.trim()) return { status: 400, body: { error: 'task is required' } };
  const body: Record<string, unknown> = { issueId: caller.issueId, prompt: task, parentId: workerParentOf(caller) };
  for (const field of PASSED_FIELDS) {
    if (input[field] !== undefined) body[field] = input[field];
  }
  if (asksForMatch(input)) {
    const { capabilities, target, taskType, account, a2a, freshContext, chrome } = input;
    const answer = await startMatchedWorker(credential, { ...body, capabilities, target, taskType, account, a2a, freshContext, chrome }, { ...deps.matched, caller: deps.caller }, delegationId);
    if (answer.status !== 200) return answer;
    const { id, ...started } = answer.body as { id: string };
    return { status: 200, body: { workerId: id, ...started, next: { tool: 'task_wait', arguments: { workerId: id } } } };
  }
  if (input['a2a'] !== undefined || input['freshContext'] !== undefined) {
    const answer = await (deps.startA2aWorker ?? handleA2aWorkerStart)(credential, { ...body, a2a: input['a2a'], freshContext: input['freshContext'], chrome: input['chrome'] }, {}, delegationId);
    if (answer.status !== 200) return answer;
    const { id, ...sent } = answer.body as { id: string };
    return { status: 200, body: { workerId: id, ...sent, next: { tool: 'task_wait', arguments: { workerId: id } } } };
  }
  if (input['chrome'] !== undefined && typeof input['chrome'] !== 'boolean') return { status: 400, body: { error: 'chrome must be true or false' } };
  if (input['chrome'] === true) return startChromeHelper(body, workerParentOf(caller), delegationId, grantOf(credential), deps);
  // A token credential always yields a fleet caller.
  const fleet = fleetCaller(credential, undefined)!;
  const answer = readJsonResponse(await (deps.startFleetWorker ?? handleFleetWorker)(body, { ...fleet, delegationId }));
  if (answer.status !== 200) return answer;
  const started = answer.body as { id: string; machine: unknown; remote: unknown; reason: unknown; queue?: unknown };
  return {
    status: 200,
    body: {
      workerId: started.id,
      machine: started.machine,
      remote: started.remote,
      reason: started.reason,
      ...(started.queue ? { queue: started.queue } : {}),
      next: { tool: 'task_wait', arguments: { workerId: started.id } },
    },
  };
}

export interface SelfWorkerWaitDeps extends OwnedWorkerDeps {
  caller?: SelfCallerDeps;
  wait?: (id: string, options: WaitOptions) => Promise<WaitOutcome>;
  now?: () => number;
  reservationOf?: (id: string) => WorkerReservation | null;
  approvalWait?: (id: string) => Promise<string | null>;
  ticketOf?: typeof queueTicketOf;
}

const defaultWait = (id: string, options: WaitOptions): Promise<WaitOutcome> => waitForAnyWorker(id, options, waitForWorkerReport);

/** `GET /api/self/workers/:id/wait?afterSeq=<n>&timeoutMs=<1..50000>`. */
export async function handleSelfWorkerWait(
  credential: DashboardCredential | null,
  id: string,
  rawAfterSeq: string | null,
  rawTimeout: string | null,
  signal?: AbortSignal,
  deps: SelfWorkerWaitDeps = {},
): Promise<SelfRouteResult> {
  const resolved = selfCallerFromCredential(credential, deps.caller);
  if (!resolved.ok) return { status: resolved.status, body: resolved.body };
  const timeout = parseWaitTimeoutMs(rawTimeout);
  if (!timeout.ok) return { status: 400, body: BAD_TIMEOUT };
  if (rawAfterSeq !== null && !/^\d{1,9}$/.test(rawAfterSeq)) return { status: 400, body: BAD_AFTER_SEQ };
  const afterSeq = rawAfterSeq === null ? undefined : Number(rawAfterSeq);
  const owned = await ownedWorker(id, resolved.caller, deps);
  if (!owned) return { status: 404, body: UNKNOWN_WORKER };
  const now = deps.now ?? Date.now;
  // D-5: each chunk is a new wait, so the startup grace counts from the worker's launch, not the chunk.
  const launchedAtMs = Date.parse(owned.launchedAt);
  const startupGraceMs = Number.isFinite(launchedAtMs) ? Math.max(0, WAIT_STARTUP_GRACE_MS - (now() - launchedAtMs)) : WAIT_STARTUP_GRACE_MS;
  const outcome = await (deps.wait ?? defaultWait)(id, { afterSeq, timeoutMs: timeout.value, startupGraceMs, signal });
  switch (outcome.kind) {
    case 'report':
      return { status: 200, body: { status: 'done', workerId: id, report: outcome.report } };
    case 'timeout': {
      const approvalWait = owned.remote ? null : await (deps.approvalWait ?? workerApprovalWait)(id);
      const reservation = (deps.reservationOf ?? openReservationOf)(id);
      const queue = owned.queued ? (deps.ticketOf ?? queueTicketOf)(id) : null;
      return {
        status: 200,
        body: { status: 'running', workerId: id, ...(queue ? { queue } : {}), ...(approvalWait ? { approvalWait } : {}), ...(reservation ? { reservation } : {}), next: { tool: 'task_wait', arguments: { workerId: id, ...(afterSeq !== undefined ? { afterSeq } : {}) } } },
      };
    }
    default:
      return {
        status: 200,
        body: { status: 'ended', workerId: id, kind: outcome.kind, lastAssistantMessage: outcome.lastAssistantMessage, transcriptPath: outcome.transcriptPath },
      };
  }
}

export interface SelfWorkerEntry {
  id: string;
  issueId: string;
  name: string | null;
  startedAt: string;
  remote: { environmentId: string; label: string } | null;
  /** PAN-8213: a change that the one agent with write access makes; `outcome` is null until it is over. */
  ownerWrite?: { outcome: A2aOutcome | null };
  /** PAN-8205: the external agent that has the task. `connection` tells a break in the line from work that goes on. */
  a2a?: { agent: string; connection: 'connected' | 'disconnected'; outcome: A2aOutcome | null };
  /** `waiting`: it stands in the line of its target (PAN-8212); `queue` says where. */
  state: 'running' | 'waiting' | 'exited' | 'stopped' | 'unknown';
  queue?: DelegationQueueTicket;
  idleAgeMs: number | null;
  /** PAN-7057: "Waiting for approval, 22 h" while a tool call of the worker waits for permission; the worker is mid-turn, not finished. */
  approvalWait: string | null;
  latestReport: { seq: number; at: string; status: WorkerReportStatus } | null;
  /** PAN-7866: its open budget reservation; absent without one. */
  reservation?: WorkerReservation;
}

export interface SelfWorkerReadDeps extends OwnedWorkerDeps {
  caller?: SelfCallerDeps;
  listWorkers?: typeof listWorkers;
  listStandIns?: typeof listRemoteStandIns;
  isAlive?: (id: string) => Promise<LivenessVerdict>;
  idleAgeMs?: (id: string) => number | null;
  latestReport?: (id: string) => Promise<WorkerReport | null>;
  approvalWait?: (id: string) => Promise<string | null>;
  reservationOf?: (id: string) => WorkerReservation | null;
  ticketOf?: typeof queueTicketOf;
}

/** From the shared Needs-You feed, the one place an agent's pending prompt is known. */
async function workerApprovalWait(id: string): Promise<string | null> {
  const agent = (await buildNeedsYou().catch(() => null))?.agents.find((row) => row.id === id);
  return agent?.pendingInputKinds.includes('permissionRequest') ? permissionWaitLabel(agent.approvalWaitingSince, Date.now()) : null;
}

/** One worker's entry: a local worker's state from the liveness oracle, a stand-in's from `remote.json`. */
async function entryOf(owned: OwnedWorker, deps: SelfWorkerReadDeps): Promise<SelfWorkerEntry> {
  const report = await (deps.latestReport ?? latestWorkerReport)(owned.id);
  const latest = report ? { seq: report.seq, at: report.at, status: report.status } : null;
  const reservation = (deps.reservationOf ?? openReservationOf)(owned.id);
  const base = { id: owned.id, issueId: owned.issueId, name: owned.name, startedAt: owned.launchedAt, latestReport: latest, ...(reservation ? { reservation } : {}) };
  if (owned.remote?.a2a) {
    const { a2a, state, unreachableSince } = owned.remote;
    return { ...base, approvalWait: null, remote: null, state, idleAgeMs: null, a2a: { agent: a2a.agentId, connection: unreachableSince === null ? 'connected' : 'disconnected', outcome: a2a.outcome } };
  }
  if (owned.remote?.ownerWrite) return { ...base, approvalWait: null, remote: null, state: owned.remote.state, idleAgeMs: null, ownerWrite: { outcome: owned.remote.ownerWrite.outcome } };
  if (owned.remote) {
    return { ...base, approvalWait: null, remote: { environmentId: owned.remote.environmentId, label: owned.remote.label }, state: owned.remote.state, idleAgeMs: owned.remote.idleAgeMs };
  }
  if (owned.queued) {
    const queue = (deps.ticketOf ?? queueTicketOf)(owned.id);
    return { ...base, approvalWait: null, remote: null, state: await stillQueued(owned.id) ? 'waiting' : 'exited', idleAgeMs: null, ...(queue ? { queue } : {}) };
  }
  const verdict = await (deps.isAlive ?? ((id: string) => isAlive(id)))(owned.id);
  const state = verdict.alive ? 'running' : isConfirmedDead(verdict) ? 'exited' : 'unknown';
  const approvalWait = verdict.alive ? await (deps.approvalWait ?? workerApprovalWait)(owned.id) : null;
  return { ...base, approvalWait, remote: null, state, idleAgeMs: (deps.idleAgeMs ?? ((id: string) => idleAgeMs(id)))(owned.id) };
}

/** `GET /api/self/workers`. */
export async function handleSelfWorkerList(credential: DashboardCredential | null, deps: SelfWorkerReadDeps = {}): Promise<SelfRouteResult> {
  const resolved = selfCallerFromCredential(credential, deps.caller);
  if (!resolved.ok) return { status: resolved.status, body: resolved.body };
  const { caller } = resolved;
  const owned: OwnedWorker[] = [];
  for (const listing of await (deps.listWorkers ?? listWorkers)({ parentId: workerParentOf(caller) })) {
    if (listing.facts) owned.push({ id: listing.id, issueId: listing.facts.issueId, name: listing.facts.name, launchedAt: listing.facts.startedAt, remote: null });
    else if (listing.queued) owned.push({ id: listing.id, issueId: listing.queued.issueId, name: listing.queued.name, launchedAt: listing.queued.queuedAt, remote: null, queued: true });
  }
  for (const { localId, standIn } of await (deps.listStandIns ?? listRemoteStandIns)()) {
    if (sameParent(standIn.parentId, caller)) owned.push({ id: localId, issueId: standIn.issueId, name: standIn.name ?? null, launchedAt: standIn.createdAt, remote: standIn });
  }
  owned.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
  return { status: 200, body: { workers: await Promise.all(owned.map((worker) => entryOf(worker, deps))) } };
}

/** `GET /api/self/workers/:id`. */
export async function handleSelfWorkerGet(credential: DashboardCredential | null, id: string, deps: SelfWorkerReadDeps = {}): Promise<SelfRouteResult> {
  const resolved = selfCallerFromCredential(credential, deps.caller);
  if (!resolved.ok) return { status: resolved.status, body: resolved.body };
  const owned = await ownedWorker(id, resolved.caller, deps);
  if (!owned) return { status: 404, body: UNKNOWN_WORKER };
  return { status: 200, body: await entryOf(owned, deps) };
}

/** `POST /api/self/workers/:id/stop`. */
export async function handleSelfWorkerStop(
  credential: DashboardCredential | null,
  id: string,
  deps: OwnedWorkerDeps & { caller?: SelfCallerDeps; stop?: typeof stopClientRun; stopWrite?: (id: string) => Promise<boolean>; cancel?: typeof cancelWaiting } = {},
): Promise<SelfRouteResult> {
  const resolved = selfCallerFromCredential(credential, deps.caller);
  if (!resolved.ok) return { status: resolved.status, body: resolved.body };
  const owned = await ownedWorker(id, resolved.caller, deps);
  if (owned?.remote?.ownerWrite) return { status: 200, body: { stopped: await (deps.stopWrite ?? ownerWrites.stop)(id) } };
  if (owned?.queued) {
    const result = await (deps.cancel ?? cancelWaiting)(id);
    if (result === 'starting' || result === 'started') return { status: 409, body: { code: 'not-stopped', error: startingNow(id) } };
    return { status: 200, body: { stopped: result === 'canceled' } };
  }
  if (!owned?.remote?.a2a) return { status: 404, body: UNKNOWN_WORKER };
  return { status: 200, body: { stopped: await (deps.stop ?? stopClientRun)(id) } };
}

/** `GET /api/self/workers/:id/files/:name`: a file of the answer to the caller's own run. */
export async function handleSelfWorkerFile(
  credential: DashboardCredential | null,
  id: string,
  name: string,
  deps: OwnedWorkerDeps & { caller?: SelfCallerDeps } = {},
): Promise<HttpServerResponse.HttpServerResponse> {
  const resolved = selfCallerFromCredential(credential, deps.caller);
  if (!resolved.ok) return jsonResponse(resolved.body, { status: resolved.status });
  return await ownedWorker(id, resolved.caller, deps) ? clientFileResponse(id, name) : jsonResponse(UNKNOWN_WORKER, { status: 404 });
}

export function makeSelfWorkersRouteLayer() {
  const startSelfWorkerRoute = HttpRouter.add(
    'POST',
    '/api/self/workers',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const refused = refuseFleetRequest(channelOfRequest(request) !== null, () => rejectUnsafeDashboardMutationRequest(request));
      if (refused) return refused;
      const body = yield* readFleetBody;
      const credential = resolveRequestCredential(request);
      const result = yield* Effect.promise(() => handleSelfWorkerStart(credential, body));
      return jsonResponse(result.body, { status: result.status });
    })),
  );

  const waitSelfWorkerRoute = HttpRouter.add(
    'GET',
    '/api/self/workers/:id/wait',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      const url = HttpServerRequest.toURL(request);
      const rawAfterSeq = Option.isSome(url) ? url.value.searchParams.get('afterSeq') : null;
      const rawTimeout = Option.isSome(url) ? url.value.searchParams.get('timeoutMs') : null;
      const credential = resolveRequestCredential(request);
      const result = yield* Effect.promise((signal) => handleSelfWorkerWait(credential, params['id'] ?? '', rawAfterSeq, rawTimeout, signal));
      return jsonResponse(result.body, { status: result.status });
    })),
  );

  const listSelfWorkersRoute = HttpRouter.add(
    'GET',
    '/api/self/workers',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const credential = resolveRequestCredential(request);
      const result = yield* Effect.promise(() => handleSelfWorkerList(credential));
      return jsonResponse(result.body, { status: result.status });
    })),
  );

  const getSelfWorkerRoute = HttpRouter.add(
    'GET',
    '/api/self/workers/:id',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      const credential = resolveRequestCredential(request);
      const result = yield* Effect.promise(() => handleSelfWorkerGet(credential, params['id'] ?? ''));
      return jsonResponse(result.body, { status: result.status });
    })),
  );

  const stopSelfWorkerRoute = HttpRouter.add(
    'POST',
    '/api/self/workers/:id/stop',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const refused = refuseFleetRequest(channelOfRequest(request) !== null, () => rejectUnsafeDashboardMutationRequest(request));
      if (refused) return refused;
      const params = yield* HttpRouter.params;
      const credential = resolveRequestCredential(request);
      const result = yield* Effect.promise(() => handleSelfWorkerStop(credential, params['id'] ?? ''));
      return jsonResponse(result.body, { status: result.status });
    })),
  );

  const getSelfWorkerFileRoute = HttpRouter.add(
    'GET',
    '/api/self/workers/:id/files/:name',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      const credential = resolveRequestCredential(request);
      return yield* Effect.promise(() => handleSelfWorkerFile(credential, params['id'] ?? '', params['name'] ?? ''));
    })),
  );

  return Layer.mergeAll(stopSelfWorkerRoute, getSelfWorkerFileRoute, startSelfWorkerRoute, waitSelfWorkerRoute, listSelfWorkersRoute, getSelfWorkerRoute);
}

export const selfWorkersRouteLayer = makeSelfWorkersRouteLayer();
