/** PAN-8032: names what an issue waits for before it starts, and offers to start it after that. Mounted once in main.tsx. */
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

function StartWaitDialog({ issueId, constraint, canWait }: StartWaitQuestion) {
  const answer = useStartWait((state) => state.answer);
  const wordFor = useWordFor();
  const titleOf = (id: string) => findIssueRow(id)?.title ?? null;
  const lines = linesOf(constraint).map((line) => waitSentence(line, wordFor, titleOf));
  return (
    <Modal
      title={`Start ${issueId}?`}
      alert
      describedBy="start-wait-message"
      onClose={() => answer('cancel')}
      footer={(
        <div className="flex w-full justify-end gap-[8px] max-[600px]:flex-col-reverse">
          <button type="button" className={`${form.button} justify-center`} onClick={() => answer('cancel')}>Cancel</button>
          {canWait ? (
            <button type="button" className={`${form.button} justify-center`} onClick={() => answer('later')}>
              {lines.length > 1 ? 'Start when they have landed' : 'Start when that has landed'}
            </button>
          ) : null}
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
