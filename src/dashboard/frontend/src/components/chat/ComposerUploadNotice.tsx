/**
 * The row under the attachment strip (PAN-7160): it says that Send waits for
 * uploads, or offers to send without the attachments that failed.
 */
import type { PendingAttachment } from '../../lib/composerStore';
import { isUploadPending } from '../../lib/composerUploads';

interface ComposerUploadNoticeProps {
  attachments: PendingAttachment[];
  /** Send was pressed and waits for the uploads. */
  waiting: boolean;
  /** Something is left to send once the failed attachments are gone. */
  canSendWithout: boolean;
  onCancelWait: () => void;
  onSendWithout: () => void;
}

const BUTTON_CLASS = 'rounded-[var(--radius-sm)] border border-border px-2 py-0.5 text-foreground hover:bg-accent';

export function ComposerUploadNotice({ attachments, waiting, canSendWithout, onCancelWait, onSendWithout }: ComposerUploadNoticeProps) {
  const pending = attachments.filter(isUploadPending).length;
  const failed = attachments.filter((attachment) => attachment.error).length;
  if (!waiting && (failed === 0 || !canSendWithout)) return null;

  return (
    <div role="status" className="flex flex-wrap items-center gap-2 px-3 pt-2 text-[12px] text-muted-foreground">
      {waiting ? (
        <>
          <span>{`Waiting for ${pending} upload${pending === 1 ? '' : 's'}, then sending`}</span>
          <button type="button" className={BUTTON_CLASS} onClick={onCancelWait} aria-label="Cancel sending">
            Cancel
          </button>
        </>
      ) : (
        <>
          <span>{`${failed} attachment${failed === 1 ? '' : 's'} didn't upload.`}</span>
          <button type="button" className={BUTTON_CLASS} onClick={onSendWithout}>
            {failed === 1 ? 'Send without it' : 'Send without them'}
          </button>
        </>
      )}
    </div>
  );
}
