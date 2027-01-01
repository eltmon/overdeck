/**
 * `POST /api/workers` (PAN-4649 FR-4) — the HTTP door for starting a
 * registered worker, used by the MCP `start_worker` tool.
 *
 * Auth: `rejectUnsafeDashboardMutationRequest` (a credential, a JSON content
 * type, and CSRF for cookie credentials; a Bearer token skips CSRF). The
 * route-scope table maps it to `operate`. Body: `issueId` and `prompt`
 * (required), optional `model`, `harness`, `effort`, `readOnly`, `name`, and
 * `repo` for one repository of a workspace with several (PAN-8191). It
 * calls the same `startWorker()` core as `pan worker run`, in process, with
 * `parentId: null` (D-4649-11). 200 `{ id, cwd, branch }`; an invalid body or
 * a `startWorker` error answers 400 with the error text `pan worker run`
 * prints. A hard budget that has no room answers 409 `budget-paused`, and an
 * unreadable budget ledger 503 (PAN-7866).
 *
 * With `a2a` (PAN-8205) the brief goes to a registered external agent instead
 * (`a2a-workers.ts`): `freshContext`, `parentId` and `name` are then the only
 * other options, and the caller comes from the credential.
 *
 * With `capabilities`, `target` or `taskType` (PAN-8208) the work goes to whoever has all the capabilities,
 * a local worker or an external agent: `startMatchedWorker`, which `POST /api/self/workers` and
 * `POST /api/fleet/workers` call too. It takes one snapshot of the fleet policy (PAN-8209) for the match, the brief and the
 * log; an error in the policy that concerns the work answers 409 `policy-invalid`. Every other door refuses the three fields, so none ignores them.
 *
 * A capability `write:<vendor>` (PAN-8213), with `account` when the vendor has several, is a change that only one agent can
 * make. It is not matched: it goes to the owner (`managed-bots/write-route.ts`), to nobody else, and each step that writes
 * waits for the operator.
 *
 * PAN-4651 D-4651-4: two owner routes let a linked machine follow a worker it
 * delegated here. `GET /api/workers/:id/status?after=<seq>` (`read:state`)
 * answers liveness, idle age, the reports newer than `after` (at most 20) and,
 * once the worker is confirmed dead, its last assistant message.
 * `POST /api/workers/:id/stop` (`operate`) stops it; an agent actor on a
 * machine credential may stop only a worker its own machine started
 * (`worker.json` `startedBy`), else 403 `agent-fenced`. Both answer 404
 * `unknown-worker` for an id without a `worker.json`. The stop also ends the run
 * of an external agent, for this computer's own callers.
 */
import { type DelegationQueueTicket, type DelegationTarget, isEffortLevel } from '@overdeck/contracts';
import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/http';

import { emitActivityEntry } from '../../../lib/activity-logger.js';
import { stopAgent } from '../../../lib/agents/termination.js';
import { idleAgeMs, isAlive, isConfirmedDead, type LivenessVerdict } from '../../../lib/agents/liveness.js';
import { readWorkerFacts, type WorkerFacts } from '../../../lib/agents/worker/facts.js';
import { type QueuedFacts, readQueuedFacts, stillQueued } from '../../../lib/agents/worker/queued.js';
import { isFollowedHere, readRemoteStandIn } from '../../../lib/agents/worker/remote-standin.js';
import { listWorkerReports, type WorkerReport } from '../../../lib/agents/worker/report.js';
import { PARENT_ID_RE, startWorker, type StartWorkerOptions } from '../../../lib/agents/worker/start.js';
import { budgetRefusalResponse, type BudgetRefusalResponse } from '../../../lib/cloister/factory-limits-gate.js';
import { stopClientRun } from '../../../lib/fleet/client-send.js';
import { DelegationCanceledError, ledgerLog } from '../../../lib/fleet/log-ledger.js';
import { openDelegation, recordAnswer } from '../../../lib/fleet/log-open.js';
import { canonicalVendor } from '../../../lib/fleet/owner-vendors.js';
import { guardMatch, MatchRefusedError, refusesAtWorkerDoor } from '../../../lib/fleet/match-guard.js';
import { requiredTags } from '../../../lib/fleet/match-resolve.js';
import { applyPolicy, FleetPolicyError, type PolicyJob, policyRefusalResponse, type PolicySnapshot } from '../../../lib/fleet/policy-apply.js';
import { type QueueGrant, type QueueRecheck, releaseQueue, ticketText } from '../../../lib/fleet/queue-admit.js';
import { cancelWaiting } from '../../../lib/fleet/queue-drain.js';
import { normalizeTag, TagError } from '../../../lib/fleet/tags-catalog.js';
import type { RuntimeName } from '../../../lib/runtimes/types.js';
import { jsonResponse } from '../http-helpers.js';
import { AGENT_FENCED } from '../link-fence.js';
import { grantOf } from '../queue-grant.js';
import { type SelfCallerDeps, selfCallerFromCredential, workerParentOf } from '../self-caller.js';
import { buildTargetDirectory } from '../services/agent-directory-targets.js';
import { admissionManagedBotAuthority } from '../services/managed-bots/authority-admission.js';
import { ownerWrites, type OwnerWrites } from '../services/managed-bots/write-route.js';
import { clientFileResponse, handleA2aWorkerPost, handleA2aWorkerStart } from './a2a-workers.js';
import { type DashboardCredential, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import type { SelfRouteResult } from './self-jobs.js';
import { isWorkerId } from '../../../lib/agents/worker/ids.js';

/** The `pan worker run --harness` set (`src/cli/commands/worker.ts`). */
const HARNESSES: readonly RuntimeName[] = ['claude-code', 'pi', 'ohmypi', 'codex', 'acp', 'kimi-code', 'opencode', 'muse', 'prime-agent', 'grok', 'antigravity'];

export type ParsedStartWorkerBody = { ok: true; value: StartWorkerOptions } | { ok: false; error: string };

/** Validate a parsed JSON body; exported for tests (the Effect route is not unit-testable). */
export function parseStartWorkerBody(body: unknown): ParsedStartWorkerBody {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'body must be a JSON object' };
  const input = body as Record<string, unknown>;
  // `startMatchedWorker` takes these out first. A door that does not call it must not start work as if nothing was required.
  if (asksForMatch(input)) return { ok: false, error: 'capabilities, target and taskType cannot be used here: start the work on the computer whose agents have the capabilities' };
  const { issueId, prompt, model, harness, effort, readOnly, name, repo } = input;
  if (typeof issueId !== 'string' || !issueId.trim()) return { ok: false, error: 'issueId must be a non-empty string' };
  if (typeof prompt !== 'string' || !prompt.trim()) return { ok: false, error: 'prompt must be a non-empty string' };
  if (model !== undefined && typeof model !== 'string') return { ok: false, error: 'model must be a string' };
  if (harness !== undefined && (typeof harness !== 'string' || !(HARNESSES as readonly string[]).includes(harness))) {
    return { ok: false, error: `harness must be one of ${HARNESSES.join(', ')}` };
  }
  if (effort !== undefined && (typeof effort !== 'string' || !isEffortLevel(effort))) {
    return { ok: false, error: 'effort must be a valid effort level' };
  }
  if (readOnly !== undefined && typeof readOnly !== 'boolean') return { ok: false, error: 'readOnly must be a boolean' };
  if (name !== undefined && typeof name !== 'string') return { ok: false, error: 'name must be a string' };
  if (repo !== undefined && (typeof repo !== 'string' || !repo.trim())) return { ok: false, error: 'repo must be the key of a repository' };

  const value: StartWorkerOptions = { issueId: issueId.trim(), prompt, parentId: null };
  if (model !== undefined) value.model = model;
  if (harness !== undefined) value.harness = harness as RuntimeName;
  if (effort !== undefined) value.effort = effort;
  if (readOnly !== undefined) value.readOnly = readOnly;
  if (name !== undefined) value.name = name;
  if (repo !== undefined) value.repo = repo;
  return { ok: true, value };
}

const startedMessage = (id: string, issueId: string, queue: DelegationQueueTicket | undefined): string => (queue ? `Worker ${id} for ${issueId} ${ticketText(queue)}` : `Started worker ${id} for ${issueId}`);

export type StartWorkerRouteResult =
  | { status: 200; body: { id: string; cwd: string | null; branch: string | null; queue?: DelegationQueueTicket } }
  | { status: 400; body: { error: string } }
  | NonNullable<ReturnType<typeof policyRefusalResponse>>
  | BudgetRefusalResponse;

/** Validate and start one worker; `start` is injectable for tests. */
export async function startWorkerFromBody(
  body: unknown,
  start: (options: StartWorkerOptions) => Promise<{ id: string; cwd: string | null; branch: string | null; queue?: DelegationQueueTicket }> = startWorker,
  /** The agent or conversation whose token asks, for the delegation log; null is the operator. */
  actorId: string | null = null,
  /** PAN-8191: what the log keeps instead, when `start` knows more than the body. */
  logged: Partial<Pick<Parameters<typeof openDelegation>[0], 'parentId' | 'task' | 'inputs'>> = {},
  /** PAN-8212: the credential that is looked at again when the worker has to wait for a place. */
  grant: QueueGrant | null = null,
): Promise<StartWorkerRouteResult> {
  const parsed = parseStartWorkerBody(body);
  if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
  try {
    const worker = grant === null ? parsed.value : { ...parsed.value, recheck: { grant } };
    const { id, cwd, branch, queue } = await start(actorId === null ? worker : { ...worker, delegationId: await openDelegation({ ...parsed.value, task: parsed.value.prompt, actorId, ...logged }) });
    emitActivityEntry({
      source: 'dashboard',
      level: 'info',
      audience: 'timeline',
      message: startedMessage(id, parsed.value.issueId, queue),
      issueId: parsed.value.issueId,
      details: JSON.stringify({ workerId: id }),
    });
    return { status: 200, body: { id, cwd, branch, ...(queue ? { queue } : {}) } };
  } catch (error: unknown) {
    const refusal = budgetRefusalResponse(error) ?? policyRefusalResponse(error);
    if (refusal) return refusal;
    return { status: 400, body: { error: error instanceof Error ? error.message : String(error) } };
  }
}

/** As `workerParentOf` names it: a conversation by its session. */
export function tokenActor(credential: DashboardCredential | null): string | null {
  if (credential?.kind !== 'token' || !credential.agentId) return null;
  return credential.agentKind === 'conversation' ? `conv-${credential.agentId}` : credential.agentId;
}

const MATCH_FIELDS = ['capabilities', 'target', 'taskType'] as const;

/** Whether a request says what its target must be able to do, or names it by its id (PAN-8208). */
export function asksForMatch(body: unknown): boolean {
  return typeof body === 'object' && body !== null && MATCH_FIELDS.some((field) => (body as Record<string, unknown>)[field] !== undefined);
}

/** The inputs of a matched request that the delegation log has no field for. */
export const matchInputs = ({ effort, name, freshContext, taskType, repo, account }: Record<string, unknown>): unknown[] => [effort, name, freshContext === true, taskType, repo, ...(account === undefined ? [] : [account])].map((value) => value ?? null);

export interface MatchedWorkerDeps {
  caller?: SelfCallerDeps;
  /** What the credential may see now. */
  targets?: (credential: DashboardCredential | null) => Promise<readonly DelegationTarget[]>;
  policy?: (job: PolicyJob) => Promise<PolicySnapshot>;
  start?: (options: StartWorkerOptions) => Promise<{ id: string; queue?: DelegationQueueTicket }>;
  startA2a?: typeof handleA2aWorkerStart;
  /** PAN-8213: takes a change to the owner of a vendor. */
  writes?: Pick<OwnerWrites, 'ask'>;
  /** PAN-8214: whom the step of a playbook prefers of several that are equally good. No body can ask for it. */
  prefer?: string | null;
  /**
   * PAN-8191: for a door that starts work later, for a session that sees no agents itself. `credential` then only gives the view.
   * `actorId` is who asked, in the log. `job` tells its request apart from the same one of somebody else.
   */
  onBehalf?: { readonly actorId: string | null; readonly job: string };
}

/** The vendor of `write:<vendor>` in a list of tags. Null without one; two are two requests (PAN-8213). */
function writeIn(capabilities: readonly unknown[]): { vendor: string; others: unknown[] } | { error: string } | null {
  const isWrite = (tag: unknown): tag is string => typeof tag === 'string' && /^\s*write:/i.test(tag);
  const named = capabilities.filter(isWrite).map((tag) => tag.slice(tag.indexOf(':') + 1).trim());
  if (named.length === 0) return null;
  const vendors = [...new Set(named.map((name) => canonicalVendor(name) ?? name))];
  return vendors.length === 1 ? { vendor: vendors[0]!, others: capabilities.filter((tag) => !isWrite(tag)) } : { error: 'Ask for the change at each vendor by itself: every vendor has an owner of its own.' };
}

/** Placement chooses a computer by its own tags, and a Chrome helper is one certain worker. */
const NOT_MATCHED = ['machine', 'needs', 'chrome', 'cwd'] as const;
const LOCAL_OPTIONS = ['model', 'harness', 'effort', 'readOnly', 'repo'] as const;
const given = (value: unknown): boolean => value !== undefined && value !== null && value !== false;

/**
 * Starts one worker at a target that has every required capability (PAN-8208). `fleet/match-guard.ts` decides, now and
 * again just before the start. An agent with its own token works on its own issue and is the parent; nothing in the body
 * can change that, and nothing in it is an exception.
 */
export async function startMatchedWorker(
  credential: DashboardCredential | null,
  body: Record<string, unknown>,
  deps: MatchedWorkerDeps = {},
  /** The row of the door before this one in the delegation log. */
  openedAs?: string | null,
): Promise<SelfRouteResult> {
  const bad = (error: string, code = 'bad-request'): SelfRouteResult => ({ status: 400, body: { code, error } });
  const { capabilities = [], target, taskType, a2a, freshContext = false, issueId, prompt, name, model, harness, effort, readOnly, repo, account } = body;
  const blocked = NOT_MATCHED.filter((field) => given(body[field]));
  if (blocked.length > 0) return bad(`capabilities, target and taskType cannot be combined with ${blocked.join(', ')}`);
  if (!Array.isArray(capabilities)) return bad('capabilities must be a list of tags');
  for (const [field, value] of [['target', target], ['a2a', a2a]] as const) {
    if (value !== undefined && (typeof value !== 'string' || !value.trim())) return bad(`${field} must be the id of an agent`);
  }
  if (typeof freshContext !== 'boolean') return bad('freshContext must be true or false');
  const named = typeof a2a === 'string' ? `a2a/${a2a.trim()}` : typeof target === 'string' ? target.trim() : null;
  if (typeof a2a === 'string' && typeof target === 'string' && target.trim() !== named) return bad('a2a and target name two agents');
  const kind = taskType === undefined ? null : typeof taskType === 'string' ? normalizeTag(taskType) : undefined;
  if (kind === undefined || (taskType !== undefined && kind === null)) return bad('taskType is one or two words, for example review');
  const write = writeIn(capabilities);
  if (write !== null) {
    if ('error' in write) return bad(write.error);
    const useless = [...LOCAL_OPTIONS, 'a2a', 'freshContext'].filter((field) => given(body[field]));
    if (useless.length > 0) return bad(`${useless.join(', ')} cannot be chosen for a change at a vendor: the one agent that writes there works as it is set up`);
  } else if (account !== undefined) return bad('account goes with a capability such as write:github');
  let tags: string[];
  try {
    tags = requiredTags(write?.others ?? capabilities);
  } catch (error) {
    if (error instanceof TagError) return bad(error.message, error.code);
    throw error;
  }
  const parsed = parseStartWorkerBody({ issueId, prompt, name, model, harness, effort, readOnly, repo });
  if (!parsed.ok) return bad(parsed.error);
  const worker = parsed.value;

  let parentId = body['parentId'] ?? null;
  if (parentId !== null && (typeof parentId !== 'string' || !PARENT_ID_RE.test(parentId))) return bad('parentId must be an agent id or conversation');
  let ownIssue = true;
  if (credential?.kind === 'token' && credential.agentId) {
    const resolved = selfCallerFromCredential(credential, deps.caller);
    if (!resolved.ok) return { status: resolved.status, body: resolved.body };
    parentId = workerParentOf(resolved.caller);
    ownIssue = resolved.caller.issueId?.toUpperCase() === worker.issueId.toUpperCase();
  }

  const { onBehalf } = deps;
  const request = { issueId: worker.issueId, parentId: parentId as string | null, actorId: onBehalf ? onBehalf.actorId : tokenActor(credential), task: worker.prompt, capabilities: write === null ? tags : [`write:${write.vendor}`, ...tags], target: named, model: worker.model, harness: worker.harness, readOnly: worker.readOnly };
  const delegationId = openedAs !== undefined ? openedAs : await openDelegation({ ...request, inputs: [...matchInputs(body), ...(onBehalf ? [onBehalf.job] : [])] });
  return recordAnswer(delegationId, async (): Promise<SelfRouteResult> => {
    if (!ownIssue) return { status: 403, body: { code: 'not-your-issue', error: 'An agent asks for work only for its own issue.' } };
    const directory = buildTargetDirectory();
    const targets = deps.targets ?? directory.list;
    let policy: PolicySnapshot;
    try {
      policy = await (deps.policy ?? ((job) => applyPolicy(job, { directory: directory.policyTargets })))({ issueId: worker.issueId, task: kind });
    } catch (error) {
      if (!(error instanceof FleetPolicyError)) throw error;
      return { status: 409, body: { code: error.code, error: error.message, delegationId } };
    }
    if (write !== null) {
      const caller = await admissionManagedBotAuthority().identify({ via: 'credential', credential });
      // A job of a bot asks through its broker, where its own operator decides.
      if (caller === null || onBehalf) return { status: 403, body: { code: 'not-allowed', error: 'You may not ask for a change at a vendor.', delegationId } };
      try {
        const asked = await (deps.writes ?? ownerWrites).ask({
          caller, vendor: write.vendor, account, target: named, tags, issueId: worker.issueId.toUpperCase(), parentId: parentId as string | null, name: worker.name, intent: worker.prompt, delegationId, policy,
          directory: directory.policyTargets,
        });
        return { status: asked.status, body: { ...asked.body as Record<string, unknown>, delegationId } };
      } catch (error) {
        const refusal = policyRefusalResponse(error);
        if (refusal) return { status: refusal.status, body: { ...refusal.body, delegationId } };
        if (error instanceof DelegationCanceledError) return { status: 409, body: { code: error.code, error: error.message, delegationId } };
        throw error;
      }
    }
    const needed = [...new Set([...tags, ...policy.requires])].sort();
    const localOptions = LOCAL_OPTIONS.filter((field) => given(worker[field]));
    const guarded = await guardMatch({
      delegationId,
      seenBy: tokenActor(credential),
      match: { tags: needed, taskType: kind, targetId: named, refuses: refusesAtWorkerDoor(localOptions, freshContext), prefer: deps.prefer },
      job: { ...request, by: onBehalf?.job ?? tokenActor(credential) ?? credential?.kind ?? null, effort: worker.effort, name: worker.name, repo: worker.repo, freshContext },
    }, { targets: () => targets(credential), policy: () => policy.match });
    if (!guarded.ok) {
      const { code, error, missing, target: refused } = guarded.refusal;
      return { status: code === 'nothing-asked' ? 400 : code === 'unknown-target' ? 404 : 409, body: { code, error, missing, target: refused && { id: refused.id, name: refused.name }, delegationId } };
    }
    const { choice, confirm, again } = guarded;
    const recheck: QueueRecheck = { grant: grantOf(credential), match: { ...again, localOptions, freshContext } };
    const matched = { target: { id: choice.target.id, name: choice.target.name }, capabilities: choice.tags, rule: choice.rule, reason: choice.reason, policyVersion: policy.revision, delegationId };
    if (choice.target.kind === 'a2a') {
      const agent = choice.target.id.slice('a2a/'.length);
      const sent = await (deps.startA2a ?? handleA2aWorkerStart)(credential, { a2a: agent, prompt: worker.prompt, issueId: worker.issueId, parentId, freshContext, ...(worker.name === undefined ? {} : { name: worker.name }) }, {}, delegationId, { confirm, policy, recheck });
      return sent.status === 200 ? { status: 200, body: { ...sent.body as Record<string, unknown>, ...matched } } : { status: sent.status, body: { ...sent.body as Record<string, unknown>, delegationId } };
    }
    try {
      const { id, queue }: { id: string; queue?: DelegationQueueTicket } = await (deps.start ?? startWorker)({ ...worker, parentId: parentId as string | null, delegationId, confirm, policy, recheck });
      emitActivityEntry({ source: 'dashboard', level: 'info', audience: 'timeline', message: startedMessage(id, worker.issueId, queue), issueId: worker.issueId, details: JSON.stringify({ workerId: id }) });
      return { status: 200, body: { id, remote: false, message: queue ? ticketText(queue) : 'started on this computer', ...(queue ? { queue } : {}), ...matched } };
    } catch (error) {
      const refusal = budgetRefusalResponse(error) ?? policyRefusalResponse(error);
      if (refusal) return { status: refusal.status, body: { ...refusal.body } };
      if (error instanceof MatchRefusedError) return { status: 409, body: { code: error.code, error: error.message, delegationId } };
      return { status: 400, body: { error: error instanceof Error ? error.message : String(error) } };
    }
  }, (answer) => answer);
}

const postWorkersRoute = HttpRouter.add(
  'POST',
  '/api/workers',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;

    const text = yield* request.text;
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      return jsonResponse({ error: 'body must be JSON' }, { status: 400 });
    }
    const credential = resolveRequestCredential(request);
    return yield* Effect.promise(async () => {
      if (asksForMatch(body)) {
        const matched = await startMatchedWorker(credential, body as Record<string, unknown>);
        return jsonResponse(matched.body, { status: matched.status });
      }
      const external = typeof body === 'object' && body !== null && !Array.isArray(body) && 'a2a' in body;
      const result = external ? await handleA2aWorkerPost(credential, body as Record<string, unknown>) : await startWorkerFromBody(body, startWorker, tokenActor(credential), {}, grantOf(credential));
      return jsonResponse(result.body, { status: result.status });
    });
  })),
);

/** Reports per status answer; a follower asks again with the last `seq` it mirrored. */
export const WORKER_STATUS_REPORT_LIMIT = 20;

export interface WorkerFollowDeps {
  readFacts: (id: string) => Promise<WorkerFacts | null>;
  isAlive: (id: string) => Promise<LivenessVerdict>;
  idleAgeMs: (id: string) => number | null;
  listReports: (id: string) => Promise<WorkerReport[]>;
  lastAssistantMessage: (id: string) => Promise<string | null>;
  /** False when the pane could not be closed. */
  stop: (id: string) => Promise<boolean>;
}

async function lastAssistantMessageOf(id: string): Promise<string | null> {
  const { buildAgentConversationWindowResult } = await import('./agents/conversation.js');
  const result = await buildAgentConversationWindowResult(id, new URLSearchParams());
  const messages = (result.body as { messages?: Array<{ role?: string; text?: unknown }> } | null)?.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === 'assistant' && typeof message.text === 'string' && message.text.trim()) return message.text;
  }
  return null;
}

const defaultFollowDeps: WorkerFollowDeps = {
  readFacts: readWorkerFacts,
  isAlive: (id) => isAlive(id),
  idleAgeMs: (id) => idleAgeMs(id),
  listReports: listWorkerReports,
  lastAssistantMessage: lastAssistantMessageOf,
  stop: async (id) => (await Effect.runPromise(stopAgent(id, 'operator'))).outcome !== 'failed',
};

export const startingNow = (id: string): string => `${id} has its place and is being started now. Stop it in a moment.`;

const unknownWorker = (): HttpServerResponse.HttpServerResponse => jsonResponse({ code: 'unknown-worker', error: 'no such worker' }, { status: 404 });

/** `GET /api/workers/:id/status?after=<seq>`. */
export async function handleWorkerStatus(
  id: string,
  after: number,
  deps: WorkerFollowDeps = defaultFollowDeps,
  credential: DashboardCredential | null = null,
): Promise<HttpServerResponse.HttpServerResponse> {
  if (!isWorkerId(id)) return unknownWorker(); // PAN-5687: the id names a directory; nothing else gets that far
  // One that was started a moment ago is not seen yet, and a follower elsewhere counts from when it asked.
  const waiting = await stillQueued(id);
  if (waiting && (credential?.kind !== 'machine' || waiting.startedBy)) {
    return jsonResponse({ id, liveness: { alive: true, confirmedDead: false }, idleAgeMs: null, reports: [], lastAssistantMessage: null });
  }
  if (!(await deps.readFacts(id))) {
    const queued = await readQueuedFacts(id);
    if (queued && !(await readRemoteStandIn(id)) && (credential?.kind !== 'machine' || queued.startedBy)) {
      const reports = (await deps.listReports(id)).filter((report) => report.seq > after).slice(0, WORKER_STATUS_REPORT_LIMIT);
      return jsonResponse({ id, liveness: { alive: false, confirmedDead: true }, idleAgeMs: null, reports, lastAssistantMessage: null });
    }
    const run = credential?.kind === 'machine' ? null : await readRemoteStandIn(id);
    if (!run || !isFollowedHere(run)) return unknownWorker();
    const reports = (await deps.listReports(id)).filter((report) => report.seq > after).slice(0, WORKER_STATUS_REPORT_LIMIT);
    const alive = run.state === 'running';
    return jsonResponse({ id, liveness: { alive, confirmedDead: !alive }, idleAgeMs: null, reports, lastAssistantMessage: run.lastAssistantMessage });
  }
  const verdict = await deps.isAlive(id);
  const confirmedDead = isConfirmedDead(verdict);
  // Read reports after liveness: a worker that reported in the moment before it exited is never missed.
  const reports = await deps.listReports(id);
  return jsonResponse({
    id,
    liveness: { alive: verdict.alive, confirmedDead },
    idleAgeMs: deps.idleAgeMs(id),
    reports: reports.filter((report) => report.seq > after).slice(0, WORKER_STATUS_REPORT_LIMIT),
    lastAssistantMessage: confirmedDead ? await deps.lastAssistantMessage(id).catch(() => null) : null,
  });
}

/** Takes a worker that stands in line out of it (PAN-8212). */
async function stopWaitingWorker({ id, issueId, target }: QueuedFacts): Promise<HttpServerResponse.HttpServerResponse> {
  const result = await cancelWaiting(id);
  if (result === 'starting' || result === 'started') return jsonResponse({ code: 'not-stopped', error: startingNow(id) }, { status: 409 });
  if (result === 'canceled') emitActivityEntry({ source: 'dashboard', level: 'info', audience: 'timeline', message: `Canceled worker ${id}, which waited for ${target}`, issueId, details: JSON.stringify({ workerId: id }) });
  return jsonResponse({ stopped: result === 'canceled' });
}

/** `POST /api/workers/:id/stop`; an agent actor stops only what its own machine started. */
export async function handleWorkerStop(
  id: string,
  credential: DashboardCredential | null,
  deps: WorkerFollowDeps = defaultFollowDeps,
): Promise<HttpServerResponse.HttpServerResponse> {
  if (!isWorkerId(id)) return unknownWorker(); // PAN-5687: the id names a directory; nothing else gets that far
  const facts = await deps.readFacts(id);
  if (!facts) {
    // Only this computer's operator and agents start such a run, so no linked computer stops one.
    const run = credential?.kind === 'machine' ? null : await readRemoteStandIn(id);
    const queued = run ? null : await readQueuedFacts(id);
    if (queued && (credential?.kind !== 'machine' || queued.startedBy?.environmentId === credential.environmentId)) return stopWaitingWorker(queued);
    if (!run || !isFollowedHere(run)) return unknownWorker();
    return jsonResponse({ stopped: await (run.ownerWrite ? ownerWrites.stop(id) : stopClientRun(id)) });
  }
  if (credential?.kind === 'machine' && credential.actor !== 'operator' && facts.startedBy?.environmentId !== credential.environmentId) {
    return jsonResponse({ code: AGENT_FENCED, error: 'An agent on a linked machine can stop only workers its machine started' }, { status: 403 });
  }
  // The worker may still run, so the log keeps its row open. `stopped: false` would say that it had ended before.
  if (!await deps.stop(id)) return jsonResponse({ code: 'not-stopped', error: `Overdeck could not close the terminal of ${id}. It may still run.` }, { status: 500 });
  ledgerLog.ended(id, 'stopped');
  releaseQueue(id, 'stopped');
  emitActivityEntry({ source: 'dashboard', level: 'info', audience: 'timeline', message: `Stopped worker ${id}`, issueId: facts.issueId, details: JSON.stringify({ workerId: id }) });
  return jsonResponse({ stopped: true });
}

const getWorkerStatusRoute = HttpRouter.add(
  'GET',
  '/api/workers/:id/status',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const url = HttpServerRequest.toURL(request);
    const after = Number.parseInt((Option.isSome(url) ? url.value.searchParams.get('after') : null) ?? '0', 10);
    return yield* Effect.promise(() => handleWorkerStatus(params['id'] ?? '', Number.isFinite(after) ? after : 0, defaultFollowDeps, resolveRequestCredential(request)));
  })),
);

/** `GET /api/workers/:id/files/:name` (PAN-8205): a file of an external agent's answer, for this computer's operator. */
const getWorkerFileRoute = HttpRouter.add(
  'GET',
  '/api/workers/:id/files/:name',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    if (resolveRequestCredential(request)?.kind === 'machine') return unknownWorker();
    return yield* Effect.promise(() => clientFileResponse(params['id'] ?? '', params['name'] ?? ''));
  })),
);

const postWorkerStopRoute = HttpRouter.add(
  'POST',
  '/api/workers/:id/stop',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const credential = resolveRequestCredential(request);
    // A machine credential arrives as a Bearer header inside a channel: no form can send it, so no CSRF check.
    if (credential?.kind !== 'machine') {
      const authError = rejectUnsafeDashboardMutationRequest(request);
      if (authError) return authError;
    }
    const params = yield* HttpRouter.params;
    return yield* Effect.promise(() => handleWorkerStop(params['id'] ?? '', credential));
  })),
);

export const workersRouteLayer = Layer.mergeAll(postWorkersRoute, getWorkerStatusRoute, getWorkerFileRoute, postWorkerStopRoute);
