/**
 * The one line about questions that wait, on the simple Home (PAN-8326). The frame that shows them is not
 * there, so the line opens the full view. The same questions as in "Needs you" (`usePendingInputSubjects`).
 * The line stands for their windows, which stay closed meanwhile, as on the full Home. One that the person
 * asks for, for example with a click on its notification, opens.
 */
import { useAskUserQuestionUiStore } from '../../../lib/askUserQuestionUiStore';
import { HOME_VIEW_FAILED, useSetHomeView } from '../../../lib/homeView';
import { useHoldPopups } from '../../../lib/loop/loopPopupHold';
import { usePendingInputSubjects } from '../../../lib/useDecisions';
import { SIMPLE_LINK } from './simpleButtons';

export function WaitingQuestions() {
  const ids = usePendingInputSubjects().map(({ agentId }) => agentId);
  const askedFor = useAskUserQuestionUiStore((state) => state.reopenId);
  useHoldPopups(ids.filter((id) => id !== askedFor));
  const count = ids.length;
  const showEverything = useSetHomeView();
  if (count === 0) return null;
  return (
    <div className="-ml-1 flex flex-wrap items-center gap-x-4">
      <button type="button" data-testid="simple-waiting-questions" className={SIMPLE_LINK} disabled={showEverything.isPending} onClick={() => showEverything.mutate('everything')}>
        {count === 1 ? '1 question waits for you' : `${count} questions wait for you`}
      </button>
      {showEverything.isError && <p role="alert" className="text-sm text-destructive">{HOME_VIEW_FAILED}</p>}
    </div>
  );
}
