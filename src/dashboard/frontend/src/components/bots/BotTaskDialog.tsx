/**
 * PAN-6365 WI-2: the Send a task dialog of the Bots page. The operator types the task, optional
 * files as full paths on this machine (one per line) and an expiry, and the dialog sends it as
 * the operator through `POST /api/bot-tasks` with `bot: <clientId>`. The server owns every rule
 * but the full-path check; a refusal shows as `<error> (<code>)` and the dialog keeps its input.
 */
import { useId, useState, type FormEvent } from 'react';
import type { McpSignIn } from '../Settings/anywhere/anywhereApi';
import { isOk } from '../Settings/anywhere/anywhereApi';
import { Modal } from '../shared/Modal';
import formStyles from '../shared/ModalForm.module.css';
import { publicAddress, type MachineFacts } from './botModel';
import { DEFAULT_EXPIRY_HOURS, EXPIRY_CHOICES, botDisplayName, parseFilePaths } from './botTaskModel';
import { refusalText, sendBotTask, type BotTaskRow } from './botTasksApi';

export interface BotTaskDialogProps {
  signIn: McpSignIn;
  facts: MachineFacts;
  /** What the field holds at first (PAN-8191). */
  startText?: string;
  onClose: () => void;
  onSent: (task: BotTaskRow) => void;
}

export function BotTaskDialog({ signIn, facts, startText = '', onClose, onSent }: BotTaskDialogProps) {
  const name = botDisplayName(signIn.clientName);
  const [text, setText] = useState(startText);
  const [files, setFiles] = useState('');
  const [expiresInHours, setExpiresInHours] = useState(DEFAULT_EXPIRY_HOURS);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The full-path check belongs to the Files field: it is marked invalid and names this error.
  const [filesError, setFilesError] = useState<string | null>(null);
  const filesErrorId = useId();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending || text.trim() === '') return;
    const parsed = parseFilePaths(files);
    if (!parsed.ok) {
      setError(null);
      setFilesError(parsed.error);
      return;
    }
    setSending(true);
    setError(null);
    setFilesError(null);
    // No `finally`: the React Compiler skips a component that uses one.
    let sent: BotTaskRow | null = null;
    let failure: string | null = null;
    try {
      const result = await sendBotTask({ bot: signIn.clientId, text, files: parsed.paths, expiresInHours });
      if (isOk(result) && result.status === 201) sent = result.body.task;
      else failure = refusalText(result);
    } catch {
      failure = 'Could not reach the dashboard';
    }
    setSending(false);
    if (sent) onSent(sent);
    else setError(failure);
  }

  return (
    <Modal
      title={`Send a task to ${name}`}
      size="default"
      onClose={onClose}
      // A send in flight keeps the dialog open, so its answer cannot close a dialog reopened with a new draft.
      dismissible={!sending}
      onSubmit={(event) => void submit(event)}
      pinned={error ? <p className={formStyles.error} role="alert">{error}</p> : null}
      footer={
        <>
          <button type="button" className={formStyles.button} onClick={onClose} disabled={sending}>
            Cancel
          </button>
          <button type="submit" className={formStyles.primaryButton} disabled={sending || text.trim() === ''}>
            Send
          </button>
        </>
      }
    >
      <div className={formStyles.form} data-testid="bot-task-dialog">
        <label className={formStyles.field}>
          <span className={formStyles.label}>Task</span>
          <textarea
            aria-label="Task"
            data-testid="bot-task-text"
            className={formStyles.textarea}
            required
            maxLength={32000}
            rows={5}
            disabled={sending}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </label>
        <div className={formStyles.field}>
          <span className={formStyles.label}>Files</span>
          <textarea
            aria-label="Files"
            data-testid="bot-task-files"
            className={`${formStyles.textarea} ${formStyles.mono}`}
            rows={3}
            disabled={sending}
            value={files}
            aria-invalid={filesError !== null}
            aria-describedby={filesError ? filesErrorId : undefined}
            onChange={(event) => {
              setFiles(event.target.value);
              setFilesError(null);
            }}
          />
          {filesError && (
            <p id={filesErrorId} role="alert" className={formStyles.error}>
              {filesError}
            </p>
          )}
          <p className={formStyles.hint}>
            Full paths on this machine, one per line. Up to 4 files, each at most 1 GiB. Overdeck copies each file when you send.
          </p>
          {publicAddress(facts) === null && (
            <p className={formStyles.hint} data-testid="bot-task-address-hint">
              Files need a public address for this machine. A task without files does not.
            </p>
          )}
        </div>
        <label className={formStyles.field}>
          <span className={formStyles.label}>Expires after</span>
          <select
            aria-label="Expires after"
            data-testid="bot-task-expiry"
            className={formStyles.select}
            disabled={sending}
            value={expiresInHours}
            onChange={(event) => setExpiresInHours(Number(event.target.value))}
          >
            {EXPIRY_CHOICES.map((choice) => (
              <option key={choice.hours} value={choice.hours}>
                {choice.label}
              </option>
            ))}
          </select>
        </label>
        {signIn.level === 'read' && (
          <p className={formStyles.hint} data-testid="bot-task-level-hint">
            This bot has Read conversations access. It can see the task, but it needs Read and send messages to claim and report it.
          </p>
        )}
      </div>
    </Modal>
  );
}
