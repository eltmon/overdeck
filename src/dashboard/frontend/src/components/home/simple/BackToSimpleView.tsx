/**
 * The visible way back to the first screen (PAN-8315), on the full Home: for somebody who pressed "Show
 * everything" there, until Overdeck has a project. The entry in the Help menu stays after that.
 */
import { HOME_VIEW_FAILED, useHomeView, useSetHomeView } from '../../../lib/homeView';
import { SIMPLE_PRIMARY_BUTTON } from './simpleButtons';

export function BackToSimpleView() {
  const { choice } = useHomeView();
  const setHomeView = useSetHomeView();
  if (choice === null) return null;
  return (
    <>
      {setHomeView.isError && <p role="alert" className="text-sm text-destructive">{HOME_VIEW_FAILED}</p>}
      <button type="button" data-testid="home-simple-view" className={SIMPLE_PRIMARY_BUTTON} disabled={setHomeView.isPending} onClick={() => setHomeView.mutate('simple')}>
        Back to the simple view
      </button>
    </>
  );
}
