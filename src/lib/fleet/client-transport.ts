/**
 * One request to a registered external agent over A2A v1.0 (PAN-8205), in the
 * binding its registration chose: HTTP+JSON or JSON-RPC.
 *
 * - The address is the registered one. No answer changes it, and a redirect is
 *   refused, because the request can carry the gateway's key.
 * - The key goes only to the origin of the gateway it belongs to
 *   (`credentialHeaders`), and is read for each request, never kept.
 * - An error is one of the fixed texts here, with at most a status or code
 *   number: an answer can repeat the key or hold instructions.
 */
import { randomUUID } from 'node:crypto';

import { Agent, fetch as undiciFetch } from 'undici';

import { loadConfigSync } from '../config-yaml.js';
import type { GatewayConfig } from '../config-yaml/gateways.js';
import { isCertificateFailure } from '../network/failure.js';
import { networkCall, NetworkPausedError } from '../network/network-call.js';
import { hostOf } from '../network/outbound.js';
import { readGatewayKey } from './gateway-keys.js';

export const A2A_VERSION = '1.0';
export type A2aBinding = 'HTTP+JSON' | 'JSONRPC';

/** What a registration keeps of an external agent (`client-register.ts`). */
export interface A2aAgent {
  /** `<host>[/<path>]` of the address the operator gave. */
  id: string;
  endpoint: string;
  binding: A2aBinding;
  protocolVersion: typeof A2A_VERSION;
  /** Part of the address: the specification sends it back with every request. */
  tenant?: string;
  /** The custom gateway that holds the key, or null for an agent that needs none. */
  gateway: string | null;
  /** The name of the stored key; never the key. */
  secretRef: string | null;
  registeredAt: string;
}

export type A2aFailureCode =
  // Setup
  | 'bad-address' | 'private-host' | 'unknown-gateway' | 'gateway-origin' | 'needs-credential' | 'malformed-card'
  | 'incompatible-interface' | 'origin-changed' | 'endpoint-changed' | 'unknown-agent' | 'gateway-changed' | 'key-missing'
  // A request
  | 'unauthorized' | 'not-granted' | 'redirected' | 'no-route' | 'task-not-found' | 'rejected' | 'refused' | 'malformed-response'
  | 'bad-gateway' | 'server-error' | 'not-now' | 'queue-full' | 'unreachable' | 'disconnected' | 'timeout';

/** The message can have reached the agent although no usable answer came back. */
const MAY_HAVE_ARRIVED: ReadonlySet<A2aFailureCode> = new Set(['bad-gateway', 'server-error', 'disconnected', 'timeout', 'malformed-response']);

/** A failure whose text is safe to show and to store. */
export class A2aError extends Error {
  constructor(readonly code: A2aFailureCode, message: string) {
    super(message);
    this.name = 'A2aError';
  }

  get mayHaveArrived(): boolean {
    return MAY_HAVE_ARRIVED.has(this.code);
  }
}

export interface A2aTransportDeps {
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  gateway?: (name: string) => GatewayConfig | null;
  readKey?: (keyRef: string) => Promise<string | null>;
}

export type A2aOperation =
  | { method: 'SendMessage'; body: Record<string, unknown> }
  | { method: 'GetTask' | 'CancelTask'; taskId: string };

/** Files travel inside the answer as base64. */
export const MAX_ANSWER_BYTES = 32 * 1024 * 1024;
const NOT_SENT_CODES: ReadonlySet<unknown> = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EHOSTDOWN', 'UND_ERR_CONNECT_TIMEOUT',
]);

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

let dispatcher: Agent | undefined;
/** An agent may think for minutes before it answers; the caller's signal is the only time limit. */
const patientFetch = (url: string, init: RequestInit): Promise<Response> => {
  dispatcher ??= new Agent({ headersTimeout: 0, bodyTimeout: 0 });
  return undiciFetch(url, { ...init, dispatcher } as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>;
};

export function configuredGateway(name: string): GatewayConfig | null {
  return loadConfigSync().config.customGateways?.gateways.get(name) ?? null;
}

/** The headers that open the gateway, or none for an agent without one. Throws before any request when the key may not go to `url`. */
export async function credentialHeaders(
  url: string,
  owner: Pick<A2aAgent, 'id' | 'gateway' | 'secretRef'>,
  deps: A2aTransportDeps = {},
): Promise<Record<string, string>> {
  if (owner.gateway === null) return {};
  const gateway = (deps.gateway ?? configuredGateway)(owner.gateway);
  if (!gateway || gateway.keyRef !== owner.secretRef || new URL(gateway.baseUrl).origin !== new URL(url).origin) {
    throw new A2aError('gateway-changed', `The gateway ${owner.gateway} was changed or removed since ${owner.id} was registered, so its key was not sent. The operator must register the agent again.`);
  }
  const key = await (deps.readKey ?? readGatewayKey)(gateway.keyRef);
  if (key === null) throw new A2aError('key-missing', `No key is stored for the gateway ${gateway.name}. Call request_secret with the name ${gateway.keyRef} once; every agent behind this gateway uses it.`);
  return { ...gateway.headers, authorization: `Bearer ${key}` };
}

export interface HttpAnswer {
  status: number;
  /** The parsed body, or undefined when it is not JSON. */
  json: unknown;
}

/**
 * One request without redirects. `who` names the other side in an error. A `patient` one may take minutes to be
 * answered: it waits for its turn as long as `signal` allows, and takes no turn away from the short requests to that host.
 */
export async function requestJson(who: string, url: string, init: RequestInit, signal: AbortSignal, deps: A2aTransportDeps = {}, patient = false): Promise<HttpAnswer> {
  let begun = false;
  try {
    return await networkCall({ host: hostOf(url), lane: 'foreground', signal, ...(patient ? { slots: 'patient', maxWaitMs: Infinity } : {}) }, async () => {
      begun = true;
      const response = await (deps.fetchImpl ?? patientFetch)(url, { ...init, redirect: 'manual', signal });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new A2aError('redirected', `${who} answered with a redirect. Overdeck does not follow it. The operator must register the final address.`);
      }
      return { status: response.status, json: parseJson(await readLimited(who, response)) };
    });
  } catch (error) {
    if (error instanceof A2aError) throw error;
    if (!begun && (signal.aborted || (error instanceof NetworkPausedError && error.reason === 'busy'))) {
      throw new A2aError('queue-full', `Nothing was sent to ${who}: other requests to its host were still waiting for their answers. Try again when they are done.`);
    }
    if (error instanceof NetworkPausedError || isCertificateFailure(error) || neverSent(error)) {
      throw new A2aError('unreachable', `${who} could not be reached, and nothing was sent. Check that it runs and that its certificate is valid.`);
    }
    if (signal.aborted) throw new A2aError('timeout', `${who} did not answer in time.`);
    throw new A2aError('disconnected', `The connection to ${who} broke before its answer came.`);
  }
}

function neverSent(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && isRecordOrError(current); depth += 1) {
    if (NOT_SENT_CODES.has(current.code)) return true;
    if (Array.isArray(current.errors) && current.errors.some(neverSent)) return true;
    current = current.cause;
  }
  return false;
}

const isRecordOrError = (value: unknown): value is { code?: unknown; cause?: unknown; errors?: unknown } => typeof value === 'object' && value !== null;

async function readLimited(who: string, response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (!response.body) return '';
  // Leaving the loop cancels the body.
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_ANSWER_BYTES) throw new A2aError('malformed-response', `${who} answered with more than ${MAX_ANSWER_BYTES / 1024 / 1024} MB, which Overdeck does not read.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Send one operation and answer its result: `{ task }` or `{ message }` for SendMessage, a task for the others. */
export async function callA2aAgent(agent: A2aAgent, operation: A2aOperation, signal: AbortSignal, deps: A2aTransportDeps = {}): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = { accept: 'application/a2a+json, application/json', 'a2a-version': agent.protocolVersion, ...await credentialHeaders(agent.endpoint, agent, deps) };
  const tenant = agent.tenant === undefined ? {} : { tenant: agent.tenant };
  const parameters = operation.method === 'SendMessage' ? { ...tenant, ...operation.body } : { ...tenant, id: operation.taskId };
  const patient = operation.method === 'SendMessage';
  if (agent.binding === 'JSONRPC') {
    const id = randomUUID();
    const answer = await requestJson(agent.id, agent.endpoint, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: operation.method, params: parameters }),
    }, signal, deps, patient);
    return rpcResult(agent, answer, id);
  }
  const base = agent.endpoint.replace(/\/+$/, '');
  const post = (path: string, body: unknown) => requestJson(agent.id, `${base}${path}`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/a2a+json' }, body: JSON.stringify(body),
  }, signal, deps, patient);
  if (operation.method === 'SendMessage') return httpResult(agent, await post('/message:send', parameters));
  const task = `/tasks/${encodeURIComponent(operation.taskId)}`;
  if (operation.method === 'CancelTask') return httpResult(agent, await post(`${task}:cancel`, tenant));
  const query = agent.tenant === undefined ? '' : `?tenant=${encodeURIComponent(agent.tenant)}`;
  return httpResult(agent, await requestJson(agent.id, `${base}${task}${query}`, { method: 'GET', headers }, signal, deps));
}

/** The refusals a gateway or proxy gives in both bindings. */
function refuseStatus(agent: A2aAgent, status: number): void {
  const key = agent.gateway === null ? 'without a key' : `with the key of the gateway ${agent.gateway} (${agent.secretRef})`;
  if (status === 401) {
    throw new A2aError('unauthorized', `${agent.id} refused the sign-in ${key} (HTTP 401). ${agent.gateway === null ? 'Register the agent through a gateway that holds its key.' : `Store a valid key: call request_secret with the name ${agent.secretRef}.`}`);
  }
  if (status === 403) throw new A2aError('not-granted', `Not granted for ${agent.id} ${key} (HTTP 403). Ask the person who runs ${agent.gateway === null ? 'the agent' : 'the gateway'} for access; a new try will not help.`);
  if (status === 429) throw new A2aError('not-now', `${agent.id} or a gateway before it takes no more requests at this time (HTTP 429). Try again later.`);
  // Some gateways say this when the agent behind them was too slow, so the request can have arrived.
  if (status === 408) throw new A2aError('timeout', `${agent.id} did not answer in time (HTTP 408).`);
  if (status === 502) throw new A2aError('bad-gateway', `The gateway before ${agent.id} could not get an answer from it (HTTP 502).`);
  if (status >= 500) throw new A2aError('server-error', `${agent.id} failed while it handled the request (HTTP ${status}).`);
}

const malformed = (agent: A2aAgent): A2aError =>
  new A2aError('malformed-response', `${agent.id} answered with something that is not an A2A ${A2A_VERSION} ${agent.binding} answer.`);
const taskNotFound = (agent: A2aAgent): A2aError => new A2aError('task-not-found', `${agent.id} does not know this task any more. For a new request, use a fresh context.`);
const versionRefused = (agent: A2aAgent): A2aError => new A2aError('incompatible-interface', `${agent.id} does not accept A2A ${A2A_VERSION}.`);
const rejected = (agent: A2aAgent, code: string): A2aError =>
  new A2aError('rejected', `${agent.id} rejected the request (${code}). If this was a follow-up, its old context may be gone: try again with a fresh context.`);

function rpcResult(agent: A2aAgent, { status, json }: HttpAnswer, id: string): Record<string, unknown> {
  refuseStatus(agent, status);
  if (!isRecord(json) || json['jsonrpc'] !== '2.0') {
    if (status === 404 || status === 405) throw noRoute(agent);
    throw malformed(agent);
  }
  if (isRecord(json['error'])) {
    const code = json['error']['code'];
    if (code === -32001) throw taskNotFound(agent);
    // -32601: the method names of v1.0 are unknown there.
    if (code === -32009 || code === -32601) throw versionRefused(agent);
    throw typeof code === 'number' ? rejected(agent, `code ${code}`) : malformed(agent);
  }
  if (json['id'] !== id || !isRecord(json['result'])) throw malformed(agent);
  return json['result'];
}

const noRoute = (agent: A2aAgent): A2aError => new A2aError('no-route', `There is no A2A ${agent.binding} service at the registered address of ${agent.id}.`);

function httpResult(agent: A2aAgent, { status, json }: HttpAnswer): Record<string, unknown> {
  refuseStatus(agent, status);
  if (status >= 200 && status < 300) {
    if (!isRecord(json)) throw malformed(agent);
    return json;
  }
  // The specification answers google.rpc.Status, its examples also a problem document. Anything else is not from an agent.
  const error = isRecord(json) && isRecord(json['error']) ? json['error'] : null;
  const details = Array.isArray(error?.['details']) ? error['details'].filter(isRecord) : null;
  if (details === null && typeof error?.['status'] !== 'string' && !(isRecord(json) && typeof json['type'] === 'string')) {
    if (status === 404 || status === 405) throw noRoute(agent);
    throw new A2aError('refused', `${agent.id} or a gateway before it refused the request (HTTP ${status}).`);
  }
  if (details?.some((detail) => detail['reason'] === 'VERSION_NOT_SUPPORTED')) throw versionRefused(agent);
  if (status === 404) throw taskNotFound(agent);
  throw rejected(agent, `HTTP ${status}`);
}
