import { FileText, Loader2, X } from 'lucide-react';
import type { PendingAttachment } from '../../lib/composerStore';
import { isUploadPending } from '../../lib/composerUploads';
import styles from '../CommandDeck/styles/command-deck.module.css';

function formatFileSize(bytes: number): string {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log10(bytes) / 3), units.length - 1);
  const value = bytes / Math.pow(1000, i);
  return `${value.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function uploadStatus({ serverPath, error, retryable, upload }: PendingAttachment): string {
  if (error) return retryable === false ? `Upload failed: ${error}` : 'Upload failed';
  if (serverPath) return 'Uploaded';
  const { phase, percent } = upload ?? { phase: 'uploading', percent: null };
  if (phase === 'queued') return 'Waiting to upload';
  if (phase === 'reconnecting') return 'Connection lost, retrying…';
  if (percent === 100) return 'Saving…';
  const verb = phase === 'retrying' ? 'Retrying' : 'Uploading';
  return percent === null ? `${verb}…` : `${verb} ${percent}%`;
}

interface ComposerAttachmentStripProps {
  attachments: PendingAttachment[];
  onOpenImage: (attachment: PendingAttachment) => void;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
}

export function ComposerAttachmentStrip({ attachments, onOpenImage, onRemove, onRetry }: ComposerAttachmentStripProps) {
  if (attachments.length === 0) return null;

  return (
    <div className={styles.composerImageStrip}>
      {attachments.map((attachment) => {
        const { name } = attachment.file;
        const percent = isUploadPending(attachment) ? (attachment.upload?.percent ?? null) : null;
        return (
          <div key={attachment.id} className={styles.composerImageCard}>
            {attachment.previewUrl ? (
              <button
                type="button"
                className={styles.composerImageThumbButton}
                onClick={() => onOpenImage(attachment)}
                title={`View ${attachment.file.name}`}
              >
                <img src={attachment.previewUrl} alt={attachment.file.name} className={styles.composerImageThumb} />
              </button>
            ) : (
              <div className={`${styles.composerImageThumb} ${styles.composerFileThumb}`} title={attachment.file.name}>
                <FileText size={16} />
              </div>
            )}
            <div className={styles.composerImageMeta}>
              <span className={styles.composerImageName}>{attachment.file.name}</span>
              <span
                className={attachment.error ? styles.composerImageError : styles.composerImageStatus}
                title={attachment.error ?? undefined}
              >
                {isUploadPending(attachment) ? <Loader2 size={12} className={styles.spinner} /> : null}
                {uploadStatus(attachment)}
                {attachment.error && attachment.retryable !== false && (
                  <button
                    type="button"
                    className={styles.composerUploadRetry}
                    onClick={() => onRetry(attachment.id)}
                    aria-label={`Retry upload of ${name}`}
                  >
                    Retry
                  </button>
                )}
                {attachment.kind === 'file' && !attachment.error && (
                  <span className={styles.composerFileSize}>· {formatFileSize(attachment.file.size)}</span>
                )}
              </span>
            </div>
            <button
              type="button"
              className={styles.composerImageRemoveButton}
              onClick={() => onRemove(attachment.id)}
              title={`Remove ${attachment.file.name}`}
            >
              <X size={14} />
            </button>
            {percent !== null && percent < 100 && (
              <div
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                aria-label={`Uploading ${name}`}
                className={styles.composerUploadBar}
              >
                <div className={styles.composerUploadBarFill} style={{ width: `${percent}%` }} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
