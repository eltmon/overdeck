/**
 * Fleet work routes (PAN-4651 D-4651-10, D-4651-12): this machine's browser,
 * CLI and MCP start work on any machine through them. Every fleet route
 * refuses a request that arrives through a secure channel (no chained hops,
 * `refuseFleetRequest`) and then applies the usual dashboard auth. The one
 * exception (PAN-4950 D-5): the three spawn routes admit a `connector`
 * credential through its link channel for a target on this machine only,
 * answering 403 `connector-local-only` for any other target before any side effect.
 *
 * - `POST /api/fleet/placement { gitOrigin: string | null, needs: string[] }`
 *   → Auto placement over this machine and its links: `{ ok: true,
 *   environmentId, label, self, reason, rejections }` or `{ ok: false, rejections }`.
 * - `POST /api/fleet/conversations { machine?, needs?, projectKey?, message, model?, harness?, effort?, issueId? }`
 *   → this machine: `handleConversationCreate`; another machine: its
 *   conversation work door with the local project's git origin slug, then one
 *   linked-list fetch so the new row lists at once. `machine: "fly"` creates a
 *   Fly machine for an admin caller (PAN-4743) through a spawn context passed
 *   to `resolveTarget`; a non-201 work-door answer discards it unless the
 *   answer is 503 `machine-unreachable`, which leaves the VM to the idle sweep.
 *   Answers 201 `{ conversation: '<name>' | '@<env>/<name>', machine: { environmentId, label, self }, reason }`.
 *
 * - `POST /api/fleet/workers { machine, needs?, issueId, prompt, model?, harness?, effort?, readOnly?, name?, parentId? }`
 *   With `capabilities`, `target` or `taskType`: `workers.ts` `startMatchedWorker` (PAN-8208). Otherwise
 *   → this machine: `startWorker`; another machine: a stand-in directory with
 *   a local id, the owner's worker work door, then `remote.json` and the
 *   follower. Answers `{ id, machine, reason, remote }`.
 *
 * - `POST /api/fleet/issues/:id/start { machine, needs?, model?, harness?, effort? }`
 *   → another machine: the owner's issue-start work door; this machine for an
 *   `odk_` token caller (the MCP `start_issue` tool): `spawnIssueAgentForRoute`,
 *   the Start button's gates; any other caller on this machine answers 400
 *   `use-local-start` (the CLI starts locally itself).
 * - `POST /api/fleet/workers/:id/stop` → stops the worker a stand-in stands
 *   for on its owner, then marks the stand-in `stopped`.
 *
 * - `GET /api/fleet/machines` (`read:state`, D-4651-18) → `[{ environmentId,
 *   label, thisMachine, state, load, tags }]` for the MCP `list_machines` tool.
 *   It carries no routes, fingerprints or access levels (`GET /api/machines`
 *   stays admin for those).
 *
 * The actor a forwarded call carries: `operator` for the browser and operator
 * CLIs, `{ agentId }` for an agent sender (`x-overdeck-sender`), and for an
 * `odk_` token credential a ceiling of the token's scopes (D-4651-17) with the
 * actor `{ agentId }` for an agent-kind agent token (PAN-4927 D-9) and
 * `operator` for any other token, derived from the resolved credential, never
 * from a header.
 */
import type { DelegationQueueTicket, LoadSample } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/http';

import type { AccessTokenScope } from '../../../lib/access-tokens.js';
import { agentsRoot, allocateWorkerId, workerDir } from '../../../lib/agents/worker/ids.js';
import { isFollowedHere, readRemoteStandIn, type RemoteStandIn, writeRemoteStandIn } from '../../../lib/agents/worker/remote-standin.js';
import { PARENT_ID_RE, startWorker, type StartWorkerOptions } from '../../../lib/agents/worker/start.js';
import { removeAgentStateDir } from '../../../lib/agents/state-dir-removal.js';
import { type LinkActorInit, linkFetch } from '../../../lib/anywhere/link-client.js';
import { listLinks, type MachineLink } from '../../../lib/anywhere/link-store.js';
import { currentMachineProfile, TAG_PATTERN } from '../../../lib/anywhere/machine-capabilities.js';
import { gitOriginOf } from '../../../lib/anywhere/project-origin.js';
import { budgetRefusalResponse } from '../../../lib/cloister/factory-limits-gate.js';
import type { ConversationStartOrigin } from '../../../lib/overdeck/conversation-started-by.js';
import { ensureEnvironmentIdentity } from '../../../lib/environment-identity.js';
import { DelegationCanceledError, ledgerLog } from '../../../lib/fleet/log-ledger.js';
import { openDelegation, recordAnswer } from '../../../lib/fleet/log-open.js';
import { requireNoCredential, VendorBoundaryError } from '../../../lib/fleet/owner-restrict.js';
import { applyPolicy, briefFor, FleetPolicyError, policyRefusalResponse, type PolicySnapshot, receiptOf, requireAllowed } from '../../../lib/fleet/policy-apply.js';
import type { QueueGrant } from '../../../lib/fleet/queue-admit.js';
import { getProjectSync, resolveProjectFromIssue } from '../../../lib/projects.js';
import { channelOfRequest } from '../channel-peer.js';
import { conversationStartOriginForRequest } from '../conversation-start-origin.js';
import { jsonResponse } from '../http-helpers.js';
import { actorForSender, SENDER_HEADER, tokenLinkActor } from '../linked-conversation-proxy.js';
import { grantOf } from '../queue-grant.js';
import type { FlySpawn } from '../services/fleet-fly-target.js';
import { defaultFleetTargetDeps, type FleetTarget, type FleetTargetDeps, placeAuto, resolveTargetMachine } from '../services/fleet-target.js';
import { currentLinkedConversationsSync } from '../services/linked-conversations-sync.js';
import { currentRemoteWorkerFollower } from '../services/remote-worker-follower.js';
import { currentLinkSupervisor } from '../services/anywhere-boot.js';
import { connectingStatusSource, type LinkStatusSource } from '../services/machine-link-service.js';
import { currentMachineLoad } from '../services/machine-load.js';
import { spawnIssueAgentForRoute } from './agents/spawn-issue.js';
import { credentialScopes, type DashboardCredential, rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { refuseFleetRequest } from './machines-fleet.js';
import { readJsonResponse } from './machines-work.js';
import { asksForMatch, parseStartWorkerBody, startMatchedWorker, tokenActor } from './workers.js';

/** `needs` as a list of capability tags; a comma-separated string is accepted too. */
export function parseNeeds(raw: unknown): string[] | string {
  if (raw === undefined || raw === null) return [];
  const list = typeof raw === 'string' ? raw.split(',') : raw;
  if (!Array.isArray(list) || !list.every((tag) => typeof tag === 'string')) return 'needs must be a list of tags';
  const tags = [...new Set(list.map((tag) => tag.trim().toLowerCase()).filter((tag) => tag !== ''))];
  const invalid = tags.find((tag) => !TAG_PATTERN.test(tag));
  return invalid === undefined ? tags : `needs: ${JSON.stringify(invalid)} is not a valid tag`;
}

function asObject(raw: unknown): Record<string, unknown> | null {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
}

/** `POST /api/fleet/placement`. */
export async function handleFleetPlacement(raw: unknown, deps: FleetTargetDeps = defaultFleetTargetDeps()): Promise<HttpServerResponse.HttpServerResponse> {
  const body = asObject(raw) ?? {};
  const gitOrigin = body['gitOrigin'] ?? null;
  if (gitOrigin !== null && typeof gitOrigin !== 'string') return jsonResponse({ error: 'gitOrigin must be a repository slug or null' }, { status: 400 });
  const needs = parseNeeds(body['needs']);
  if (typeof needs === 'string') return jsonResponse({ error: needs }, { status: 400 });
  return jsonResponse(await placeAuto(gitOrigin, needs, deps));
}

/** Who a forwarded fleet call acts for; null for a malformed sender. */
export interface FleetCaller {
  actor: LinkActorInit;
  ceiling?: AccessTokenScope[];
  /** The caller holds an admin credential (PAN-4743 D-4743-4): may create a Fly machine. */
  mayCreateFly?: boolean;
  /** The caller presented an odk_ token (PAN-4938 D-10); only the issue-start route reads it. */
  viaToken?: boolean;
  /** A connector caller (PAN-4950 D-5): only this machine may be the target. */
  localOnly?: boolean;
  /** PAN-5849: who starts a conversation through this call; set by the conversations route only. */
  startOrigin?: ConversationStartOrigin;
  /** PAN-8211: the agent or conversation whose token this is, for the delegation log. */
  askedBy?: string;
  /** PAN-8211: the row of the door before this one in the delegation log; set by the self worker route only. */
  delegationId?: string | null;
  /** PAN-8212: the credential that is looked at again when a worker here has to wait for a place. */
  grant?: QueueGrant | null;
}

export function fleetCaller(credential: DashboardCredential | null, sender: string | undefined): FleetCaller | null {
  // PAN-4950 D-5: a connector acts as the operator within its own scopes, on this machine only.
  if (credential?.kind === 'connector') return { actor: 'operator', ceiling: [...credential.scopes], mayCreateFly: false, viaToken: true, localOnly: true, grant: grantOf(credential) };
  const mayCreateFly = credential !== null && credentialScopes(credential).includes('admin');
  if (credential?.kind === 'token') {
    const askedBy = tokenActor(credential);
    return { actor: tokenLinkActor(credential), ceiling: credentialScopes(credential).filter((scope): scope is AccessTokenScope => scope !== 'admin') as AccessTokenScope[], mayCreateFly, viaToken: true, grant: grantOf(credential), ...(askedBy === null ? {} : { askedBy }) };
  }
  const actor = actorForSender(sender);
  const grant = grantOf(credential);
  return actor === null ? null : { actor, mayCreateFly, ...(grant ? { grant } : {}) };
}

/** A work door gets this long to create the conversation or worker on the owner. */
export const WORK_DOOR_TIMEOUT_MS = 30_000;

export interface FleetSpawnDeps {
  resolveTarget: (machine: string | undefined, gitOrigin: string | null, needs: readonly string[], spawn?: FlySpawn) => Promise<FleetTarget>;
  projectOrigin: (projectKey: string) => { gitOrigin: string | null } | null;
  thisLabel: () => Promise<string>;
  createLocal: (body: Record<string, unknown>, startOrigin?: ConversationStartOrigin) => Promise<{ status: number; body: unknown }>;
  fetchPeer: (environmentId: string, path: string, init: { method: string; body: unknown; actor: LinkActorInit; ceiling?: AccessTokenScope[]; signal: AbortSignal }) => Promise<{ status: number; json: unknown }>;
  refreshLinked: (link: MachineLink) => Promise<void>;
}

async function defaultCreateLocal(body: Record<string, unknown>, startOrigin?: ConversationStartOrigin): Promise<{ status: number; body: unknown }> {
  const [{ handleConversationCreate }, { generateAiTitle }, { conversationReadDependencies }] = await Promise.all([
    import('../../../lib/overdeck/conversation-runtime.js'),
    import('../../../lib/overdeck/conversation-reads.js'),
    import('./conversations.js'),
  ]);
  return readJsonResponse(await handleConversationCreate(body, {
    generateAiTitle: (name, message) => generateAiTitle(name, message, conversationReadDependencies),
    ...(startOrigin ? { startOrigin } : {}),
  }));
}

export const defaultFleetSpawnDeps = (): FleetSpawnDeps => ({
  resolveTarget: (machine, gitOrigin, needs, spawn) => resolveTargetMachine(machine, gitOrigin, needs, defaultFleetTargetDeps(), spawn),
  projectOrigin: (projectKey) => {
    const project = getProjectSync(projectKey);
    return project ? { gitOrigin: gitOriginOf(project) } : null;
  },
  thisLabel: async () => (await ensureEnvironmentIdentity()).label,
  createLocal: defaultCreateLocal,
  fetchPeer: (environmentId, path, init) => linkFetch(environmentId, path, init),
  refreshLinked: async (link) => { await currentLinkedConversationsSync()?.onConnect(link); },
});

/** Post to a work door on the owner with the caller's actor; a timeout answers as an unreachable machine. */
export async function postWorkDoor(
  deps: Pick<FleetSpawnDeps, 'fetchPeer'>,
  link: MachineLink,
  path: string,
  body: unknown,
  caller: FleetCaller,
): Promise<{ status: number; json: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WORK_DOOR_TIMEOUT_MS);
  try {
    return await deps.fetchPeer(link.environmentId, path, { method: 'POST', body, actor: caller.actor, ...(caller.ceiling ? { ceiling: caller.ceiling } : {}), signal: controller.signal });
  } catch (error) {
    const message = controller.signal.aborted ? `did not answer within ${WORK_DOOR_TIMEOUT_MS / 1000} s` : (error as Error).message;
    return { status: 503, json: { code: 'machine-unreachable', error: `${link.label}: ${message}` } };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * An owner's refusal, passed through: `project-missing` gains the command that
 * adds the project there; an owner without work doors (404 without a code, or
 * the older gate's `403 insufficient_scope admin`) answers `peer-too-old`.
 */
export function ownerRefusal(status: number, json: unknown, link: MachineLink, context: { thisLabel: string; projectKey: string | null }): HttpServerResponse.HttpServerResponse {
  const body = (json ?? {}) as { code?: unknown; error?: unknown; missingScope?: unknown; gitOrigin?: unknown };
  if (status === 404 && body.code === 'project-missing') {
    const key = context.projectKey ?? '<project>';
    const error = `${link.label} has no project for ${String(body.gitOrigin ?? 'this repository')}. Add it with: pan machines add-project ${context.thisLabel} ${key} --to ${link.label}`;
    return jsonResponse({ ...body, error }, { status: 404 });
  }
  if ((status === 404 && body.code === undefined) || (status === 403 && body.error === 'insufficient_scope' && body.missingScope === 'admin')) {
    return jsonResponse({ code: 'peer-too-old', error: `${link.label} needs a newer Overdeck to start work for another machine` }, { status: 409 });
  }
  return jsonResponse(json, { status });
}

function optionalStrings(body: Record<string, unknown>, keys: readonly string[]): Record<string, string> | string {
  const fields: Record<string, string> = {};
  for (const key of keys) {
    const value = body[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') return `${key} must be a string`;
    fields[key] = value;
  }
  return fields;
}

const machineOf = (target: Extract<FleetTarget, { ok: true }>) => ({ environmentId: target.environmentId, label: target.label, self: target.self });

/** Resolution failures that only a target other than this machine produces. */
const NON_LOCAL_FAILURES = new Set(['machine-offline', 'fly-unavailable', 'fly-needs-admin']);

/** PAN-4950 D-5: a connector caller's refusal for a target that is not this machine, else null. Runs before resolution failures. */
export function connectorLocalOnly(target: FleetTarget, caller: FleetCaller): HttpServerResponse.HttpServerResponse | null {
  if (!caller.localOnly || (target.ok && target.self)) return null;
  if (!target.ok && !NON_LOCAL_FAILURES.has(String(target.body['code']))) return null;
  return jsonResponse({
    code: 'connector-local-only',
    error: `An Overdeck connector reaches only the machine it paired with; run a second connector for ${target.ok ? target.label : 'that machine'}.`,
  }, { status: 403 });
}

/** `POST /api/fleet/conversations`. */
export async function handleFleetConversation(raw: unknown, caller: FleetCaller, deps: FleetSpawnDeps = defaultFleetSpawnDeps()): Promise<HttpServerResponse.HttpServerResponse> {
  const body = asObject(raw);
  if (!body) return jsonResponse({ error: 'body must be an object' }, { status: 400 });
  if (typeof body['message'] !== 'string') return jsonResponse({ error: 'message must be a string' }, { status: 400 });
  const fields = optionalStrings(body, ['machine', 'projectKey', 'model', 'harness', 'effort', 'issueId']);
  if (typeof fields === 'string') return jsonResponse({ error: fields }, { status: 400 });
  const needs = parseNeeds(body['needs']);
  if (typeof needs === 'string') return jsonResponse({ error: needs }, { status: 400 });
  const { machine, projectKey, ...options } = fields;
  const project = projectKey ? deps.projectOrigin(projectKey) : null;
  if (projectKey && !project) return jsonResponse({ code: 'unknown-project', error: `No project ${projectKey} on this machine` }, { status: 404 });
  const gitOrigin = project?.gitOrigin ?? null;

  const spawn: FlySpawn = { projectKey: projectKey ?? null, harness: options.harness, model: options.model, mayCreate: caller.mayCreateFly === true };
  const target = await deps.resolveTarget(machine, gitOrigin, needs, spawn);
  const localOnly = connectorLocalOnly(target, caller);
  if (localOnly) return localOnly;
  if (!target.ok) return jsonResponse(target.body, { status: target.status });
  const message = body['message'];
  if (target.self) {
    const created = await deps.createLocal({ ...options, message, ...(projectKey ? { projectKey } : {}) }, caller.startOrigin);
    const name = (created.body as { name?: unknown } | null)?.name;
    if (created.status !== 201 || typeof name !== 'string') return jsonResponse(created.body, { status: created.status });
    return jsonResponse({ conversation: name, machine: machineOf(target), reason: target.reason }, { status: 201 });
  }
  if (projectKey && gitOrigin === null) {
    return jsonResponse({ code: 'project-has-no-origin', error: `${projectKey} has no github_repo or gitlab_repo, so ${target.label} cannot find it` }, { status: 409 });
  }
  const answer = await postWorkDoor(deps, target.link, '/api/machines/work/conversations', { ...options, message, gitOrigin }, caller);
  const name = (answer.json as { name?: unknown } | null)?.name;
  if (answer.status !== 201 || typeof name !== 'string') {
    // D-4743-7: the VM may still be starting the conversation, so a 503 machine-unreachable
    // (the 30 s WORK_DOOR_TIMEOUT_MS, or a hang-up) keeps it and names it instead of discarding.
    if (target.discard && answer.status === 503 && (answer.json as { code?: unknown } | null)?.code === 'machine-unreachable') {
      return jsonResponse({
        code: 'machine-unreachable',
        error: `${target.label} (new Fly machine) did not answer in time; it is still linked. Open it from the conversation list, or remove it with pan machines unlink ${target.label}.`,
      }, { status: 503 });
    }
    await target.discard?.();
    return ownerRefusal(answer.status, answer.json, target.link, { thisLabel: await deps.thisLabel(), projectKey: projectKey ?? null });
  }
  await deps.refreshLinked(target.link).catch(() => undefined);
  return jsonResponse({ conversation: `@${target.environmentId}/${name}`, machine: machineOf(target), reason: target.reason }, { status: 201 });
}

export interface FleetWorkerDeps extends FleetSpawnDeps {
  issueOrigin: (issueId: string) => Promise<{ gitOrigin: string | null; projectKey: string } | null>;
  startLocal: (options: StartWorkerOptions) => Promise<{ id: string; queue?: DelegationQueueTicket }>;
  allocate: (issueId: string) => Promise<string>;
  writeStandIn: (localId: string, standIn: RemoteStandIn) => Promise<void>;
  dropStandIn: (localId: string) => Promise<void>;
  follow: (localId: string) => void;
  now: () => Date;
}

export const defaultFleetWorkerDeps = (): FleetWorkerDeps => ({
  ...defaultFleetSpawnDeps(),
  issueOrigin: async (issueId) => {
    const resolved = await Effect.runPromise(resolveProjectFromIssue(issueId)).catch(() => null);
    const project = resolved ? getProjectSync(resolved.projectKey) : null;
    return resolved && project ? { gitOrigin: gitOriginOf(project), projectKey: resolved.projectKey } : null;
  },
  startLocal: (options) => startWorker(options),
  allocate: allocateWorkerId,
  writeStandIn: writeRemoteStandIn,
  dropStandIn: (localId) => removeAgentStateDir(workerDir(localId), agentsRoot()).then(() => undefined),
  follow: (localId) => currentRemoteWorkerFollower()?.track(localId),
  now: () => new Date(),
});

/** `POST /api/fleet/workers`. */
export async function handleFleetWorker(raw: unknown, caller: FleetCaller, deps: FleetWorkerDeps = defaultFleetWorkerDeps()): Promise<HttpServerResponse.HttpServerResponse> {
  const body = asObject(raw);
  if (!body) return jsonResponse({ error: 'body must be an object' }, { status: 400 });
  const { machine, needs: rawNeeds, parentId: rawParent, ...workerFields } = body;
  if (machine !== undefined && machine !== null && typeof machine !== 'string') return jsonResponse({ error: 'machine must be a string' }, { status: 400 });
  const needs = parseNeeds(rawNeeds);
  if (typeof needs === 'string') return jsonResponse({ error: needs }, { status: 400 });
  const parentId = rawParent ?? null;
  if (parentId !== null && (typeof parentId !== 'string' || !PARENT_ID_RE.test(parentId))) {
    return jsonResponse({ error: 'parentId must be an agent id or conversation' }, { status: 400 });
  }
  const parsed = parseStartWorkerBody(workerFields);
  if (!parsed.ok) return jsonResponse({ error: parsed.error }, { status: 400 });
  // The token says who asks. Without one, the parent does, and then the sender header.
  const actorId = caller.askedBy ?? (parentId === null && typeof caller.actor === 'object' ? caller.actor.agentId : null);
  const delegationId = caller.delegationId !== undefined ? caller.delegationId
    : await openDelegation({ ...parsed.value, task: parsed.value.prompt, parentId, actorId, machine, needs });
  return recordAnswer(delegationId, () => placeWorker({ machine, needs, parentId, delegationId }, parsed.value, caller, deps), readJsonResponse);
}

async function placeWorker(
  { machine, needs, parentId, delegationId }: { machine: unknown; needs: string[]; parentId: string | null; delegationId: string | null },
  worker: StartWorkerOptions,
  caller: FleetCaller,
  deps: FleetWorkerDeps,
): Promise<HttpServerResponse.HttpServerResponse> {
  const { issueId } = worker;
  const project = await deps.issueOrigin(issueId);
  const gitOrigin = project?.gitOrigin ?? null;

  const target = await deps.resolveTarget(typeof machine === 'string' ? machine : undefined, gitOrigin, needs);
  const localOnly = connectorLocalOnly(target, caller);
  if (localOnly) return localOnly;
  if (!target.ok) return jsonResponse(target.body, { status: target.status });
  const chosen = { id: target.environmentId, label: target.label };
  const passedOver = (target.rejections ?? []).map(({ environmentId, label, reason }) => ({ id: environmentId, label, reason }));
  ledgerLog.place(delegationId, target.self ? 'local' : 'machine', target.self ? null : { kind: 'machine', ...chosen }, [{ ...chosen, reason: null }, ...passedOver]);
  if (target.self) {
    try {
      const { id, queue } = await deps.startLocal({ ...worker, parentId, delegationId, ...(caller.grant ? { recheck: { grant: caller.grant } } : {}) });
      return jsonResponse({ id, machine: machineOf(target), reason: target.reason, remote: false, ...(queue ? { queue } : {}) });
    } catch (error) {
      const refusal = budgetRefusalResponse(error) ?? policyRefusalResponse(error);
      if (refusal) return jsonResponse(refusal.body, { status: refusal.status });
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
    }
  }
  if (!project || gitOrigin === null) {
    return jsonResponse({ code: 'project-has-no-origin', error: `${issueId}'s project has no github_repo or gitlab_repo here, so ${target.label} cannot find it` }, { status: 409 });
  }
  // The other computer adds its own rules. Those of the operator here go along with them (PAN-8209).
  let policy: PolicySnapshot;
  try {
    policy = await applyPolicy({ issueId });
    requireAllowed(policy, `${target.environmentId}/role:worker`);
    await requireNoCredential(worker.prompt);
  } catch (error) {
    if (!(error instanceof FleetPolicyError || error instanceof VendorBoundaryError)) throw error;
    return jsonResponse({ code: error.code, error: error.message }, { status: 409 });
  }
  const localId = await deps.allocate(issueId);
  if (!ledgerLog.admit(delegationId, localId)) {
    await deps.dropStandIn(localId).catch(() => undefined);
    const canceled = new DelegationCanceledError();
    return jsonResponse({ code: canceled.code, error: canceled.message }, { status: 409 });
  }
  ledgerLog.governed(delegationId, receiptOf(policy, 'machine'));
  const { parentId: _ignored, ...door } = worker;
  const answer = await postWorkDoor(deps, target.link, '/api/machines/work/workers', { ...door, prompt: briefFor(policy, worker.prompt, 'machine'), gitOrigin, parentId }, caller);
  // The line of that computer, when its workers are all busy. Its own limit holds there (PAN-8212).
  const { id: remoteId, queue } = (answer.json ?? {}) as { id?: unknown; queue?: unknown };
  if (answer.status !== 200 || typeof remoteId !== 'string') {
    await deps.dropStandIn(localId).catch(() => undefined);
    // PAN-8542: a machine of somebody else answers 202 while its owner has not decided. That is no refusal.
    const held = answer.json as { waiting?: unknown; message?: unknown } | null;
    if (answer.status === 202 && held?.waiting === true) {
      ledgerLog.awaitsOwner(delegationId, typeof held.message === 'string' ? held.message : `${target.label} keeps it until its owner approves it.`);
      return jsonResponse(held, { status: 202 });
    }
    const refusal = ownerRefusal(answer.status, answer.json, target.link, { thisLabel: await deps.thisLabel(), projectKey: null });
    const { code, error } = (readJsonResponse(refusal).body ?? {}) as { code?: string; error?: string };
    // Without an answer in time the owner may have started the worker all the same.
    ledgerLog.refuse(delegationId, code ?? null, error ?? `${target.label} answered ${answer.status}`, code === 'machine-unreachable' ? 'unknown-delivery' : 'rejected');
    return refusal;
  }
  await deps.writeStandIn(localId, {
    v: 1, environmentId: target.environmentId, label: target.label, remoteId, parentId, issueId: issueId.toUpperCase(),
    createdAt: deps.now().toISOString(), state: 'running', lastSeq: 0, lastSeenAt: null, lastAssistantMessage: null, idleAgeMs: null, unreachableSince: null,
  });
  deps.follow(localId);
  return jsonResponse({ id: localId, machine: machineOf(target), reason: target.reason, remote: true, ...(queue ? { queue } : {}) });
}

export interface FleetIssueStartDeps<R> extends FleetWorkerDeps {
  spawn: (input: { body: Record<string, unknown>; internalRequest: false }) => Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, R>;
}

/** `POST /api/fleet/issues/:id/start`. */
export function handleFleetIssueStart<R>(
  issueId: string,
  raw: unknown,
  caller: FleetCaller,
  deps: FleetIssueStartDeps<R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, R> {
  // PAN-5489: any failure becomes a logged `500 {"error": <message>}`.
  return httpHandler(Effect.gen(function* () {
    const body = asObject(raw) ?? {};
    const fields = optionalStrings(body, ['machine', 'model', 'harness', 'effort']);
    if (typeof fields === 'string') return jsonResponse({ error: fields }, { status: 400 });
    const needs = parseNeeds(body['needs']);
    if (typeof needs === 'string') return jsonResponse({ error: needs }, { status: 400 });
    const { machine, ...options } = fields;
    const project = yield* Effect.promise(() => deps.issueOrigin(issueId));
    if (!project) return jsonResponse({ code: 'unknown-project', error: `No project on this machine owns ${issueId}` }, { status: 404 });
    const target = yield* Effect.promise(() => deps.resolveTarget(machine, project.gitOrigin, needs));
    const localOnly = connectorLocalOnly(target, caller);
    if (localOnly) return localOnly;
    if (!target.ok) return jsonResponse(target.body, { status: target.status });
    if (target.self) {
      if (!caller.viaToken) return jsonResponse({ code: 'use-local-start', error: `${issueId} would start on this machine; run pan start ${issueId} without --machine` }, { status: 400 });
      const response = yield* deps.spawn({ body: { issueId, ...options }, internalRequest: false });
      if (response.status !== 200) return response;
      return jsonResponse({ issueId: issueId.toUpperCase(), agentId: `agent-${issueId.toLowerCase()}`, machine: machineOf(target), reason: target.reason });
    }
    if (project.gitOrigin === null) {
      return jsonResponse({ code: 'project-has-no-origin', error: `${project.projectKey} has no github_repo or gitlab_repo, so ${target.label} cannot find it` }, { status: 409 });
    }
    const answer = yield* Effect.promise(() => postWorkDoor(deps, target.link, `/api/machines/work/issues/${encodeURIComponent(issueId)}/start`, { ...options, gitOrigin: project.gitOrigin }, caller));
    if (answer.status !== 200) {
      const thisLabel = yield* Effect.promise(() => deps.thisLabel());
      return ownerRefusal(answer.status, answer.json, target.link, { thisLabel, projectKey: project.projectKey });
    }
    const started = answer.json as { issueId?: unknown; agentId?: unknown } | null;
    return jsonResponse({ issueId: started?.issueId ?? issueId.toUpperCase(), agentId: started?.agentId ?? null, machine: machineOf(target), reason: target.reason });
  }));
}

export interface FleetWorkerStopDeps {
  read: (localId: string) => Promise<RemoteStandIn | null>;
  write: (localId: string, standIn: RemoteStandIn) => Promise<void>;
  fetchPeer: FleetSpawnDeps['fetchPeer'];
}

const defaultFleetWorkerStopDeps = (): FleetWorkerStopDeps => ({
  read: readRemoteStandIn,
  write: writeRemoteStandIn,
  fetchPeer: (environmentId, path, init) => linkFetch(environmentId, path, init),
});

/** `POST /api/fleet/workers/:id/stop`. */
export async function handleFleetWorkerStop(localId: string, caller: FleetCaller, deps: FleetWorkerStopDeps = defaultFleetWorkerStopDeps()): Promise<HttpServerResponse.HttpServerResponse> {
  const standIn = await deps.read(localId);
  if (!standIn || isFollowedHere(standIn)) return jsonResponse({ code: 'unknown-stand-in', error: `${localId} is not a worker on another machine; stop it with POST /api/workers/${localId}/stop` }, { status: 404 });
  const link = { environmentId: standIn.environmentId, label: standIn.label } as MachineLink;
  const answer = await postWorkDoor({ fetchPeer: deps.fetchPeer }, link, `/api/workers/${encodeURIComponent(standIn.remoteId)}/stop`, {}, caller);
  if (answer.status !== 200 && !(answer.status === 404 && (answer.json as { code?: unknown } | null)?.code === 'unknown-worker')) {
    return jsonResponse(answer.json, { status: answer.status });
  }
  await deps.write(localId, { ...standIn, state: 'stopped' });
  return jsonResponse({ stopped: true });
}

export interface FleetMachinesDeps {
  self: () => Promise<{ environmentId: string; label: string }>;
  selfLoad: () => LoadSample | null;
  selfTags: () => string[];
  links: () => Promise<MachineLink[]>;
  status: LinkStatusSource['status'];
}

const defaultFleetMachinesDeps = (): FleetMachinesDeps => ({
  self: async () => {
    const identity = await ensureEnvironmentIdentity();
    return { environmentId: identity.environmentId, label: identity.label };
  },
  selfLoad: currentMachineLoad,
  selfTags: () => currentMachineProfile()?.tags ?? [],
  links: listLinks,
  status: (linkId) => (currentLinkSupervisor() ?? connectingStatusSource).status(linkId),
});

/** `GET /api/fleet/machines`: this machine, then every visible, non-revoked link. */
export async function buildFleetMachines(deps: FleetMachinesDeps = defaultFleetMachinesDeps()) {
  const [self, links] = await Promise.all([deps.self(), deps.links()]);
  return [
    { ...self, thisMachine: true, state: 'online', load: deps.selfLoad(), tags: deps.selfTags() },
    ...links.filter((link) => !link.revokedAt && link.hidden !== true).map((link) => {
      const live = deps.status(link.id);
      return { environmentId: link.environmentId, label: link.label, thisMachine: false, state: live.state, load: live.load ?? null, tags: live.tags ?? [] };
    }),
  ];
}

export const readFleetBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    return text ? (JSON.parse(text) as unknown) : null;
  } catch {
    return null;
  }
});

/** The gate every fleet write route shares: no channel caller, then auth with CSRF for cookies. */
export const fleetWriteGate = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  return refuseFleetRequest(channelOfRequest(request) !== null, () => rejectUnsafeDashboardMutationRequest(request));
});

/** Like fleetWriteGate, but a connector's link channel may spawn on this machine (PAN-4950 D-5). */
export const fleetSpawnGate = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const viaChannel = channelOfRequest(request) !== null && resolveRequestCredential(request)?.kind !== 'connector';
  return refuseFleetRequest(viaChannel, () => rejectUnsafeDashboardMutationRequest(request));
});

const placementRoute = HttpRouter.add(
  'POST',
  '/api/fleet/placement',
  Effect.gen(function* () {
    const refused = yield* fleetWriteGate;
    if (refused) return refused;
    const body = yield* readFleetBody;
    return yield* Effect.promise(() => handleFleetPlacement(body));
  }),
);

/** The caller of a fleet spawn route from its credential and sender header. */
export const fleetCallerOf = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const raw = (request.headers as Record<string, string | string[] | undefined>)[SENDER_HEADER];
  return fleetCaller(resolveRequestCredential(request), Array.isArray(raw) ? raw[0] : raw);
});

const conversationsRoute = HttpRouter.add(
  'POST',
  '/api/fleet/conversations',
  Effect.gen(function* () {
    const refused = yield* fleetSpawnGate;
    if (refused) return refused;
    const caller = yield* fleetCallerOf;
    if (!caller) return jsonResponse({ error: `invalid ${SENDER_HEADER} header` }, { status: 400 });
    const body = yield* readFleetBody;
    const request = yield* HttpServerRequest.HttpServerRequest;
    return yield* Effect.promise(() => handleFleetConversation(body, { ...caller, startOrigin: conversationStartOriginForRequest(request) }));
  }),
);

const workersRoute = HttpRouter.add(
  'POST',
  '/api/fleet/workers',
  Effect.gen(function* () {
    const refused = yield* fleetSpawnGate;
    if (refused) return refused;
    const caller = yield* fleetCallerOf;
    if (!caller) return jsonResponse({ error: `invalid ${SENDER_HEADER} header` }, { status: 400 });
    const body = yield* readFleetBody;
    if (asksForMatch(body)) {
      const credential = resolveRequestCredential(yield* HttpServerRequest.HttpServerRequest);
      const matched = yield* Effect.promise(() => startMatchedWorker(credential, body as Record<string, unknown>));
      return jsonResponse(matched.body, { status: matched.status });
    }
    return yield* Effect.promise(() => handleFleetWorker(body, caller));
  }),
);

const workerStopRoute = HttpRouter.add(
  'POST',
  '/api/fleet/workers/:id/stop',
  Effect.gen(function* () {
    const refused = yield* fleetWriteGate;
    if (refused) return refused;
    const caller = yield* fleetCallerOf;
    if (!caller) return jsonResponse({ error: `invalid ${SENDER_HEADER} header` }, { status: 400 });
    const params = yield* HttpRouter.params;
    return yield* Effect.promise(() => handleFleetWorkerStop(params['id'] ?? '', caller));
  }),
);

const issueStartRoute = HttpRouter.add(
  'POST',
  '/api/fleet/issues/:id/start',
  Effect.gen(function* () {
    const refused = yield* fleetSpawnGate;
    if (refused) return refused;
    const caller = yield* fleetCallerOf;
    if (!caller) return jsonResponse({ error: `invalid ${SENDER_HEADER} header` }, { status: 400 });
    const params = yield* HttpRouter.params;
    const body = yield* readFleetBody;
    return yield* handleFleetIssueStart(params['id'] ?? '', body, caller, { ...defaultFleetWorkerDeps(), spawn: spawnIssueAgentForRoute });
  }),
);

const machinesRoute = HttpRouter.add(
  'GET',
  '/api/fleet/machines',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuseFleetRequest(channelOfRequest(request) !== null, () => rejectUnauthorizedDashboardRequest(request));
    if (refused) return refused;
    return jsonResponse(yield* Effect.promise(() => buildFleetMachines()));
  }),
);

export const fleetWorkRouteLayer = Layer.mergeAll(placementRoute, conversationsRoute, workersRoute, workerStopRoute, issueStartRoute, machinesRoute);
