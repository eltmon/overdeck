/**
 * The browser bridge's frames (PAN-6047 §5.9, ORCA-24). Home opens `/ws/browser-bridge` on a
 * linked machine; that machine forwards its agents' browser calls down it and home runs them on
 * its own browser host.
 *
 * Request (linked machine → home): `{ v, id, method, path, query, body, caller, uploads }`. The
 * caller only names who asked; home decides reach from its own records (D-19). An upload's files
 * travel as bytes in `uploads` and its `paths` are blanked. Answer (home → linked machine):
 * `{ v, id, status, body }` (body null for 204).
 */
export const BROWSER_BRIDGE_PATH = '/ws/browser-bridge';
/** A call that home does not answer within this long answers 504 `browser_bridge_timeout`. */
export const BRIDGE_CALL_TIMEOUT_MS = 70_000;
/** A frame over this size is refused (413 `browser_bridge_too_large`). */
export const BRIDGE_MAX_FRAME_BYTES = 32 * 1024 * 1024;
/** A second bridge from the same home replaces the first, which closes with this code. */
export const BRIDGE_REPLACED_CLOSE_CODE = 4409;

export const BRIDGE_UNSUPPORTED_MESSAGE = 'This browser command does not work for agents on a linked machine yet.';
export const NO_BRIDGE_SENTENCE = 'No home machine has connected its browser to this machine.';

export interface BridgeCallerInfo {
  readonly agentId: string;
  /** The conversation name on the linked machine, when the caller is a conversation. */
  readonly conversation: string | null;
  readonly issueId: string | null;
  readonly label: string;
}

export interface BridgeUpload {
  readonly index: number;
  readonly name: string;
  readonly base64: string;
}

export interface BridgeRequest {
  readonly v: 1;
  readonly id: string;
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly query: string;
  readonly body: unknown;
  readonly caller: BridgeCallerInfo;
  readonly uploads: readonly BridgeUpload[];
}

export interface BridgeResponse {
  readonly v: 1;
  readonly id: string;
  readonly status: number;
  readonly body: unknown;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseBridgeRequest(text: string): BridgeRequest | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(value) || value.v !== 1 || typeof value.id !== 'string' || typeof value.path !== 'string') return null;
  if (value.method !== 'GET' && value.method !== 'POST') return null;
  const caller = value.caller;
  if (!isObject(caller) || typeof caller.agentId !== 'string' || typeof caller.label !== 'string') return null;
  const uploads = Array.isArray(value.uploads) ? value.uploads : [];
  if (!uploads.every((upload) => isObject(upload) && Number.isInteger(upload.index) && typeof upload.name === 'string' && typeof upload.base64 === 'string')) {
    return null;
  }
  return {
    v: 1,
    id: value.id,
    method: value.method,
    path: value.path,
    query: typeof value.query === 'string' ? value.query : '',
    body: value.body ?? {},
    caller: {
      agentId: caller.agentId,
      conversation: typeof caller.conversation === 'string' ? caller.conversation : null,
      issueId: typeof caller.issueId === 'string' ? caller.issueId : null,
      label: caller.label,
    },
    uploads: uploads as BridgeUpload[],
  };
}

export function parseBridgeResponse(text: string): BridgeResponse | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(value) || value.v !== 1 || typeof value.id !== 'string' || !Number.isInteger(value.status)) return null;
  return { v: 1, id: value.id, status: value.status as number, body: value.body ?? null };
}
