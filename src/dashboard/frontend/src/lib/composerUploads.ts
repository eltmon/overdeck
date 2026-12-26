/**
 * composerUploads — uploads the message box's attachments, at most three at a
 * time, with one automatic retry (PAN-7160). One attempt is `attachmentUpload.ts`.
 *
 * Module-level, so an upload survives a pane unmount (PAN-1591 renders only the
 * active pane). It reports every state change through the callback given to
 * `enqueueUploads` and never imports composerStore: that would be a cycle.
 */
import { attachmentEndpoint } from './attachmentEndpoint';
import { MAX_ATTACHMENT_BYTES, type AttachmentKind } from './attachmentTypes';
import { UploadError, uploadAttachmentOnce } from './attachmentUpload';
import { isServerWriteBlocked, probeServerHealth } from './connectionState';

export interface PendingAttachment {
  id: string;
  /**
   * The conversation this attachment was pasted/dropped/selected into. Stamped at
   * enqueue time so async upload callbacks attribute the result to the right
   * conversation even if the user has since switched away.
   */
  conversationName: string;
  kind: AttachmentKind;
  file: File;
  /** Object URL for image previews; `null` for non-image file attachments. */
  previewUrl: string | null;
  serverPath: string | null;
  error: string | null;
  /** Live upload state; null once the upload finished or failed. */
  upload?: UploadState | null;
  /** With `error`: false when the file itself was refused, so Retry cannot help. */
  retryable?: boolean;
}

export interface UploadState {
  phase: 'queued' | 'uploading' | 'retrying' | 'reconnecting';
  /** Whole percent of the request sent; null before the first bytes. */
  percent: number | null;
}

/** The fields an upload changes. */
export type AttachmentPatch = Partial<Omit<PendingAttachment, 'id' | 'conversationName' | 'file' | 'kind'>>;

type OnChange = (attachment: PendingAttachment, patch: AttachmentPatch) => void;

async function deleteConversationAttachment(conversationName: string, path: string): Promise<void> {
  const res = await fetch(
    `${attachmentEndpoint(conversationName)}/delete-image`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    },
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Failed to delete attachment (${res.status})${body ? `: ${body}` : ''}`);
  }
}

/** Delete a finished upload the message will not use. */
export function deleteUpload(conversationName: string, path: string): void {
  void deleteConversationAttachment(conversationName, path).catch((err: unknown) => {
    console.error('[composerUploads] Failed to delete attachment:', err);
  });
}

/** True while neither uploaded nor failed. */
export function isUploadPending(attachment: Pick<PendingAttachment, 'serverPath' | 'error'>): boolean {
  return !attachment.serverPath && !attachment.error;
}

interface UploadJob {
  attachment: PendingAttachment;
  onChange: OnChange;
  /** Aborted when the card is removed. */
  controller: AbortController;
}

const MAX_CONCURRENT_UPLOADS = 3;
const SERVER_POLL_MS = 2_000;
const SERVER_WAIT_MS = 60_000;
const queue: UploadJob[] = [];
const running = new Set<UploadJob>();

/** HTTP answers that refuse the file itself: sending it again gives the same answer. */
const FILE_REFUSED_STATUSES: ReadonlySet<number | undefined> = new Set([400, 413, 415]);

function isRetryable(err: unknown): boolean {
  if (!(err instanceof UploadError)) return true;
  return err.kind !== 'too-large' && !(err.kind === 'http' && FILE_REFUSED_STATUSES.has(err.status));
}

/** One attempt; the store hears of progress only when the whole percentage changes. */
function runAttempt({ attachment, onChange, controller }: UploadJob, phase: UploadState['phase']): Promise<string> {
  let shown: number | null = null;
  const show = (percent: number | null) => {
    shown = percent;
    onChange(attachment, { upload: { phase, percent } });
  };
  show(null);
  return uploadAttachmentOnce(attachment.conversationName, attachment.file, attachment.kind, {
    signal: controller.signal,
    onProgress: (percent) => { if (percent !== shown) show(percent); },
  });
}

/**
 * Whether a failed first attempt is repeated. A proxy answers 502, 503 and 504
 * while the dashboard restarts, so they count as a lost connection. 429 is not
 * repeated: the limit lasts a minute and another try would only use it up.
 */
function autoRetryRule(err: unknown): 'now' | 'when-back' | 'none' {
  if (!(err instanceof UploadError)) return 'none';
  if (err.kind === 'stalled') return isServerWriteBlocked() ? 'when-back' : 'now';
  if (err.kind === 'connection') return 'when-back';
  if (err.kind === 'http' && (err.status === 502 || err.status === 503 || err.status === 504)) return 'when-back';
  return 'none';
}

/** Resolves after `ms`, or at once when `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Waits for the server to answer again. False when it did not, or the upload was cancelled. */
async function waitForServer(signal: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + SERVER_WAIT_MS;
  while (Date.now() < deadline) {
    await pause(SERVER_POLL_MS, signal);
    if (signal.aborted) return false;
    if (await probeServerHealth()) return !signal.aborted;
  }
  return false;
}

/** The first attempt and, where the rule allows, one more. */
async function uploadWithRetry(job: UploadJob): Promise<string> {
  // The server answers an oversized file with an empty 500, which never says why.
  if (job.attachment.file.size > MAX_ATTACHMENT_BYTES) throw new UploadError('too-large', 'Larger than the 5 MB limit');
  try {
    return await runAttempt(job, 'uploading');
  } catch (err) {
    const rule = autoRetryRule(err);
    if (rule === 'none') throw err;
    if (rule === 'when-back') {
      job.onChange(job.attachment, { upload: { phase: 'reconnecting', percent: null } });
      if (!(await waitForServer(job.controller.signal))) throw err;
    }
  }
  return runAttempt(job, 'retrying');
}

async function runJob(job: UploadJob): Promise<void> {
  const { attachment, onChange, controller: { signal } } = job;
  try {
    const serverPath = await uploadWithRetry(job);
    // Removed in the instant the upload finished: the stored file is an orphan.
    if (signal.aborted) deleteUpload(attachment.conversationName, serverPath);
    else onChange(attachment, { serverPath, error: null, upload: null });
  } catch (err) {
    if (signal.aborted) return;
    const error = err instanceof Error ? err.message : 'Failed to upload attachment';
    onChange(attachment, { error, retryable: isRetryable(err), upload: null });
  }
}

function pumpUploads(): void {
  while (running.size < MAX_CONCURRENT_UPLOADS && queue.length > 0) {
    const job = queue.shift()!;
    running.add(job);
    void runJob(job).finally(() => {
      running.delete(job);
      pumpUploads();
    });
  }
}

/** Queue attachments for upload; `onChange` receives every state change. */
export function enqueueUploads(attachments: PendingAttachment[], onChange: OnChange): void {
  queue.push(...attachments.map((attachment) => ({ attachment, onChange, controller: new AbortController() })));
  pumpUploads();
}

/** The card was removed: drop it from the queue, or abort its running request. */
export function cancelUpload(id: string): void {
  const index = queue.findIndex((job) => job.attachment.id === id);
  if (index >= 0) {
    queue.splice(index, 1);
    return;
  }
  for (const job of running) if (job.attachment.id === id) job.controller.abort();
}

/** Test-only: the queue is a process singleton, so its state would bleed across tests. */
export function resetUploads(): void {
  queue.length = 0;
  for (const job of running) job.controller.abort();
  running.clear();
}
