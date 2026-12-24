/**
 * PAN-7160: Send waits for running uploads instead of refusing.
 *
 * The wait belongs to the composer-store slice, not to the mounted composer, so
 * switching to another conversation does not stop it. The text stays in the
 * locked message box, and so in the saved draft, until the message is sent.
 */
import { toast } from 'sonner';
import { loadDraft, saveDraft } from '../../lib/composerDraft';
import { getComposerRestoreTarget, getConversationAttachments, useComposerStore } from '../../lib/composerStore';
import { isUploadPending } from '../../lib/composerUploads';

export const UPLOAD_FAILED_TOAST = "Not sent: an attachment didn't upload. Retry it, or choose Send without it.";

type UploadWaitOutcome = 'ready' | 'failed' | 'cancelled';

const waits = new Map<string, (outcome: UploadWaitOutcome) => void>();

/** Settles when every upload of `key` is done, when one fails, or on `cancelUploadWait`. */
export function waitForUploads(key: string): Promise<UploadWaitOutcome> {
  if (waits.has(key)) return Promise.resolve('cancelled'); // a second Send while one waits
  return new Promise((resolve) => {
    let unsubscribe = () => {};
    const finish = (outcome: UploadWaitOutcome) => {
      if (waits.get(key) !== finish) return;
      waits.delete(key);
      unsubscribe();
      useComposerStore.getState().setWaitingForUploads(key, false);
      resolve(outcome);
    };
    const check = () => {
      const attachments = getConversationAttachments(key);
      if (attachments.some((attachment) => attachment.error)) finish('failed');
      else if (!attachments.some(isUploadPending)) finish('ready');
    };
    waits.set(key, finish);
    useComposerStore.getState().setWaitingForUploads(key, true);
    unsubscribe = useComposerStore.subscribe(check);
    check();
  });
}

export function cancelUploadWait(key: string): void {
  waits.get(key)?.('cancelled');
}

/** Call only when some attachment has no serverPath. 'send': go ahead. 'blocked': keep the text. */
export async function uploadsBeforeSend(key: string): Promise<'send' | 'blocked'> {
  const outcome = getConversationAttachments(key).some((attachment) => attachment.error)
    ? 'failed'
    : await waitForUploads(key);
  if (outcome === 'failed') toast.error(UPLOAD_FAILED_TOAST);
  return outcome === 'ready' ? 'send' : 'blocked';
}

/**
 * The text of the conversation's message box, wherever it is mounted now, else
 * its saved draft. One line per paragraph, as `setText` writes it.
 */
export function textInBox(conversationName: string): string {
  return (getComposerRestoreTarget(conversationName)?.getText() ?? loadDraft(conversationName)).trim();
}

/**
 * Voice text is not in the editor: add it there first, so a failed upload cannot
 * lose it. Returns what the message box now holds.
 */
export function keepUnsentText(conversationName: string, text: string): string {
  const target = getComposerRestoreTarget(conversationName);
  const next = [textInBox(conversationName), text].filter(Boolean).join('\n');
  if (target) target.setText(next);
  else saveDraft(conversationName, next);
  return next;
}
