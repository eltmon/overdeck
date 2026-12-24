/**
 * composerUploads — uploads the message box's attachments, at most three at a
 * time (PAN-7160, moved out of composerStore).
 *
 * Module-level, so an upload survives a pane unmount (PAN-1591 renders only the
 * active pane). It reports every state change through the callback given to
 * `enqueueUploads` and never imports composerStore: that would be a cycle.
 */
import { attachmentEndpoint } from './attachmentEndpoint';
import { inferAttachmentMime, type AttachmentKind } from './attachmentTypes';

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
}

/** The fields an upload changes. */
export type AttachmentPatch = Partial<Omit<PendingAttachment, 'id' | 'conversationName' | 'file' | 'kind'>>;

type OnChange = (attachment: PendingAttachment, patch: AttachmentPatch) => void;

async function uploadConversationAttachment(conversationName: string, file: File, kind: AttachmentKind): Promise<string> {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('filename', file.name);
  formData.append('mimeType', kind === 'image' && file.type ? file.type : inferAttachmentMime(file));

  const res = await fetch(
    `${attachmentEndpoint(conversationName)}/upload-image`,
    { method: 'POST', body: formData },
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Failed to upload attachment (${res.status})${body ? `: ${body}` : ''}`);
  }
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    throw new Error('Attachment upload response was not valid JSON');
  }
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('path' in payload) ||
    typeof payload.path !== 'string' ||
    payload.path.length === 0
  ) {
    throw new Error('Attachment upload response did not include a path');
  }
  return payload.path;
}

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

const MAX_CONCURRENT_UPLOADS = 3;
let activeUploads = 0;
const uploadQueue: { attachment: PendingAttachment; onChange: OnChange }[] = [];
/** Ids of attachments removed while their upload was still in flight — their server
 *  upload must be deleted as an orphan once it completes. */
const removedAttachmentIds = new Set<string>();

function pumpUploads(): void {
  while (activeUploads < MAX_CONCURRENT_UPLOADS && uploadQueue.length > 0) {
    const { attachment, onChange } = uploadQueue.shift()!;
    activeUploads++;
    void uploadConversationAttachment(attachment.conversationName, attachment.file, attachment.kind).then(
      (serverPath) => {
        activeUploads--;
        try {
          if (removedAttachmentIds.has(attachment.id)) {
            removedAttachmentIds.delete(attachment.id);
            deleteUpload(attachment.conversationName, serverPath);
          } else {
            onChange(attachment, { serverPath, error: null });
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
          const message = err instanceof Error ? err.message : 'Failed to upload attachment';
          onChange(attachment, { error: message });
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
