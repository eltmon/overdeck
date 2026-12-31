/**
 * External agents that Overdeck may send work to (PAN-8205, FR-1).
 *
 * The operator registers the address of an agent's card once, directly or
 * through a custom gateway of PAN-8204. The card is only a proposal of the other
 * side: Overdeck takes the first A2A v1.0 interface it can speak that lies on
 * the approved origin and below the approved path, asks that interface for a
 * task that does not exist to prove that it speaks the binding, and keeps the
 * address. Nothing reads the card again, so the agent cannot move its endpoint;
 * another endpoint needs a removal and a new registration by the operator.
 *
 * Kept in `<overdeck home>/a2a/agents.json`: address, version, binding, tenant,
 * gateway name and the name of the stored key. Never the key, and no text of the
 * card: its name, description and skills are claims that nobody checked. Only the
 * description goes on, to the capability catalog (PAN-8207), which marks it as such a claim.
 *
 * The route that calls this is for the operator (`routes/a2a-agents.ts`); an
 * agent can use a registered agent and cannot add or change one.
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { hostReach, type GatewayConfig } from '../config-yaml/gateways.js';
import { writeFileAtomic } from '../model-presets/state.js';
import { getOverdeckHome } from '../paths.js';
import {
  A2A_VERSION, type A2aAgent, type A2aBinding, A2aError, type A2aTransportDeps, callA2aAgent, configuredGateway, credentialHeaders, isRecord, requestJson,
} from './client-transport.js';
import { readGatewayKey } from './gateway-keys.js';

export const CARD_PATH = '/.well-known/agent-card.json';
export const REGISTER_TIMEOUT_MS = 15_000;
const MAX_TENANT_LENGTH = 200;

export interface RegisterClientInput {
  /** The address of the agent card, or the address the card's well-known path is below. */
  cardUrl: string;
  /** The custom gateway whose key opens the agent. */
  gateway?: string | null;
  /** The operator says that an address on this computer or the local network is meant. */
  privateHost?: boolean;
}

export interface RegisterClientDeps extends A2aTransportDeps {
  now?: () => Date;
  /** Gets the description of the card after the agent was registered, or null without a usable one. */
  describe?: (agentId: string, description: string | null) => void;
}

function agentsFile(): string {
  return join(getOverdeckHome(), 'a2a', 'agents.json');
}

function isA2aAgent(value: unknown): value is A2aAgent {
  return isRecord(value) && typeof value['id'] === 'string' && typeof value['endpoint'] === 'string'
    && (value['binding'] === 'HTTP+JSON' || value['binding'] === 'JSONRPC') && value['protocolVersion'] === A2A_VERSION;
}

/** Every registered agent, by id. */
export async function listClientAgents(): Promise<A2aAgent[]> {
  let text: string;
  try {
    text = await readFile(agentsFile(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const parsed = JSON.parse(text) as { agents?: unknown };
  return Array.isArray(parsed.agents) ? parsed.agents.filter(isA2aAgent) : [];
}

export async function findClientAgent(id: string): Promise<A2aAgent> {
  const agents = await listClientAgents();
  const found = agents.find((agent) => agent.id === id.trim());
  if (found) return found;
  const known = agents.length === 0 ? 'No external agent is registered.' : `Registered: ${agents.map((agent) => agent.id).join(', ')}.`;
  throw new A2aError('unknown-agent', `That external agent is not registered. ${known} The operator adds one with: pan worker a2a add <card address>`);
}

/** One change of the file at a time; the dashboard is its only writer. */
let changes: Promise<unknown> = Promise.resolve();
function change<T>(run: (agents: A2aAgent[]) => Promise<T>): Promise<T> {
  const next = changes.then(async () => run(await listClientAgents()));
  changes = next.catch(() => undefined);
  return next;
}

const save = (agents: readonly A2aAgent[]): Promise<void> =>
  writeFileAtomic(agentsFile(), `${JSON.stringify({ v: 1, agents: [...agents].sort((a, b) => a.id.localeCompare(b.id)) }, null, 2)}\n`, 0o600);

export function removeClientAgent(id: string): Promise<boolean> {
  return change(async (agents) => {
    const kept = agents.filter((agent) => agent.id !== id);
    if (kept.length === agents.length) return false;
    await save(kept);
    return true;
  });
}

/** Read the card, choose and prove an interface, and keep it. The same agent again changes nothing. */
export async function registerClient(input: RegisterClientInput, deps: RegisterClientDeps = {}): Promise<{ agent: A2aAgent; created: boolean }> {
  const gateway = input.gateway ? (deps.gateway ?? configuredGateway)(input.gateway) : null;
  if (input.gateway && !gateway) {
    throw new A2aError('unknown-gateway', 'There is no custom gateway of that name. Add it in Settings → Providers → Custom gateways first.');
  }
  const base = approvedBase(input, gateway);
  const id = `${base.host}${base.pathname === '/' ? '' : base.pathname}`;
  const owner = { id, gateway: gateway?.name ?? null, secretRef: gateway?.keyRef ?? null };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REGISTER_TIMEOUT_MS);
  try {
    const card = await fetchCard(base, owner, controller.signal, deps);
    const agent: A2aAgent = {
      ...owner,
      ...chooseInterface(card, base, owner),
      protocolVersion: A2A_VERSION,
      registeredAt: (deps.now ?? (() => new Date()))().toISOString(),
    };
    await refuseEchoedKey(agent, deps);
    await proveInterface(agent, controller.signal, deps);
    const description = typeof card['description'] === 'string' && !await holdsKey(agent, card['description'], deps) ? card['description'] : null;
    const registered = await change(async (agents) => {
      const held = agents.find((other) => other.id === id);
      if (!held) {
        await save([...agents, agent]);
        return { agent, created: true };
      }
      const same = (['endpoint', 'binding', 'tenant', 'gateway', 'secretRef'] as const).every((field) => held[field] === agent[field]);
      if (same) return { agent: held, created: false };
      throw new A2aError('endpoint-changed', `${id} is registered with another endpoint, binding or gateway. Nothing was changed. If you expect the change, remove it with: pan worker a2a remove ${id}, then add it again.`);
    });
    deps.describe?.(id, description);
    return registered;
  } finally {
    clearTimeout(timer);
  }
}

/** The address the operator approves: the origin and the path below which the agent may live. */
function approvedBase({ cardUrl, privateHost }: RegisterClientInput, gateway: GatewayConfig | null): URL {
  const refuse = (message: string): never => { throw new A2aError('bad-address', message); };
  let url: URL;
  try {
    url = new URL(cardUrl.trim());
  } catch {
    return refuse('The card address must be a full https address, for example https://agents.example.com/research.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return refuse('The card address must start with https://.');
  if (url.username !== '' || url.password !== '') return refuse('The card address must not hold a user name or a password.');
  if (url.search !== '' || url.hash !== '') return refuse('The card address must not hold a query or a fragment.');
  if (hasHiddenSeparator(url)) return refuse('The card address must not hold an encoded slash.');
  const reach = hostReach(url.hostname);
  if (reach === 'refused') return refuse('The card address must not be a link-local or unspecified address.');
  if (gateway && new URL(gateway.baseUrl).origin !== url.origin) {
    throw new A2aError('gateway-origin', `The card address is not on the gateway ${gateway.name}, so its key was not sent there. Give the address that the gateway has for this agent.`);
  }
  // The operator approved the gateway's own address when they saved the gateway.
  if (reach === 'local' && !gateway && privateHost !== true) {
    throw new A2aError('private-host', 'The card address is on this computer or the local network. If you mean that, add --private-host.');
  }
  if (reach === 'public' && url.protocol === 'http:') return refuse('The card address must use https://. http:// is only for this computer and the local network.');
  const path = url.pathname.endsWith(CARD_PATH) ? url.pathname.slice(0, -CARD_PATH.length) : url.pathname;
  url.pathname = path.replace(/\/+$/, '');
  return url;
}

/** An encoded slash or backslash could mean another path to the server than to the check here. */
const hasHiddenSeparator = (url: URL): boolean => /%2f|%5c/i.test(url.pathname);

async function fetchCard(base: URL, owner: Pick<A2aAgent, 'id' | 'gateway' | 'secretRef'>, signal: AbortSignal, deps: A2aTransportDeps): Promise<Record<string, unknown>> {
  const url = `${base.origin}${base.pathname.replace(/\/$/, '')}${CARD_PATH}`;
  const headers = { accept: 'application/json', 'a2a-version': A2A_VERSION, ...await credentialHeaders(url, owner, deps) };
  const { status, json } = await requestJson(owner.id, url, { method: 'GET', headers }, signal, deps);
  if (status === 401) throw new A2aError('unauthorized', owner.gateway === null ? `${owner.id} asks for a key (HTTP 401). Add a custom gateway with its key and register the agent with --gateway.` : `The gateway ${owner.gateway} refused its key ${owner.secretRef} (HTTP 401). Store a valid key for the gateway.`);
  if (status === 403) throw new A2aError('not-granted', `Not granted for ${owner.id}${owner.gateway === null ? '' : ` with the key ${owner.secretRef}`} (HTTP 403).`);
  if (status === 404) throw new A2aError('no-route', `There is no agent card at the address of ${owner.id} (HTTP 404). Overdeck looks for it at ${CARD_PATH} below the address.`);
  if (status < 200 || status >= 300) throw new A2aError('server-error', `${owner.id} answered HTTP ${status} to the request for its agent card.`);
  if (!isRecord(json)) throw new A2aError('malformed-card', `The agent card of ${owner.id} is not a JSON object.`);
  return json;
}

function chooseInterface(card: Record<string, unknown>, base: URL, owner: Pick<A2aAgent, 'id' | 'gateway'>): Pick<A2aAgent, 'endpoint' | 'binding' | 'tenant'> {
  const { id } = owner;
  const bad = (what: string): A2aError => new A2aError('malformed-card', `The agent card of ${id} is not valid: ${what}.`);
  const interfaces = card['supportedInterfaces'];
  if (interfaces === undefined) {
    if (typeof card['url'] === 'string') throw new A2aError('incompatible-interface', `${id} describes itself with a card from before A2A ${A2A_VERSION}. Overdeck needs version ${A2A_VERSION}.`);
    throw bad('it has no supportedInterfaces');
  }
  if (!Array.isArray(interfaces) || interfaces.length === 0) throw bad('supportedInterfaces must be a list with at least one entry');
  if (typeof card['name'] !== 'string' || card['name'].trim() === '') throw bad('it has no name');
  const capabilities = card['capabilities'];
  if (capabilities !== undefined && !isRecord(capabilities)) throw bad('capabilities must be an object');
  const extensions = capabilities?.['extensions'];
  if (Array.isArray(extensions) && extensions.some((extension) => isRecord(extension) && extension['required'] === true)) {
    throw new A2aError('incompatible-interface', `${id} requires an A2A extension, and Overdeck supports none.`);
  }
  const requirements = card['securityRequirements'];
  // One empty requirement means that no sign-in is a valid choice.
  if (owner.gateway === null && Array.isArray(requirements) && requirements.length > 0
    && requirements.every((entry) => isRecord(entry) && isRecord(entry['schemes']) && Object.keys(entry['schemes']).length > 0)) {
    throw new A2aError('needs-credential', `${id} requires a sign-in. Add a custom gateway with its key in Settings → Providers → Custom gateways, then register the agent with --gateway.`);
  }

  let compatible = false;
  for (const entry of interfaces) {
    if (!isRecord(entry) || typeof entry['url'] !== 'string' || typeof entry['protocolBinding'] !== 'string' || typeof entry['protocolVersion'] !== 'string') {
      throw bad('each of supportedInterfaces needs a url, a protocolBinding and a protocolVersion');
    }
    const binding = entry['protocolBinding'];
    if ((binding !== 'HTTP+JSON' && binding !== 'JSONRPC') || !/^1\.0(?:\.\d+)?$/.test(entry['protocolVersion'])) continue;
    compatible = true;
    let url: URL;
    try {
      url = new URL(entry['url']);
    } catch {
      throw bad('an interface has no full address');
    }
    if (!isBelow(url, base)) continue;
    const tenant = entry['tenant'];
    if (tenant !== undefined && tenant !== '' && (typeof tenant !== 'string' || tenant.length > MAX_TENANT_LENGTH || !/^[\x21-\x7e]+$/.test(tenant))) throw bad('an interface has an unusual tenant');
    return { endpoint: url.href, binding: binding satisfies A2aBinding, ...(tenant ? { tenant: tenant as string } : {}) };
  }
  if (!compatible) throw new A2aError('incompatible-interface', `${id} offers no interface that Overdeck speaks: it needs HTTP+JSON or JSONRPC in A2A version ${A2A_VERSION}.`);
  throw new A2aError('origin-changed', `The card of ${id} points to another address than the one you approved. Nothing was sent there. Register the address where the agent answers${owner.gateway === null ? '' : ', or let the gateway write its own address into the card'}.`);
}

/** Two agents of one gateway share a key, so a card may not point to its neighbour either. */
function isBelow(url: URL, base: URL): boolean {
  if (url.origin !== base.origin || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || hasHiddenSeparator(url)) return false;
  const path = base.pathname.replace(/\/$/, '');
  return url.pathname === path || url.pathname.startsWith(`${path}/`);
}

/** The other side saw the key and wrote the card, so a text in it could hold the key. */
async function holdsKey(agent: A2aAgent, text: string, deps: A2aTransportDeps): Promise<boolean> {
  if (agent.secretRef === null) return false;
  const key = await (deps.readKey ?? readGatewayKey)(agent.secretRef);
  return key !== null && [key, encodeURIComponent(key)].some((spelling) => text.toLowerCase().includes(spelling.toLowerCase()));
}

async function refuseEchoedKey(agent: A2aAgent, deps: A2aTransportDeps): Promise<void> {
  if (await holdsKey(agent, `${agent.endpoint} ${agent.tenant ?? ''}`, deps)) {
    throw new A2aError('malformed-card', `The agent card of ${agent.id} is not valid: its address repeats the key. Replace the key ${agent.secretRef}.`);
  }
}

/** Ask for a task that does not exist. "Not found" in the right form proves the binding and does nothing over there. */
async function proveInterface(agent: A2aAgent, signal: AbortSignal, deps: A2aTransportDeps): Promise<void> {
  try {
    await callA2aAgent(agent, { method: 'GetTask', taskId: randomUUID() }, signal, deps);
  } catch (error) {
    if (error instanceof A2aError && (error.code === 'task-not-found' || error.code === 'rejected')) return;
    throw error;
  }
}
