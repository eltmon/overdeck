/** "Show everything" in the corner of a simple page (PAN-8315). It waits until the server has the choice. */
import { HOME_VIEW_FAILED, useSetHomeView } from '../../../lib/homeView';
import { SIMPLE_LINK } from './simpleButtons';

export function useShowEverything(onShown?: () => void) {
  const { mutateAsync, isPending, isError } = useSetHomeView();
  const show = () => {
    mutateAsync('everything').then(onShown, () => { /* The line under the button says it. */ });
  };
  return { show, isPending, isError };
}

export function ShowEverything({ show, isPending, isError }: ReturnType<typeof useShowEverything>) {
  return (
    <div className="absolute right-5 top-[18px] z-[2] flex flex-col items-end max-[820px]:right-3.5 max-[820px]:top-3">
      <button type="button" className={SIMPLE_LINK} disabled={isPending} onClick={show}>Show everything</button>
      {isError && <p role="alert" className="text-sm text-destructive">{HOME_VIEW_FAILED}</p>}
    </div>
  );
}
