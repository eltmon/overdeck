/**
 * "Send an answer again" (PAN-7990 FR-7): the last answers of a conversation that is connected to a Google
 * Chat space. One click posts an answer alone, as a new message of the space. The list is read each time the
 * dialog opens. Answers and place names render as React text only.
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';

import { Modal } from '../../shared/Modal';
import formStyles from '../../shared/ModalForm.module.css';
import { type ChatTieRow, loadChatTieAnswers, sendChatTieAnswer } from './chatTiesApi';

const timeOf = (at: string): string => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function ResendAnswerDialog({ tie, onClose }: { tie: ChatTieRow; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answers = useQuery({
    queryKey: ['chat-tie-answers', tie.id],
    queryFn: () => loadChatTieAnswers(tie),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });

  const send = async (id: string) => {
    setBusy(true);
    setError(null);
    const failure = await sendChatTieAnswer(tie, id).then(() => null, (reason: unknown) => reason as Error);
    setBusy(false);
    if (failure !== null) return setError(failure.message);
    toast.success(`Sent to ${tie.placeLabel}`);
    onClose();
  };

  const problem = error ?? answers.error?.message ?? null;
  return (
    <Modal
      title="Send an answer again"
      onClose={onClose}
      dismissible={!busy}
      pinned={problem === null ? undefined : <div role="alert" className={formStyles.error}>{problem}</div>}
      footer={<button type="button" className={formStyles.button} disabled={busy} onClick={onClose}>Cancel</button>}
    >
      <div className={formStyles.form}>
        <p className={formStyles.text}>Everyone in {tie.placeLabel} can read it.</p>
        {answers.isPending ? <p className={formStyles.hint}>Loading the answers…</p> : null}
        {answers.data?.length === 0 ? <p className={formStyles.hint}>The conversation has no answer yet.</p> : null}
        {answers.data !== undefined && answers.data.length > 0 ? (
          <ul aria-label="Answers, newest first" className="divide-y divide-border rounded-md border border-border">
            {answers.data.map(({ id, at, text }) => (
              <li key={id} className="flex items-start gap-3 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <time dateTime={at} className="block text-[12px] text-muted-foreground">{timeOf(at)}</time>
                  <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-[13px] text-foreground">{text}</p>
                </div>
                <button type="button" className={`${formStyles.button} shrink-0`} disabled={busy} aria-label={`Send the answer of ${timeOf(at)}`} onClick={() => void send(id)}>
                  Send
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </Modal>
  );
}
