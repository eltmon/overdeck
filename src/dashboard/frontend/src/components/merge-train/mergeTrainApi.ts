/**
 * Thin fetch helpers for the merge-train component's `/api/merge-train/*`
 * reads and mutations (PAN-4970; used by `train/` since PAN-4753).
 */
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';

export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${url} → ${res.status}`);
  return res.json() as Promise<T>;
}

/**
 * PAN-4970: a failed POST carries the door's HTTP status and, when the
 * server sent one, its machine-readable `reason` (e.g. `wrong-status`,
 * `not-found`, `merge-failed`) — so a caller can tell "this card is stale"
 * from "the merge itself failed" without parsing the message text.
 */
export class MergeTrainRequestError extends Error {
  constructor(message: string, readonly status: number, readonly reason?: string) {
    super(message);
    this.name = 'MergeTrainRequestError';
  }
}

/** PAN-5680: the `reason` of a POST the caller stopped waiting for. */
export const NO_ANSWER_REASON = 'no-answer';

/**
 * POST a JSON body. With `waitMs`, stop waiting after that long and throw a
 * `MergeTrainRequestError` whose reason is `no-answer` (status 0) and whose
 * message is `noAnswerMessage`: the server may still be working, so the
 * caller must not report it as a failure.
 */
export async function postJson<T>(
  url: string,
  body?: unknown,
  options: { waitMs?: number; noAnswerMessage?: string } = {},
): Promise<T> {
  const controller = new AbortController();
  let gaveUp = false;
  const timer = options.waitMs === undefined
    ? undefined
    : setTimeout(() => { gaveUp = true; controller.abort(); }, options.waitMs);
  const noAnswer = () => new MergeTrainRequestError(options.noAnswerMessage ?? `${url} did not answer`, 0, NO_ANSWER_REASON);
  let res: Response;
  let payload: T & { error?: string; message?: string; reason?: unknown };
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: await dashboardMutationJsonHeaders(),
      body: body === undefined ? '{}' : JSON.stringify(body),
      signal: controller.signal,
    });
    // The body read stays under the same deadline: headers can arrive while
    // the body stalls, and an aborted read must not pass as an empty payload.
    payload = (await res.json().catch(() => ({}))) as typeof payload;
    if (gaveUp) throw noAnswer();
  } catch (error) {
    if (gaveUp) throw noAnswer();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw new MergeTrainRequestError(
      payload.error ?? payload.message ?? `${url} → ${res.status}`,
      res.status,
      typeof payload.reason === 'string' ? payload.reason : undefined,
    );
  }
  return payload;
}

export function generationParam(name: string): string {
  return encodeURIComponent(name.replace(/^uat\//, ''));
}
