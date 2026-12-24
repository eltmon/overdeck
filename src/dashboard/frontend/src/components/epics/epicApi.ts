/**
 * The epic routes as plain functions (PAN-7139): `GET /api/epics/:key`,
 * `GET /api/epics` and the writes of `routes/epics.ts`. A failure throws an
 * `EpicRequestError` with the server's own text.
 */
import type {
  EpicItem, EpicItemWriteResponse, EpicListResponse, EpicReadError, EpicReadResponse, EpicSummary, EpicWaitUntil,
} from '@overdeck/contracts';

export class EpicRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = 'EpicRequestError';
  }
}

const epicUrl = (key: string) => `/api/epics/${encodeURIComponent(key)}`;

function failure(response: Response, body: unknown): EpicRequestError {
  const { error, code } = (body ?? {}) as { error?: string; code?: string };
  return new EpicRequestError(error ?? `HTTP ${response.status}`, response.status, code);
}

async function request<T>(method: 'POST' | 'DELETE', url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const answer: unknown = await response.json().catch(() => null);
  if (!response.ok) throw failure(response, answer);
  return answer as T;
}

/** A tracker that cannot be read answers 502 with the last good answer, which is marked stale. */
export async function fetchEpic(key: string, refresh = false): Promise<EpicReadResponse> {
  const response = await fetch(`${epicUrl(key)}${refresh ? '?refresh=1' : ''}`);
  const body: unknown = await response.json().catch(() => null);
  if (response.ok) return body as EpicReadResponse;
  const lastGood = (body as EpicReadError | null)?.lastGood;
  if (lastGood) return lastGood;
  throw failure(response, body);
}

/** The epics the operator keeps in Workspaces. */
export async function fetchEpicList(): Promise<EpicSummary[]> {
  const response = await fetch('/api/epics');
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) throw failure(response, body);
  const epics = (body as EpicListResponse | null)?.epics;
  return Array.isArray(epics) ? epics : [];
}

/** `subject` and `target` are ticket keys, or for a pull request its address or `owner/repo#12`. */
export type EpicItemInput =
  | { kind: 'kept' }
  | { kind: 'pull-request'; subject: string }
  | { kind: 'optional'; subject: string }
  | { kind: 'replaced'; subject: string; target: string }
  | { kind: 'wait'; subject: string; target: string; until: EpicWaitUntil };

/** With `dryRun` the server checks the item and reads its pull request, and stores nothing. */
export function addEpicItem(key: string, input: EpicItemInput, dryRun = false): Promise<EpicItemWriteResponse> {
  return request('POST', `${epicUrl(key)}/items`, dryRun ? { ...input, dryRun } : input);
}

export async function removeEpicItem(key: string, id: number): Promise<EpicItem> {
  return (await request<{ removed: EpicItem }>('DELETE', `${epicUrl(key)}/items/${id}`)).removed;
}

/** "It's deployed", or back with `undo`. */
export async function setEpicDeployed(key: string, id: number, undo = false): Promise<void> {
  await request('POST', `${epicUrl(key)}/items/${id}/deployed`, undo ? { undo } : {});
}

/** One ticket and the address of one pull request. */
export interface EpicPair { ticket: string; pr: string }

/** All answers or none. */
export async function answerEpic(key: string, answers: { confirm: EpicPair[]; notThisTicket: EpicPair[] }): Promise<EpicItem[]> {
  return (await request<{ items: EpicItem[] }>('POST', `${epicUrl(key)}/answers`, answers)).items;
}
