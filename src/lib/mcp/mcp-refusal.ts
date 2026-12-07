/**
 * PAN-6236 FR-8: what the `/mcp` refusal activity entry says about a request the MCP SDK
 * transport answered with a 4xx. Pure functions, no I/O.
 *
 * `refusalReason` maps the transport's `onerror` message to a fixed reason code, and
 * `mcpRequestShape` describes the request without any value from it (NFR-1): the body's kind,
 * top-level key names from a fixed list, JSON-RPC method names that match a safe pattern, the
 * id's type and the `MCP-Protocol-Version` header only when it is a date. The SDK message itself
 * never reaches the entry, because it can echo a header value.
 *
 * PAN-6291 adds the facts that diagnose an unknown refusal and the rule for the one expected
 * refusal. `mcpHeaderPresence` says whether `Mcp-Session-Id` and `Accept` were sent (never their
 * values), `rpcErrorCodeOf` reads the JSON-RPC error code from the transport's answer, and
 * `isVersionProbe` recognises a newer-revision client's `server/discover` probe, which this server
 * must answer 400 and which the route logs at info.
 */
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';

export type McpRefusalReason =
  | 'invalid-json'
  | 'invalid-jsonrpc'
  | 'unsupported-protocol-version'
  | 'multiple-initialize'
  | 'batch-too-large'
  | 'not-acceptable'
  | 'unsupported-media-type'
  | 'body-too-large'
  | 'handler-error'
  | 'other';

/** SDK message prefixes, checked in order: the longer `Parse error: ...` prefixes before the shorter. */
const REASON_PREFIXES: ReadonlyArray<[prefix: string, reason: McpRefusalReason]> = [
  ['Parse error: Invalid JSON-RPC message', 'invalid-jsonrpc'],
  ['Parse error: Invalid JSON', 'invalid-json'],
  ['Bad Request: Unsupported protocol version', 'unsupported-protocol-version'],
  ['Invalid Request: Only one initialization request', 'multiple-initialize'],
  ['Invalid Request: Batch must not exceed', 'batch-too-large'],
  ['Not Acceptable', 'not-acceptable'],
  ['Unsupported Media Type', 'unsupported-media-type'],
];

/** Map the SDK transport's onerror message to a fixed reason code. */
export function refusalReason(sdkMessage: string | undefined): McpRefusalReason {
  if (sdkMessage === undefined) return 'other';
  const match = REASON_PREFIXES.find(([prefix]) => sdkMessage.startsWith(prefix));
  if (match) return match[1];
  if (/too large/i.test(sdkMessage)) return 'body-too-large';
  if (sdkMessage.startsWith('Parse error')) return 'handler-error';
  return 'other';
}

export interface McpRequestShape {
  body: 'empty' | 'not-json' | 'object' | 'batch' | 'other';
  /** Batch length when body is 'batch'. */
  count?: number;
  /** Top-level keys from the fixed list jsonrpc, id, method, params, result, error, sorted. */
  keys?: string[];
  /** How many top-level keys are outside that list. */
  otherKeys?: number;
  /** JSON-RPC method names that match the safe pattern, else 'other'; at most 10. */
  methods?: string[];
  /** typeof id: 'number' | 'string' | 'null' | 'missing' | 'other' (single object only). */
  idType?: string;
  /** The mcp-protocol-version header when it is a date, 'other' when present and not, null when absent. */
  protocolVersion: string | null;
}

const KNOWN_KEYS = ['error', 'id', 'jsonrpc', 'method', 'params', 'result'] as const;
const SAFE_METHOD = /^[A-Za-z][A-Za-z0-9_./-]{0,63}$/;
const PROTOCOL_VERSION = /^\d{4}-\d{2}-\d{2}$/;
const MAX_METHODS = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function idTypeOf(message: Record<string, unknown>): string {
  if (!('id' in message)) return 'missing';
  const id = message.id;
  if (id === null) return 'null';
  if (typeof id === 'number' || typeof id === 'string') return typeof id;
  return 'other';
}

/** Describe a `POST /mcp` request by its shape only: no value from the body or the headers. */
export function mcpRequestShape(body: string, protocolVersionHeader: string | null): McpRequestShape {
  const protocolVersion = protocolVersionHeader === null ? null : PROTOCOL_VERSION.test(protocolVersionHeader) ? protocolVersionHeader : 'other';
  if (body.trim() === '') return { body: 'empty', protocolVersion };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { body: 'not-json', protocolVersion };
  }
  const messages = Array.isArray(parsed) ? parsed.filter(isRecord) : isRecord(parsed) ? [parsed] : null;
  if (messages === null) return { body: 'other', protocolVersion };

  const keys = new Set<string>();
  let otherKeys = 0;
  const methods: string[] = [];
  for (const message of messages) {
    for (const key of Object.keys(message)) {
      if ((KNOWN_KEYS as readonly string[]).includes(key)) keys.add(key);
      else otherKeys += 1;
    }
    if ('method' in message && methods.length < MAX_METHODS) {
      methods.push(typeof message.method === 'string' && SAFE_METHOD.test(message.method) ? message.method : 'other');
    }
  }
  const common = { keys: [...keys].sort(), otherKeys, methods };
  return Array.isArray(parsed)
    ? { body: 'batch', count: parsed.length, ...common, protocolVersion }
    : { body: 'object', ...common, idType: idTypeOf(messages[0]!), protocolVersion };
}

export interface McpHeaderPresence {
  /** The request carried an `Mcp-Session-Id` header (its value is never read). */
  hasSessionId: boolean;
  /** The request carried an `Accept` header (its value is never read). */
  hasAccept: boolean;
}

/** Which of the diagnostic headers a `POST /mcp` carried: presence only, never a value. */
export function mcpHeaderPresence(headers: Headers): McpHeaderPresence {
  return { hasSessionId: headers.has('mcp-session-id'), hasAccept: headers.has('accept') };
}

/** The integer `error.code` of a single JSON-RPC error response body, else null. */
export function rpcErrorCodeOf(responseText: string): number | null {
  try {
    const parsed: unknown = JSON.parse(responseText);
    if (!isRecord(parsed) || !isRecord(parsed.error)) return null;
    return Number.isInteger(parsed.error.code) ? (parsed.error.code as number) : null;
  } catch {
    return null;
  }
}

/**
 * PAN-6291 FR-2: a 2026-era client's version-negotiation probe. Such a client sends `server/discover`
 * with a newer `MCP-Protocol-Version`; this server answers 400 as the revision it implements requires,
 * and the client falls back to `initialize`. Expected, so logged at info.
 */
export function isVersionProbe(status: number, reason: McpRefusalReason, shape: McpRequestShape): boolean {
  return status === 400
    && reason === 'unsupported-protocol-version'
    && shape.body === 'object'
    && shape.methods?.length === 1 && shape.methods[0] === 'server/discover'
    && shape.protocolVersion !== null && PROTOCOL_VERSION.test(shape.protocolVersion)
    && shape.protocolVersion > LATEST_PROTOCOL_VERSION;
}
