/**
 * PAN-8032, PAN-8078: the one question before a start. It names why the issue is held back and what it waits for, or says
 * that Overdeck could not check that. Mounted once in main.tsx.
 */
import { findIssueRow } from '../lib/planDialogStore';
import { useStartWait, type StartWaitQuestion } from '../lib/startWaitStore';
import { waitSentence, type PickupConstraint } from './backlog/pickupStatus';
import { useWordFor } from './backlog/useWordFor';
import { Modal } from './shared/Modal';
import form from './shared/ModalForm.module.css';

/** One line for each issue that it waits for. */
function linesOf(constraint: PickupConstraint): PickupConstraint[] {
  return constraint.kind === 'zone-busy' ? [constraint] : constraint.blockers.map((blocker) => ({ ...constraint, blockers: [blocker] }));
}

function StartWaitDialog({ issueId, reasons, constraint, unread }: StartWaitQuestion) {
  const answer = useStartWait((state) => state.answer);
  const wordFor = useWordFor();
  const titleOf = (id: string) => findIssueRow(id)?.title ?? null;
  const waits = constraint ? linesOf(constraint).map((line) => waitSentence(line, wordFor, titleOf)) : [];
  const lines = [...reasons, ...waits, ...(unread ? ['Overdeck could not check what this issue waits for.'] : [])];
  return (
    <Modal
      title={`Start ${issueId}?`}
      alert
      describedBy="start-wait-message"
      onClose={() => answer('cancel')}
      footer={(
        <div className="flex w-full justify-end gap-[8px] max-[600px]:flex-col-reverse">
          <button type="button" className={`${form.button} justify-center`} onClick={() => answer('cancel')}>Cancel</button>
          {/* A release starts none of the held issues, so waiting is no choice for them. */}
          {constraint && reasons.length === 0 ? (
            <button type="button" className={`${form.button} justify-center`} onClick={() => answer('later')}>
              {waits.length > 1 ? 'Start when they have landed' : 'Start when that has landed'}
            </button>
          ) : null}
          {unread ? <button type="button" className={`${form.button} justify-center`} onClick={() => answer('again')}>Try again</button> : null}
          <button type="button" className={`${form.primaryButton} justify-center`} onClick={() => answer('start')}>Start anyway</button>
        </div>
      )}
    >
      <div id="start-wait-message" className={`${form.content} space-y-[6px]`}>
        {lines.map((line) => <p key={line} className={`${form.text} [overflow-wrap:anywhere]`}>{line}</p>)}
      </div>
    </Modal>
  );
}

export function StartWaitDialogHost() {
  const question = useStartWait((state) => state.question);
  return question ? <StartWaitDialog key={question.issueId} {...question} /> : null;
}
