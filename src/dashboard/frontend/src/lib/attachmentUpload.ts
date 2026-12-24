/**
 * attachmentUpload — one attempt at uploading one attachment (PAN-7160).
 *
 * An attempt ends when 15 seconds pass with no new bytes sent and no answer, so
 * a slow upload that moves is never stopped. The browser uses XMLHttpRequest,
 * because `fetch` reports no upload progress over HTTP/1.1. The phone app uses
 * `fetch`: its channel shims replace only `fetch` and WebSocket, so an
 * XMLHttpRequest there would never reach the machine.
 *
 * Queueing and retries live in `composerUploads.ts`.
 */
import { bucketRequestStatus, type TelemetryRequestStatus } from '@overdeck/contracts';
import { attachmentEndpoint } from './attachmentEndpoint';
import { inferAttachmentMime, type AttachmentKind } from './attachmentTypes';
import { isNativeShell } from './nativeShell';
import { pausePolls } from './pollPause';
import { reportRequestFailure } from './requestFailures';

export const UPLOAD_STALL_MS = 15_000;
/** PAN-7164: no bytes sent by then means the upload has no connection; the polls of all tabs give up theirs. */
export const UPLOAD_START_MS = 1_000;

export type UploadFailureKind = 'stalled' | 'connection' | 'http' | 'response' | 'cancelled' | 'too-large';

export class UploadError extends Error {
  constructor(readonly kind: UploadFailureKind, message: string, readonly status?: number) {
    super(message);
    this.name = 'UploadError';
  }
}

type OnBytes = (sent: number, total: number) => void;
interface HttpReply { status: number; text: string }

/** The browser: only XMLHttpRequest reports upload progress. */
function postWithXhr(url: string, body: FormData, signal: AbortSignal, onBytes: OnBytes): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.upload.onprogress = (event) => onBytes(event.loaded, event.lengthComputable ? event.total : 0);
    xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText });
    xhr.onerror = () => reject(new TypeError('Failed to fetch'));
    signal.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(body);
  });
}

/** The phone app: only `fetch` reaches the machine (its channel shims read onUploadProgress). */
async function postWithFetch(url: string, body: FormData, signal: AbortSignal, onBytes: OnBytes): Promise<HttpReply> {
  const init: RequestInit & { onUploadProgress: OnBytes } = { method: 'POST', body, signal, onUploadProgress: onBytes };
  const res = await fetch(url, init);
  return { status: res.status, text: await res.text() };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The string at `key` of a JSON object body, or null. */
function stringField(body: unknown, key: string): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Uploads the file once and returns its server path; every failure is an `UploadError`. */
export async function uploadAttachmentOnce(
  key: string,
  file: File,
  kind: AttachmentKind,
  { signal, onProgress }: { signal: AbortSignal; onProgress: (percent: number) => void },
): Promise<string> {
  if (signal.aborted) throw new UploadError('cancelled', 'The upload was cancelled');

  const formData = new FormData();
  formData.append('file', file);
  formData.append('filename', file.name);
  formData.append('mimeType', kind === 'image' && file.type ? file.type : inferAttachmentMime(file));

  const attempt = new AbortController();
  const cancel = () => attempt.abort(new DOMException('The upload was cancelled', 'AbortError'));
  signal.addEventListener('abort', cancel, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => attempt.abort(new DOMException('No upload progress', 'TimeoutError')), UPLOAD_STALL_MS);
  };
  // Settles on abort even when the request ignores its signal.
  const aborted = new Promise<never>((_, reject) => {
    attempt.signal.addEventListener('abort', () => reject(attempt.signal.reason), { once: true });
  });
  let resumePolls: (() => void) | undefined;
  const noStart = setTimeout(() => { resumePolls = pausePolls(); }, UPLOAD_START_MS);
  const started = () => {
    clearTimeout(noStart);
    resumePolls?.();
  };
  let best = 0;
  const onBytes: OnBytes = (sent, total) => {
    if (attempt.signal.aborted || sent <= best) return;
    best = sent;
    started();
    arm();
    if (total > 0) onProgress(Math.min(100, Math.floor((sent / total) * 100)));
  };

  const native = isNativeShell();
  const url = `${attachmentEndpoint(key)}/upload-image`;
  // The phone's `fetch` is observed already; a user's own cancel is not a failure.
  const reportFailure = (status: TelemetryRequestStatus) => {
    if (!native) reportRequestFailure(url, 'POST', status);
  };

  let reply: HttpReply;
  try {
    arm();
    const post = native ? postWithFetch : postWithXhr;
    reply = await Promise.race([post(url, formData, attempt.signal, onBytes), aborted]);
  } catch {
    if (!attempt.signal.aborted) {
      reportFailure('network');
      throw new UploadError('connection', 'The connection to Overdeck was lost');
    }
    if ((attempt.signal.reason as DOMException).name === 'TimeoutError') {
      reportFailure('timeout');
      throw new UploadError('stalled', 'No progress for 15 seconds');
    }
    throw new UploadError('cancelled', 'The upload was cancelled');
  } finally {
    started();
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }

  const body = parseJson(reply.text);
  if (reply.status < 200 || reply.status > 299) {
    if (reply.status >= 400) reportFailure(bucketRequestStatus(reply.status));
    throw new UploadError('http', stringField(body, 'error') ?? `The server answered ${reply.status}`, reply.status);
  }
  const path = stringField(body, 'path');
  if (!path) throw new UploadError('response', 'The answer from the server was not readable');
  return path;
}
