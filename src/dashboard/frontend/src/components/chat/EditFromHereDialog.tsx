/**
 * PAN-5852 Edit from here (D-18, D-20, FR-2, FR-4): rewind a conversation to before
 * one of the operator's messages, optionally restoring the files too. The prompt
 * and attachments go back to the composer. Attachments are fetched as soon as the
 * dialog opens, before anything changes, so a failed rewind can never lose them.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Modal } from '../shared/Modal';
import { cancelUploadWait } from './uploadsBeforeSend';
import formStyles from '../shared/ModalForm.module.css';
import styles from './EditFromHereDialog.module.css';
import {
  applyRewindToComposer,
  fetchAttachmentFiles,
  fetchRewindOptions,
  postRewind,
  RewindRequestError,
  useEditFromHereStore,
  type RewindOptions,
} from '../../lib/conversationRewind';

export const EDIT_FROM_HERE_BODY =
  'Rewind the conversation to before this message. Your prompt and attachments go back to the composer. “Revert files too” also undoes file changes made since this message, including your own edits.';
export const EDIT_FROM_HERE_HEAD_MOVED =
  'Commits made after this message stay in the branch history; reverting files shows their changes as uncommitted edits.';

export interface EditFromHereDialogProps {
  conversationName: string;
  messageId: string;
  onClose: () => void;
}

type Pending = 'keep' | 'files' | null;

/** Mounts the dialog when a row of this conversation asked for Edit from here (FR-1). */
export function EditFromHereHost({ conversationName }: { conversationName: string }) {
  const target = useEditFromHereStore((state) => state.target);
  if (!target || target.conversationName !== conversationName) return null;
  return (
    <EditFromHereDialog
      key={target.messageId}
      conversationName={conversationName}
      messageId={target.messageId}
      onClose={() => useEditFromHereStore.getState().close()}
    />
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function EditFromHereDialog({ conversationName, messageId, onClose }: EditFromHereDialogProps) {
  const [options, setOptions] = useState<RewindOptions | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const [error, setError] = useState<string | null>(null);
  // Set once the prompt reached the composer after a failure: a retry would add it twice.
  const [applied, setApplied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const loaded = await fetchRewindOptions(conversationName, messageId);
        if (cancelled) return;
        setOptions(loaded);
        const fetched = await fetchAttachmentFiles(loaded.restore.attachments);
        if (cancelled) return;
        setFiles(fetched);
        setReady(true);
      } catch (caught) {
        if (!cancelled) setError(errorMessage(caught));
      }
    })();
    return () => { cancelled = true; };
  }, [conversationName, messageId]);

  const conversationOk = options?.conversation.ok === true;
  const actionsDisabled = !ready || !conversationOk || pending !== null || applied;
  const filesAvailable = options?.files.available === true;

  const run = async (restoreFiles: boolean) => {
    if (!options || actionsDisabled || (restoreFiles && !filesAvailable)) return;
    setPending(restoreFiles ? 'files' : 'keep');
    setError(null);
    // The rewound prompt comes back to be edited: a send that waits for an upload must not take it.
    cancelUploadWait(conversationName);
    // No try/finally: React Compiler does not compile a component with a finally clause.
    const outcome = await postRewind(conversationName, { messageId, expectedLastRowId: options.lastRowId, restoreFiles })
      .then((result) => ({ ok: true as const, result }), (caught: unknown) => ({ ok: false as const, caught }));
    setPending(null);
    if (outcome.ok) {
      applyRewindToComposer(conversationName, options.restore.prompt, files);
      if (outcome.result.filesRestored && outcome.result.safetyRef) {
        toast.success(`Files restored. The state before the restore is saved as ${outcome.result.safetyRef}.`);
      }
      onClose();
      return;
    }
    // D-18: a 4xx refusal changed nothing; anything else may have, so keep the prompt.
    const refused = outcome.caught instanceof RewindRequestError && outcome.caught.status < 500;
    if (!refused) {
      applyRewindToComposer(conversationName, options.restore.prompt, files);
      setApplied(true);
    }
    setError(errorMessage(outcome.caught));
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void run(false);
  };

  const filesReason = options && !filesAvailable ? options.files.reason : undefined;

  return (
    <Modal
      title="Edit from here?"
      size="narrow"
      onClose={onClose}
      dismissible={pending === null}
      onSubmit={handleSubmit}
      pinned={error ? <p role="alert" className={formStyles.error} data-testid="edit-from-here-error">{error}</p> : undefined}
      footer={
        <div className={styles.footer}>
          <button type="button" onClick={onClose} disabled={pending !== null} className={formStyles.button}>
            Cancel
          </button>
          <span className={styles.revertFilesGroup}>
            <button
              type="button"
              data-testid="edit-from-here-revert-files"
              onClick={() => { void run(true); }}
              disabled={actionsDisabled || !filesAvailable}
              className={`${formStyles.button} ${styles.revertFiles}`}
            >
              {pending === 'files' && <Loader2 size={13} className="animate-spin" />}
              Revert files too
            </button>
            {filesReason && <span className={styles.reason} data-testid="edit-from-here-files-reason">{filesReason}</span>}
          </span>
          <button
            type="submit"
            data-testid="edit-from-here-keep"
            disabled={actionsDisabled}
            autoFocus
            className={formStyles.primaryButton}
          >
            {pending === 'keep' && <Loader2 size={13} className="animate-spin" />}
            {pending !== null ? 'Rewinding conversation…' : 'Revert and keep changes'}
          </button>
        </div>
      }
    >
      <div className={`${formStyles.content} space-y-3`} data-testid="edit-from-here-dialog">
        <p className={formStyles.text}>{EDIT_FROM_HERE_BODY}</p>
        {options?.files.headMoved && (
          <p className={formStyles.hint} data-testid="edit-from-here-head-moved">{EDIT_FROM_HERE_HEAD_MOVED}</p>
        )}
        {options && !conversationOk && options.conversation.reason && (
          <p className={formStyles.error} data-testid="edit-from-here-ineligible">{options.conversation.reason}</p>
        )}
        {!options && !error && (
          <p className={formStyles.status}><Loader2 size={13} className="animate-spin" /> Loading…</p>
        )}
      </div>
    </Modal>
  );
}
