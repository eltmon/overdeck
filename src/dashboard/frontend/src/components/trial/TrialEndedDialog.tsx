/**
 * The question after the end of a trial (PAN-8467): what was made in it, and whether to delete or to keep it. The entry
 * "Delete the trial" of a kept trial asks the same. Closing it deletes nothing.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TrialMade } from '@overdeck/contracts';
import { useEffect, useRef } from 'react';

import { changeTrial, TRIAL_CHANGE_FAILED, useFollowsTrial, useTrial, useTrialView } from '../../lib/trial';
import { Modal } from '../shared/Modal';
import formStyles from '../shared/ModalForm.module.css';

function Names({ label, names, total }: { label: string; names: string[]; total: number }) {
  if (total === 0) return null;
  const more = total - names.length;
  return (
    <div>
      <p className={formStyles.label}>{label}</p>
      <ul className="mt-1 list-disc space-y-0.5 pl-5 text-[13px] text-foreground [overflow-wrap:anywhere]">
        {names.map((name, index) => <li key={index}>{name}</li>)}
      </ul>
      {more > 0 && <p className="mt-0.5 pl-5 text-[13px] text-muted-foreground">and {more} more</p>}
    </div>
  );
}

export function TrialEndedDialog() {
  const follows = useFollowsTrial();
  const state = useTrial(follows);
  const asksDelete = useTrialView((view) => view.asksDelete);
  const isOver = state?.kind === 'ended' || state?.kind === 'left' || state?.kind === 'none';
  // The window of the desktop app cannot see that its trial is gone.
  useEffect(() => { if (isOver) window.overdeckBridge?.closeTrial?.(); }, [isOver]);
  // Another page deleted the trial or went on with it, so a trial that is kept later must not be asked about here.
  const isAnswered = state !== undefined && state.kind !== 'left' && state.kind !== 'ended';
  useEffect(() => { if (asksDelete && isAnswered) useTrialView.setState({ asksDelete: false }); }, [asksDelete, isAnswered]);
  if (state?.kind === 'ended') return <Question title="Your trial has ended" made={state.made} />;
  if (state?.kind === 'left' && asksDelete) return <Question title="Delete the trial?" made={state.made} />;
  return null;
}

function Question({ title, made }: { title: string; made: TrialMade }) {
  const client = useQueryClient();
  const keepRef = useRef<HTMLButtonElement>(null);
  const answer = useMutation({
    mutationFn: (change: 'keep' | 'delete') => changeTrial(client, change),
    onSuccess: () => useTrialView.setState({ asksDelete: false }),
  });
  const keep = () => answer.mutate('keep');
  // The answer that loses nothing has the focus.
  useEffect(() => keepRef.current?.focus(), []);
  const nothing = made.conversations.total === 0 && made.files.total === 0;
  return (
    <Modal
      title={title}
      size="narrow"
      alert
      describedBy="trial-made"
      dismissible={!answer.isPending}
      onClose={keep}
      pinned={answer.isError ? <p role="alert" className="text-[13px] text-destructive">{answer.error.message || TRIAL_CHANGE_FAILED}</p> : undefined}
      footer={
        <>
          <button ref={keepRef} type="button" disabled={answer.isPending} onClick={keep} className={formStyles.button}>Keep it</button>
          <button type="button" disabled={answer.isPending} onClick={() => answer.mutate('delete')} className={formStyles.destructiveButton}>
            {answer.isPending && answer.variables === 'delete' ? 'Deleting…' : 'Delete the trial'}
          </button>
        </>
      }
    >
      <div id="trial-made" className={formStyles.form}>
        {nothing
          ? <p className={formStyles.text}>Nothing was made in it.</p>
          : (
            <>
              <p className={formStyles.text}>You made this in it. It is gone when you delete the trial. Your own Overdeck stays as it is.</p>
              <Names label="Conversations" {...made.conversations} />
              <Names label="Files" {...made.files} />
            </>
          )}
      </div>
    </Modal>
  );
}
