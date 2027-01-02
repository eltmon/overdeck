/**
 * "Show everything" in the corner of a simple page (PAN-8315). It waits until the server has the choice. Beside a
 * conversation the way back to Home stands left of it (PAN-8320): the desktop app has no Back button.
 */
import { HOME_VIEW_FAILED, useSetHomeView } from '../../../lib/homeView';
import { SIMPLE_LINK } from './simpleButtons';

export function useShowEverything(onShown?: () => void) {
  const { mutateAsync, isPending, isError } = useSetHomeView();
  const show = () => {
    mutateAsync('everything').then(onShown, () => { /* The line under the button says it. */ });
  };
  return { show, isPending, isError };
}

export function ShowEverything({ show, isPending, isError, wayHome = false }: ReturnType<typeof useShowEverything> & { wayHome?: boolean }) {
  return (
    <div className="absolute right-5 top-[18px] z-[2] flex flex-col items-end max-[820px]:right-3.5 max-[820px]:top-3">
      <div className="flex items-center gap-4">
        {wayHome && <a href="/" className={`${SIMPLE_LINK} inline-flex items-center`}>Make something else</a>}
        <button type="button" className={SIMPLE_LINK} disabled={isPending} onClick={show}>Show everything</button>
      </div>
      {isError && <p role="alert" className="text-sm text-destructive">{HOME_VIEW_FAILED}</p>}
    </div>
  );
}
