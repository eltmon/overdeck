/**
 * `models.providers.custom.<name>` (PAN-8204): named OpenAI-compatible gateways.
 *
 * One validator for config load and for the settings save. An error names the
 * field and never quotes its value, because the value can be a pasted key. A bad
 * entry does not stop the config load: it is left out and its reason is kept in
 * `problems`, which a launch and the settings page show.
 *
 * Global layer only (`stripProjectSecurity`): a project file could otherwise send
 * prompts, and the operator's key, to an address of its own.
 */
import { BlockList, isIP } from 'node:net';

import { CONFIGURABLE_PROVIDERS } from '../configurable-providers.js';
import { GATEWAY_NAME_MAX_LENGTH, GATEWAY_NAME_PATTERN, gatewayModelId, parseGatewayModel } from '../fleet/gateway-model-id.js';
import { MODEL_ID_PATTERN } from '../model-validation.js';

export interface GatewayModelConfig {
  /** The id the gateway knows, slashes included. */
  id: string;
  /** US dollars per million input tokens. Absent = unknown, 0 = free. */
  inputPricePer1M?: number;
  /** US dollars per million output tokens. Absent = unknown, 0 = free. */
  outputPricePer1M?: number;
  /** Tokens. Absent = the launch uses its default. */
  contextWindow?: number;
}

export interface GatewayConfig {
  name: string;
  /** The API root without a trailing slash, for example `https://gateway.example.com/v1`. */
  baseUrl: string;
  /** The name of the stored key; never the key. */
  keyRef: string;
  headers: Readonly<Record<string, string>>;
  /** Empty = ask the gateway. */
  models: readonly GatewayModelConfig[];
}

/** One gateway as config.yaml holds it. A model without prices may be its id alone. */
export interface YamlGatewayConfig {
  baseUrl: string;
  keyRef?: string;
  headers?: Record<string, string>;
  models?: Array<string | GatewayModelConfig>;
}

export interface NormalizedGateways {
  gateways: ReadonlyMap<string, GatewayConfig>;
  /** Name → why its entry was left out. */
  problems: ReadonlyMap<string, string>;
}

export const NO_GATEWAYS: NormalizedGateways = { gateways: new Map(), problems: new Map() };

/** Names a gateway may not take: every built-in provider, and the harness-side ids that stand for one. */
export const RESERVED_GATEWAY_NAMES: ReadonlySet<string> = new Set([
  ...CONFIGURABLE_PROVIDERS,
  'groq', 'cerebras', 'mistral', 'quantumllama', 'ollama', 'custom',
  'openai-codex', 'kimi-coding', 'kimi-code', 'xiaomi', 'glm', 'gemini', 'claude', 'workhorse',
]);

/** Headers that identify the caller or choose a route. Any other header may hold a credential. */
export const GATEWAY_HEADERS: readonly string[] = [
  'HTTP-Referer', 'X-Title', 'OpenAI-Organization', 'OpenAI-Project',
  'X-LiteLLM-Tags', 'X-Portkey-Config', 'X-Portkey-Provider',
];
const HEADER_BY_LOWER_NAME = new Map(GATEWAY_HEADERS.map((name) => [name.toLowerCase(), name]));

/** `GATEWAY_` keeps these names apart from every provider's own variable, such as OPENAI_API_KEY. */
export const GATEWAY_KEY_REF_PATTERN = /^GATEWAY_[A-Z0-9_]{1,55}$/;

export function defaultGatewayKeyRef(name: string): string {
  return `GATEWAY_${name.toUpperCase().replace(/-/g, '_')}_KEY`;
}

const MAX_HEADER_VALUE_LENGTH = 200;
const MAX_MODELS = 500;
const GATEWAY_FIELDS = new Set(['baseUrl', 'keyRef', 'headers', 'models']);
const MODEL_FIELDS = new Set(['id', 'inputPricePer1M', 'outputPricePer1M', 'contextWindow']);
const CREDENTIAL_FIELD = /key|token|secret|password|auth/i;
/** Values that are credentials whatever the header is called. */
const CREDENTIAL_VALUE = /^(?:bearer|basic)\s|\b(?:sk|pk|rk|key|gsk|xai)-[A-Za-z0-9_-]{12,}|\beyJ[A-Za-z0-9_-]{10,}\./i;

const LOCAL_ADDRESSES = new BlockList();
LOCAL_ADDRESSES.addSubnet('127.0.0.0', 8);
LOCAL_ADDRESSES.addSubnet('10.0.0.0', 8);
LOCAL_ADDRESSES.addSubnet('172.16.0.0', 12);
LOCAL_ADDRESSES.addSubnet('192.168.0.0', 16);
LOCAL_ADDRESSES.addAddress('::1', 'ipv6');
LOCAL_ADDRESSES.addSubnet('fc00::', 7, 'ipv6');

/** Link-local addresses hold cloud metadata services; an unspecified address is no address. */
const REFUSED_ADDRESSES = new BlockList();
REFUSED_ADDRESSES.addSubnet('169.254.0.0', 16);
REFUSED_ADDRESSES.addSubnet('0.0.0.0', 8);
REFUSED_ADDRESSES.addSubnet('fe80::', 10, 'ipv6');
REFUSED_ADDRESSES.addAddress('::', 'ipv6');

function isIn(list: BlockList, host: string): boolean {
  const version = isIP(host);
  return version !== 0 && list.check(host, version === 6 ? 'ipv6' : 'ipv4');
}

/** Where a URL's host is: `local` is this computer or a private network, `refused` a link-local or unspecified address. */
export function hostReach(hostname: string): 'public' | 'local' | 'refused' {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (isIn(REFUSED_ADDRESSES, host)) return 'refused';
  return host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || isIn(LOCAL_ADDRESSES, host) ? 'local' : 'public';
}

class GatewayConfigError extends Error {}

function refuse(message: string): never {
  throw new GatewayConfigError(message);
}

function isMap(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A field name for an error message, unless it could be a key pasted in the wrong place. */
function shown(field: string): string {
  return /^[A-Za-z][A-Za-z0-9_-]{0,40}$/.test(field) && !CREDENTIAL_VALUE.test(field) ? `"${field}"` : 'with an unusual name';
}

function parseBaseUrl(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') refuse('baseUrl is required, for example https://gateway.example.com/v1');
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    refuse('baseUrl must be a full https address, for example https://gateway.example.com/v1');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') refuse('baseUrl must start with https://');
  if (url.username !== '' || url.password !== '') refuse('baseUrl must not hold a user name or a password');
  if (url.search !== '' || url.hash !== '') refuse('baseUrl must not hold a query or a fragment');
  const reach = hostReach(url.hostname);
  if (reach === 'refused') refuse('baseUrl must not be a link-local or unspecified address');
  if (url.protocol === 'http:' && reach !== 'local') refuse('baseUrl must use https://; http:// is only for this computer and the local network');
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

function parseHeaders(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (!isMap(value)) refuse('headers must be a map of header names to values');
  const headers: Record<string, string> = {};
  for (const [name, text] of Object.entries(value)) {
    const known = HEADER_BY_LOWER_NAME.get(name.toLowerCase());
    if (!known) refuse(`header ${shown(name)} is not allowed; a gateway may set only ${GATEWAY_HEADERS.join(', ')}. Store a credential as the gateway's key`);
    if (Object.hasOwn(headers, known)) refuse(`header ${known} is given twice`);
    if (typeof text !== 'string' || text === '' || text.length > MAX_HEADER_VALUE_LENGTH || !/^[\x20-\x7e]+$/.test(text)) {
      refuse(`header ${known} must be 1 to ${MAX_HEADER_VALUE_LENGTH} printable ASCII characters`);
    }
    // pi and oh-my-pi run a value that starts with "!" as a command and replace "$NAME" with a variable.
    if (text.startsWith('!') || text.includes('$')) refuse(`header ${known} must not start with "!" or hold "$"`);
    if (CREDENTIAL_VALUE.test(text)) refuse(`header ${known} looks like a credential; store it as the gateway's key`);
    headers[known] = text;
  }
  return headers;
}

/** True when `id` can be asked for as `custom:<gateway>/<id>` everywhere a model id goes. */
export function isUsableGatewayModelId(gateway: string, id: unknown): id is string {
  if (typeof id !== 'string') return false;
  const full = gatewayModelId(gateway, id);
  return MODEL_ID_PATTERN.test(full) && parseGatewayModel(full) !== null;
}

/** Ids that differ only in letter case: the harnesses match ids without regard to case, so they cannot tell them apart. */
export function ambiguousModelIds(ids: readonly string[]): Set<string> {
  const spellings = new Map<string, Set<string>>();
  for (const id of ids) {
    const key = id.toLowerCase();
    spellings.set(key, (spellings.get(key) ?? new Set()).add(id));
  }
  return new Set([...spellings.values()].filter((group) => group.size > 1).flatMap((group) => [...group]));
}

function parseModel(gateway: string, value: unknown, index: number): GatewayModelConfig {
  const where = `models[${index}]`;
  const entry = typeof value === 'string' ? { id: value } : value;
  if (!isMap(entry)) refuse(`${where} must be a model id or a map with an id`);
  const unknown = Object.keys(entry).find((field) => !MODEL_FIELDS.has(field));
  if (unknown !== undefined) refuse(`${where} has a field ${shown(unknown)} that is not known`);
  if (!isUsableGatewayModelId(gateway, entry['id'])) {
    refuse(`${where}.id must be a model id of letters, digits and . _ : / @ - without empty parts; with "custom:${gateway}/" in front it may have 128 characters`);
  }
  const model: GatewayModelConfig = { id: entry['id'] };
  for (const field of ['inputPricePer1M', 'outputPricePer1M'] as const) {
    const price = entry[field];
    if (price === undefined || price === null) continue;
    if (typeof price !== 'number' || !Number.isFinite(price) || price < 0) refuse(`${where}.${field} must be a number of dollars, 0 or more`);
    model[field] = price;
  }
  const window = entry['contextWindow'];
  if (window !== undefined && window !== null) {
    if (typeof window !== 'number' || !Number.isInteger(window) || window < 1024) refuse(`${where}.contextWindow must be a whole number of tokens, 1024 or more`);
    model.contextWindow = window;
  }
  return model;
}

function parseModels(gateway: string, value: unknown): GatewayModelConfig[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) refuse('models must be a list');
  if (value.length > MAX_MODELS) refuse(`models may list at most ${MAX_MODELS} models`);
  const models = value.map((entry, index) => parseModel(gateway, entry, index));
  const ids = models.map((model) => model.id);
  if (new Set(ids).size !== ids.length) refuse('models lists the same id twice');
  if (ambiguousModelIds(ids).size > 0) refuse('models lists two ids that differ only in upper and lower case');
  return models;
}

/** One gateway entry, checked. `error` never quotes a value of the entry. */
export function parseGateway(name: string, raw: unknown): { ok: true; gateway: GatewayConfig } | { ok: false; error: string } {
  try {
    if (name.length > GATEWAY_NAME_MAX_LENGTH || !GATEWAY_NAME_PATTERN.test(name)) {
      refuse(`the name must be lowercase letters, digits and single hyphens, start with a letter and have at most ${GATEWAY_NAME_MAX_LENGTH} characters`);
    }
    if (RESERVED_GATEWAY_NAMES.has(name)) refuse('the name belongs to a built-in provider; choose another one');
    if (!isMap(raw)) refuse('the entry must be a map with a baseUrl');
    for (const field of Object.keys(raw)) {
      if (GATEWAY_FIELDS.has(field)) continue;
      if (CREDENTIAL_FIELD.test(field)) refuse('config.yaml must not hold the key; remove it and store it in Settings → Providers → Custom gateways');
      refuse(`the entry has a field ${shown(field)} that is not known`);
    }
    const keyRef = raw['keyRef'] ?? defaultGatewayKeyRef(name);
    if (typeof keyRef !== 'string' || !GATEWAY_KEY_REF_PATTERN.test(keyRef)) {
      refuse('keyRef must be the name of a stored key, such as GATEWAY_ACME_KEY, and never the key itself');
    }
    return {
      ok: true,
      gateway: { name, baseUrl: parseBaseUrl(raw['baseUrl']), keyRef, headers: parseHeaders(raw['headers']), models: parseModels(name, raw['models']) },
    };
  } catch (error) {
    if (error instanceof GatewayConfigError) return { ok: false, error: error.message };
    throw error;
  }
}

/** Fold one config layer's `models.providers.custom` onto the gateways read so far. */
export function normalizeGateways(raw: unknown, current: NormalizedGateways): NormalizedGateways {
  if (raw === undefined || raw === null) return current;
  const gateways = new Map(current.gateways);
  const problems = new Map(current.problems);
  if (!isMap(raw)) {
    problems.set('custom', 'models.providers.custom must be a map of gateway names');
    return { gateways, problems };
  }
  for (const [name, entry] of Object.entries(raw)) {
    const parsed = parseGateway(name, entry);
    if (parsed.ok) {
      gateways.set(name, parsed.gateway);
      problems.delete(name);
    } else {
      gateways.delete(name);
      problems.set(name, parsed.error);
    }
  }
  return { gateways, problems };
}

/** The entry config.yaml gets: only what differs from a default. */
export function gatewayToYaml(gateway: GatewayConfig): YamlGatewayConfig {
  return {
    baseUrl: gateway.baseUrl,
    keyRef: gateway.keyRef,
    ...(Object.keys(gateway.headers).length > 0 ? { headers: { ...gateway.headers } } : {}),
    ...(gateway.models.length > 0 ? { models: gateway.models.map((model) => ({ ...model })) } : {}),
  };
}
