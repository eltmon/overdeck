/**
 * PAN-6034: Home's unsent composer draft. A draft has a `draftId` (a fresh
 * `crypto.randomUUID()` per draft) and stores its attachments in
 * `conversation-attachments/draft-<draftId>/` until a conversation is created.
 *
 * This module has no imports on purpose: the attachment service and the
 * message handlers both import it.
 */

/** A lowercase v4-style UUID, the form `crypto.randomUUID()` returns. */
export const DRAFT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Unsent draft attachments older than this are deleted by the orphan sweep. */
export const DRAFT_ATTACHMENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function isValidDraftId(id: unknown): id is string {
  return typeof id === 'string' && DRAFT_ID_PATTERN.test(id);
}

/** The attachment folder name for a draft: `draft-<id>` (42 characters). */
export function draftAttachmentDirName(id: string): string {
  return `draft-${id}`;
}
