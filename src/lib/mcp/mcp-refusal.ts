/**
 * PAN-6236 FR-8: what the `/mcp` refusal activity entry says about a request the MCP SDK
 * transport answered with a 4xx. Pure functions, no I/O.
 *
 * `refusalReason` maps the transport's `onerror` message to a fixed reason code, and
 * `mcpRequestShape` describes the request without any value from it (NFR-1): the body's kind,
 * top-level key names from a fixed list, JSON-RPC method names that match a safe pattern, the
 * id's type and the `MCP-Protocol-Version` header only when it is a date. The SDK message itself
 * never reaches the entry, because it can echo a header value.
 */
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
