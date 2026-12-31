/**
 * TRIAL ONLY (PAN-8250), on the branch trial/pan-8250, never merged: what Google answers to each request of one file.
 *
 * `watchGoogle` notes every answer beside the normal code, which stays as it is. The notes go back to the machine in
 * the field `trial` of the result, never into a log or a table. A note holds the step, Google's status, its fixed
 * words for the error, `our-project` when the fault is in our own Google project, and Google's sentence without the
 * space, the file's name, quoted words, addresses and everything with a digit. A name without quotes would stay.
 */
import type { IntegrationChatCall, IntegrationChatResult } from '../../../../packages/contracts/src/connect.ts';
import { bytesToHex } from '../fingerprint.ts';
import { fetchWithTimeout } from '../push/http.ts';
import type { ChatRest } from './google-chat-rest.ts';
import { accessOf, CHAT_API, MEDIA_TIMEOUT_MS } from './google-chat-rest.ts';
import { isObject } from './install-base.ts';

type Json = Record<string, unknown>;
type UploadCall = Extract<IntegrationChatCall, { op: 'upload' }>;

const at = (value: unknown, key: string): unknown => (isObject(value) ? value[key] : undefined);
const FIXED_WORD_RE = /^[A-Z][A-Z0-9_]{1,62}$/;

/** Google's sentence, for a person who reads the trial. */
export function maskedSentence(text: string, secrets: readonly string[]): string {
  let safe = text;
  for (const secret of secrets) safe = safe.split(secret).join('…');
  return safe
    .replace(/[“"`][^“”"`]*[”"`]/g, '…')
    .replace(/[^\x20-\x7e…]+/g, ' ')
    .replace(/\S*[@/\d…]\S*/g, '…')
    .replace(/(?:…\s*)+/g, '… ')
    .trim()
    .slice(0, 300);
}

function stepOf(method: string, url: URL): string {
  if (url.host === 'oauth2.googleapis.com') return 'token';
  if (method === 'PUT') return 'resumable-bytes';
  if (url.pathname.startsWith('/resumable/')) return 'resumable-open';
  if (url.pathname.startsWith('/upload/')) return 'multipart';
  return url.pathname.endsWith('/messages') ? 'post' : 'space';
}

/** What a good answer brought, without the thing itself. */
function broughtOf(step: string, res: Response, body: unknown): string {
  if (step === 'resumable-open') return res.headers.has('Location') ? ' with an address' : ' WITHOUT an address';
  if (step === 'resumable-bytes' || step === 'multipart') {
    return typeof at(at(body, 'attachmentDataRef'), 'attachmentUploadToken') === 'string' ? ' with a file token' : ' WITHOUT a file token';
  }
  if (step !== 'space') return '';
  const outside = at(body, 'externalUserAllowed');
  const type = at(body, 'spaceType');
  return ` type=${typeof type === 'string' && FIXED_WORD_RE.test(type) ? type : 'not said'}`
    + ` organization=${typeof at(body, 'customer') === 'string' ? 'yes' : 'none'}`
    + ` outside-people=${outside === true ? 'allowed' : outside === false ? 'not allowed' : 'not said'}`;
}

function noteOf(step: string, res: Response, body: unknown, secrets: readonly string[]): string {
  if (res.status === 200) return `${step}: 200${broughtOf(step, res, body)}`;
  // Google's sign-in answers `{ error: "invalid_grant" }`, everything else an object.
  const error = at(body, 'error');
  const details = at(error, 'details');
  const infos = Array.isArray(details) ? (details as unknown[]).filter(isObject) : [];
  const words = [at(error, 'status'), ...infos.map((info) => info['reason'])].filter((word) => typeof word === 'string' && FIXED_WORD_RE.test(word));
  if (typeof error === 'string' && /^[a-z_]{1,40}$/.test(error)) words.push(error);
  const ours = step === 'token' || infos.some((info) => info['domain'] === 'googleapis.com');
  const message = at(error, 'message');
  return [
    `${step}: ${res.status}`, ...(isObject(body) ? words : ['no-json']), ...(ours ? ['our-project'] : []),
    ...(typeof message === 'string' ? [`(${maskedSentence(message, secrets)})`] : []),
  ].join(' ');
}

export interface Watched {
  readonly rest: ChatRest;
  /** The result with the notes; trouble at Google, which has no result, gets one, or the notes would be lost. */
  finish(result: IntegrationChatResult | null): IntegrationChatResult;
}

export function watchGoogle(rest: ChatRest, secrets: readonly string[]): Watched {
  const trial: string[] = [];
  const fetch = (async (input: string, init: RequestInit = {}) => {
    const step = stepOf(init.method ?? 'GET', new URL(input));
    let res: Response;
    try {
      res = await rest.deps.fetch(input, init);
    } catch (error) {
      trial.push(`${step}: 0 no answer`);
      throw error;
    }
    const body: unknown = await res.clone().json().catch(() => null);
    trial.push(noteOf(step, res, body, secrets));
    return res;
  }) as unknown as typeof globalThis.fetch;
  return {
    rest: { ...rest, deps: { ...rest.deps, fetch } },
    finish: (result) => ({ ...(result ?? { ok: false, error: 'upstream_unavailable', retryAfterSeconds: null }), trial }) as unknown as IntegrationChatResult,
  };
}

/** A question that changes nothing: a 200 proves the token, its scope and the service, and says what kind of space it is. */
export async function askAboutSpace(rest: ChatRest, space: string): Promise<void> {
  const access = await accessOf(rest);
  if (access === null) return;
  await fetchWithTimeout(rest.deps.fetch, `${CHAT_API}spaces/${space}`, { headers: { Authorization: `Bearer ${access.token}` } }, MEDIA_TIMEOUT_MS).catch(() => undefined);
}

/** Google's other way: name and bytes in one request. Its token for the file, or null. */
export async function uploadMultipart(rest: ChatRest, call: UploadCall): Promise<string | null> {
  const access = await accessOf(rest);
  if (access === null) return null;
  const boundary = `overdeck-${bytesToHex(rest.deps.randomBytes(16))}`;
  const text = new TextEncoder();
  const head = text.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ filename: call.name })}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const file = Uint8Array.from(atob(call.data), (char) => char.charCodeAt(0));
  const tail = text.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(head.length + file.length + tail.length);
  body.set(head);
  body.set(file, head.length);
  body.set(tail, head.length + file.length);
  try {
    const res = await fetchWithTimeout(rest.deps.fetch, new URL(`/upload/v1/spaces/${call.space}/attachments:upload?uploadType=multipart`, CHAT_API).href, {
      method: 'POST',
      headers: { Authorization: `Bearer ${access.token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
      redirect: 'manual',
    }, MEDIA_TIMEOUT_MS);
    const answer = (await res.json()) as Json;
    const token = at(at(answer, 'attachmentDataRef'), 'attachmentUploadToken');
    return res.status === 200 && typeof token === 'string' && token !== '' ? token : null;
  } catch {
    return null;
  }
}
