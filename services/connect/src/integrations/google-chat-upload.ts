/**
 * The upload of a file to Google Chat (PAN-8250 WI-1): Google's resumable upload, one piece for each call,
 * because a frame of a machine has to stay small. Web APIs only.
 *
 * Google's API description names `/resumable/upload/v1/…` for this, but nothing answers there (404 without JSON,
 * 2026-12-31). Google's own Python library uses `/upload/v1/…` with `uploadType=resumable`, and so does this file. No upload
 * has got through yet: Google refuses the files of our app (docs/GOOGLE-CHAT-LIVE-CHECK.md).
 *
 * `startUpload` gives the address of the upload and `uploadPiece` sends one piece to it; the last piece
 * brings Google's token for the finished file. google-chat-install.ts checks every call first and keeps
 * both as tickets.
 *
 * The app's token goes to that address, so only Google's own hosts are taken, and no redirect is followed.
 * No failure here carries a name, an address, a token or an answer of Google; the log gets Google's status and its
 * fixed word for the error (`logFileFailure`). Nothing here throws.
 */
import { INTEGRATION_CHAT_LIMITS } from '../../../../packages/contracts/src/connect.ts';
import { readCapped } from '../inbox-intake.ts';
import { fetchWithTimeout } from '../push/http.ts';
import type { Access, ChatRest, Outcome } from './google-chat-rest.ts';
import { accessOf, CHAT_API, failureOf, known, logFileFailure, MEDIA_TIMEOUT_MS } from './google-chat-rest.ts';
import { isObject } from './install-base.ts';

const UPLOAD_HOSTS: readonly string[] = ['chat.googleapis.com', 'www.googleapis.com'];
/** Google's answers here are short JSON objects. */
const ANSWER_MAX_BYTES = 65_536;

/** Opens an upload of `size` bytes into the space. */
export async function startUpload(rest: ChatRest, file: { readonly space: string; readonly name: string; readonly size: number }): Promise<Outcome<{ session: string }>> {
  const access = await accessOf(rest);
  if (access === null) return { ok: false, reason: 'unavailable' };
  const address = new URL(`/upload/v1/spaces/${file.space}/attachments:upload?uploadType=resumable`, CHAT_API);
  const { res, answer } = await send(rest, access, address.href, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': String(file.size),
      'X-Upload-Content-Type': 'application/octet-stream',
    },
    body: JSON.stringify({ filename: file.name }),
  });
  const session = res?.status === 200 ? res.headers.get('Location') : null;
  if (session !== null && isUploadAddress(session)) return { ok: true, session };
  logFileFailure('open', res, answer);
  return res?.status === 200 ? { ok: false, reason: 'unavailable' } : known(failureOf(access, res, answer, true));
}

/** Sends the bytes from `offset`. `token` is null until the last piece, whose answer names the finished file. */
export async function uploadPiece(rest: ChatRest, session: string, piece: { readonly offset: number; readonly size: number; readonly bytes: Uint8Array }): Promise<Outcome<{ token: string | null }>> {
  const access = await accessOf(rest);
  if (access === null) return { ok: false, reason: 'unavailable' };
  const end = piece.offset + piece.bytes.length;
  const { res, answer } = await send(rest, access, session, {
    method: 'PUT',
    headers: { 'Content-Range': `bytes ${piece.offset}-${end - 1}/${piece.size}` },
    body: piece.bytes,
  });
  if (res?.status === 308) {
    // `Range` says what Google has. Less than was sent: the next piece would not fit.
    if (end < piece.size && res.headers.get('Range') === `bytes=0-${end - 1}`) return { ok: true, token: null };
    logFileFailure('piece', res, answer);
    return { ok: false, reason: 'unavailable' };
  }
  const ref = isObject(answer) && isObject(answer['attachmentDataRef']) ? answer['attachmentDataRef'] : {};
  const token = ref['attachmentUploadToken'];
  const usable = end === piece.size && typeof token === 'string' && token !== '' && token.length <= INTEGRATION_CHAT_LIMITS.messageBytes;
  if (res?.status === 200 && usable) return { ok: true, token };
  logFileFailure('piece', res, answer);
  return res?.status === 200 ? { ok: false, reason: 'unavailable' } : known(failureOf(access, res, answer, true));
}

function isUploadAddress(value: string): boolean {
  if (!URL.canParse(value) || /\s/.test(value)) return false;
  const { protocol, host, username, password } = new URL(value);
  return protocol === 'https:' && UPLOAD_HOSTS.includes(host) && username === '' && password === '';
}

/** One request with the app's token; `res` is null when no answer came. The body counts to the 20 seconds, so it is read inside. */
async function send(rest: ChatRest, access: Access, url: string, init: { method: string; headers: Record<string, string>; body: string | Uint8Array }): Promise<{ res: Response | null; answer: unknown }> {
  let answer: unknown = null;
  const read: typeof fetch = async (input, options) => {
    const res = await rest.deps.fetch(input as string, options as RequestInit);
    const body = await readCapped(res, ANSWER_MAX_BYTES);
    try {
      answer = body.ok ? JSON.parse(new TextDecoder().decode(body.body)) : null;
    } catch {
      // Judged by the status alone.
    }
    return res;
  };
  try {
    const res = await fetchWithTimeout(read, url, {
      method: init.method,
      headers: { ...init.headers, Authorization: `Bearer ${access.token}` },
      body: init.body,
      redirect: 'manual',
    }, MEDIA_TIMEOUT_MS);
    return { res, answer };
  } catch {
    return { res: null, answer: null };
  }
}
