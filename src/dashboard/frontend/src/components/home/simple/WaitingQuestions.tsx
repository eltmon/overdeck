/**
 * The one line about questions that wait, on the simple Home (PAN-8326). The frame that shows them is not
 * there, so the line opens the full view. The same questions as in "Needs you" (`usePendingInputSubjects`).
 */
import { HOME_VIEW_FAILED, useSetHomeView } from '../../../lib/homeView';
import { usePendingInputSubjects } from '../../../lib/useDecisions';
import { SIMPLE_LINK } from './simpleButtons';

export function WaitingQuestions() {
  const { length: count } = usePendingInputSubjects();
  const showEverything = useSetHomeView();
  if (count === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4">
      <button type="button" data-testid="simple-waiting-questions" className={SIMPLE_LINK} disabled={showEverything.isPending} onClick={() => showEverything.mutate('everything')}>
        {count === 1 ? '1 question waits for you' : `${count} questions wait for you`}
      </button>
      {showEverything.isError && <p role="alert" className="text-sm text-destructive">{HOME_VIEW_FAILED}</p>}
    </div>
  );
}
