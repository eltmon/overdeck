/**
 * The one rule for who may send work to an external A2A agent (PAN-8205),
 * behind both doors: `POST /api/workers` with `a2a` (the CLI, the dashboard)
 * and `POST /api/self/workers` with `a2a` (`delegate_task`).
 *
 * The caller is what the managed-bot admission reads from the credential
 * (PAN-8187), never a field of the body. The operator, with the CLI or in the
 * dashboard, and the operator's own agents may ask. Everybody else needs a
 * grant, and there is none for an external agent. Asking gives no right to
 * approve: nothing here, and nothing that the external agent answers, reaches an
 * approval.
 */
import type { DelegationParty } from '@overdeck/contracts';
import { HttpServerResponse } from 'effect/http';

import { emitActivityEntry } from '../../../lib/activity-logger.js';
import { getAgentState } from '../../../lib/agents/agent-state-read.js';
import { isWorkerId } from '../../../lib/agents/worker/ids.js';
import { PARENT_ID_RE } from '../../../lib/agents/worker/start.js';
import { budgetRefusalResponse } from '../../../lib/cloister/factory-limits-gate.js';
import { readClientFile } from '../../../lib/fleet/client-parts.js';
import { sendClient, type SendClientRequest } from '../../../lib/fleet/client-send.js';
import { A2aError } from '../../../lib/fleet/client-transport.js';
import { listClientAgents } from '../../../lib/fleet/client-register.js';
import { DelegationCanceledError } from '../../../lib/fleet/log-ledger.js';
import { openDelegation, recordAnswer } from '../../../lib/fleet/log-open.js';
import { MatchRefusedError } from '../../../lib/fleet/match-guard.js';
import { policyRefusalResponse } from '../../../lib/fleet/policy-apply.js';
import { ticketText } from '../../../lib/fleet/queue-admit.js';
import { contentDisposition, DOWNLOAD_CSP } from '../../../lib/http/download-headers.js';
import { requireIssueProjectPath, requireStartableIssue } from '../../../lib/issue-home.js';
import { getConversationByTmuxSession } from '../../../lib/overdeck/conversations.js';
import { IssueHomeMissingError } from '../../../lib/workspace-manager/issue-members.js';
import { admissionManagedBotAuthority, type ManagedBotCaller } from '../services/managed-bots/authority-admission.js';
import { jsonResponse } from '../http-helpers.js';
import { grantOf } from '../queue-grant.js';
import type { DashboardCredential } from './dashboard-auth.js';
import type { SelfRouteResult } from './self-jobs.js';
import { type SelfCallerDeps, selfCallerFromCredential, workerParentOf } from '../self-caller.js';

const MAX_NAME_LENGTH = 120;
/** What a local worker takes and an external agent has no use for. */
const LOCAL_FIELDS = ['model', 'harness', 'effort', 'readOnly', 'machine', 'needs', 'chrome', 'cwd'] as const;

export interface A2aWorkerDeps {
  identify?: (credential: DashboardCredential | null) => Promise<ManagedBotCaller | null>;
  send?: typeof sendClient;
  /** Throws when the issue has no project here. */
  requireIssue?: (issueId: string) => void;
  parentExists?: (parentId: string) => boolean;
}

const defaults: Required<A2aWorkerDeps> = {
  identify: (credential) => admissionManagedBotAuthority().identify({ via: 'credential', credential }),
  send: sendClient,
  requireIssue: (issueId) => {
    requireStartableIssue(issueId);
    requireIssueProjectPath(issueId);
  },
  parentExists: (parentId) => getAgentState(parentId) !== null || getConversationByTmuxSession(parentId) !== null,
};

function mayAsk(caller: ManagedBotCaller | null): caller is ManagedBotCaller {
  if (caller === null || caller.parentJobId !== null) return false;
  return caller.principal.kind === 'agent' || (caller.principal.kind === 'operator' && caller.own?.includes('request') === true);
}

/** Whether a caller whose work had to wait for a place may still send it (PAN-8212). Null when it may. */
export async function refuseWaitingA2a(credential: DashboardCredential, issueId: string, deps: Pick<A2aWorkerDeps, 'identify' | 'requireIssue'> = {}): Promise<{ code: string; text: string } | null> {
  if (!mayAsk(await (deps.identify ?? defaults.identify)(credential))) return { code: 'no-grant', text: NO_GRANT };
  try {
    (deps.requireIssue ?? defaults.requireIssue)(issueId);
    return null;
  } catch (error) {
    return { code: 'issue-not-startable', text: error instanceof Error ? error.message : String(error) };
  }
}

const NO_GRANT = 'You have no grant to send work to an external agent. Only the operator of this Overdeck and their own agents may.';

/**
 * `POST /api/workers` with `a2a`. An agent that comes with its own token is the parent, and works on its own issue, as at
 * `POST /api/self/workers`. The operator's credential, which the CLI has, names both.
 */
export async function handleA2aWorkerPost(credential: DashboardCredential | null, body: Record<string, unknown>, deps: A2aWorkerDeps & { caller?: SelfCallerDeps } = {}): Promise<SelfRouteResult> {
  if (credential?.kind !== 'token' || !credential.agentId) return handleA2aWorkerStart(credential, body, deps);
  const resolved = selfCallerFromCredential(credential, deps.caller);
  if (!resolved.ok) return { status: resolved.status, body: resolved.body };
  const { caller } = resolved;
  if (caller.issueId === null || typeof body['issueId'] !== 'string' || body['issueId'].toUpperCase() !== caller.issueId.toUpperCase()) {
    const refusal: SelfRouteResult = { status: 403, body: { code: 'not-your-issue', error: 'An agent sends work to an external agent only for its own issue.' } };
    const { a2a, prompt } = body;
    if (typeof prompt !== 'string' || !prompt.trim()) return refusal;
    const delegationId = await openDelegation({ issueId: caller.issueId, parentId: workerParentOf(caller), task: prompt, a2a });
    return recordAnswer(delegationId, async () => refusal, (answer) => answer);
  }
  return handleA2aWorkerStart(credential, { ...body, issueId: caller.issueId, parentId: workerParentOf(caller) }, deps);
}

/** Start one run. `issueId` and `parentId` of an agent come from its token: both callers of this function see to that. */
export async function handleA2aWorkerStart(
  credential: DashboardCredential | null,
  body: Record<string, unknown>,
  overrides: A2aWorkerDeps = {},
  /** The row of the door before this one in the delegation log. */
  openedAs?: string | null,
  /**
   * For a request that was matched by capabilities (PAN-8208): whether the agent may still get this work, the policy that it was
   * matched with (PAN-8209), and what is asked again when it has to wait for a place (PAN-8212).
   */
  matched: Pick<SendClientRequest, 'confirm' | 'policy' | 'recheck'> = {},
): Promise<SelfRouteResult> {
  const deps = { ...defaults, ...overrides };
  const bad = (error: string): SelfRouteResult => ({ status: 400, body: { error } });
  const { a2a, prompt, issueId, parentId = null, freshContext = false, name } = body;
  if (typeof a2a !== 'string' || !a2a.trim()) return bad('a2a must be the id of a registered external agent');
  if (typeof prompt !== 'string' || !prompt.trim()) return bad('prompt must be a non-empty string');
  if (typeof issueId !== 'string' || !issueId.trim()) return bad('issueId must be a non-empty string');
  if (parentId !== null && (typeof parentId !== 'string' || !PARENT_ID_RE.test(parentId))) return bad('parentId must be an agent id or conversation');
  if (typeof freshContext !== 'boolean') return bad('freshContext must be true or false');
  if (name !== undefined && (typeof name !== 'string' || name.length > MAX_NAME_LENGTH)) return bad(`name must be text of at most ${MAX_NAME_LENGTH} characters`);
  const local = LOCAL_FIELDS.filter((field) => body[field] !== undefined && body[field] !== null && body[field] !== false);
  if (local.length > 0) return bad(`a2a cannot be combined with ${local.join(', ')}: the external agent chooses how it works`);

  const caller = await deps.identify(credential);
  const delegationId = openedAs !== undefined ? openedAs : await openDelegation({ issueId, parentId, stranger: strangerOf(caller), task: prompt, a2a });
  const run: A2aStart = { agentId: a2a, task: prompt, issueId, parentId, freshContext, delegationId, ...(name ? { name } : {}), recheck: { grant: grantOf(credential) }, ...matched };
  return recordAnswer(delegationId, () => startA2aRun(caller, run, deps), (answer) => answer);
}

type A2aStart = Omit<SendClientRequest, 'caller' | 'knownParentId'>;

/** Whom the delegation log names instead of the operator or the parent. */
function strangerOf(caller: ManagedBotCaller | null): DelegationParty | null {
  if (caller === null) return { kind: 'other', id: 'unknown', label: 'unknown' };
  const { kind, id, label } = caller.principal;
  return kind === 'operator' || kind === 'agent' ? null : { kind, id, label };
}

async function startA2aRun(caller: ManagedBotCaller | null, run: A2aStart, deps: Required<A2aWorkerDeps>): Promise<SelfRouteResult> {
  const { issueId, parentId } = run;
  if (!mayAsk(caller)) {
    return { status: 403, body: { code: 'no-grant', error: NO_GRANT } };
  }
  try {
    deps.requireIssue(issueId);
    const { id, agentId, queue } = await deps.send({
      ...run,
      caller: { kind: caller.principal.kind, id: caller.principal.id, source: caller.source },
      knownParentId: parentId !== null && deps.parentExists(parentId) ? parentId : null,
    });
    emitActivityEntry({ source: 'dashboard', level: 'info', audience: 'timeline', message: queue ? `Worker ${id} ${ticketText(queue)}` : `Sent worker ${id} to the external agent ${agentId}`, issueId: issueId.toUpperCase(), details: JSON.stringify({ workerId: id }) });
    return { status: 200, body: { id, a2a: agentId, state: 'waiting', message: queue ? ticketText(queue) : `sent to ${agentId}, waiting`, ...(queue ? { queue } : {}) } };
  } catch (error) {
    const refusal = budgetRefusalResponse(error) ?? policyRefusalResponse(error);
    if (refusal) return { status: refusal.status, body: { ...refusal.body } };
    if (error instanceof IssueHomeMissingError) return { status: 409, body: { code: 'issue-home-missing', error: error.message } };
    if (error instanceof DelegationCanceledError || error instanceof MatchRefusedError) return { status: 409, body: { code: error.code, error: error.message } };
    if (!(error instanceof A2aError)) throw error;
    return refusalOf(error, run.agentId);
  }
}

async function refusalOf(error: A2aError, agentId: string): Promise<SelfRouteResult> {
  const body = { code: error.code, error: error.message };
  if (error.code === 'unknown-agent') return { status: 404, body };
  if (error.code !== 'key-missing') return { status: 409, body };
  const agent = (await listClientAgents()).find(({ id }) => id === agentId.trim());
  return {
    status: 409,
    body: { ...body, ...(agent?.secretRef ? { next: { tool: 'request_secret', arguments: { name: agent.secretRef, prompt: `The key of the gateway ${agent.gateway}, which opens external agents` } } } : {}) },
  };
}

/** A file of a run, as a download that no browser renders and no cache keeps. */
export async function clientFileResponse(workerId: string, rawName: string): Promise<HttpServerResponse.HttpServerResponse> {
  let name = '';
  try {
    name = decodeURIComponent(rawName);
  } catch {
    // Not a name.
  }
  const found = isWorkerId(workerId) ? await readClientFile(workerId, name) : null;
  if (!found) return jsonResponse({ code: 'unknown-file', error: 'no such file' }, { status: 404 });
  return HttpServerResponse.uint8Array(new Uint8Array(found.bytes), {
    contentType: 'application/octet-stream',
    headers: {
      'Content-Disposition': contentDisposition('attachment', found.file.name),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': DOWNLOAD_CSP,
      'Cache-Control': 'no-store',
    },
  });
}
