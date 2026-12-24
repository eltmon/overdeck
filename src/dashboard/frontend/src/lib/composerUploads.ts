/**
 * composerUploads — uploads the message box's attachments, at most three at a
 * time (PAN-7160, moved out of composerStore).
 *
 * Module-level, so an upload survives a pane unmount (PAN-1591 renders only the
 * active pane). It reports every state change through the callback given to
 * `enqueueUploads` and never imports composerStore: that would be a cycle.
 */
import { attachmentEndpoint } from './attachmentEndpoint';
import type { AttachmentKind } from './attachmentTypes';
import { UploadError, uploadAttachmentOnce } from './attachmentUpload';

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
}

const MAX_CONCURRENT_UPLOADS = 3;
let activeUploads = 0;
const uploadQueue: UploadJob[] = [];
/** Ids of attachments removed while their upload was still in flight — their server
 *  upload must be deleted as an orphan once it completes. */
const removedAttachmentIds = new Set<string>();

/** HTTP answers that refuse the file itself: sending it again gives the same answer. */
const FILE_REFUSED_STATUSES: ReadonlySet<number | undefined> = new Set([400, 413, 415]);

function isRetryable(err: unknown): boolean {
  if (!(err instanceof UploadError)) return true;
  return err.kind !== 'too-large' && !(err.kind === 'http' && FILE_REFUSED_STATUSES.has(err.status));
}

/** One attempt; the store hears of progress only when the whole percentage changes. */
function runAttempt({ attachment, onChange }: UploadJob, phase: UploadState['phase']): Promise<string> {
  let shown: number | null = null;
  const show = (percent: number | null) => {
    shown = percent;
    onChange(attachment, { upload: { phase, percent } });
  };
  show(null);
  return uploadAttachmentOnce(attachment.conversationName, attachment.file, attachment.kind, {
    signal: new AbortController().signal,
    onProgress: (percent) => { if (percent !== shown) show(percent); },
  });
}

function pumpUploads(): void {
  while (activeUploads < MAX_CONCURRENT_UPLOADS && uploadQueue.length > 0) {
    const job = uploadQueue.shift()!;
    const { attachment, onChange } = job;
    activeUploads++;
    void runAttempt(job, 'uploading').then(
      (serverPath) => {
        activeUploads--;
        try {
          if (removedAttachmentIds.has(attachment.id)) {
            removedAttachmentIds.delete(attachment.id);
            deleteUpload(attachment.conversationName, serverPath);
          } else {
            onChange(attachment, { serverPath, error: null, upload: null });
          }
        } finally {
          pumpUploads();
        }
      },
      (err: unknown) => {
        activeUploads--;
        try {
          if (removedAttachmentIds.has(attachment.id)) {
            removedAttachmentIds.delete(attachment.id);
            return;
          }
          const error = err instanceof Error ? err.message : 'Failed to upload attachment';
          onChange(attachment, { error, retryable: isRetryable(err), upload: null });
        } finally {
          pumpUploads();
        }
      },
    );
  }
}

/** Queue attachments for upload; `onChange` receives every state change. */
export function enqueueUploads(attachments: PendingAttachment[], onChange: OnChange): void {
  uploadQueue.push(...attachments.map((attachment) => ({ attachment, onChange })));
  pumpUploads();
}

/** The card was removed: drop it from the queue, or discard its result when it arrives. */
export function cancelUpload(id: string): void {
  const queueIdx = uploadQueue.findIndex((queued) => queued.attachment.id === id);
  if (queueIdx >= 0) uploadQueue.splice(queueIdx, 1);
  else removedAttachmentIds.add(id);
}

/** Test-only: the queue is a process singleton, so its state would bleed across tests. */
export function resetUploads(): void {
  uploadQueue.length = 0;
  activeUploads = 0;
  removedAttachmentIds.clear();
}
