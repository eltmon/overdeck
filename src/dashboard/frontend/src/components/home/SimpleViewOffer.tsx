/**
 * The offer of the simple view to somebody who was away for 60 days (PAN-8326). The server decides when it
 * shows (`offerSimple`). Each button stores its choice, which ends the offer on every open page.
 */
import { HOME_VIEW_FAILED, useHomeView, useSetHomeView } from '../../lib/homeView';
import { RowButton } from './sheet/RowButton';

const QUESTION = 'It has been a while. Would you like to start simple?';

export function SimpleViewOffer() {
  const { offerSimple } = useHomeView();
  const { mutate, isPending, isError } = useSetHomeView();
  if (!offerSimple) return null;
  return (
    <div role="region" aria-label={QUESTION} data-testid="home-simple-offer" className="mt-[18px] flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[10px] border border-border px-3.5 py-3 text-[13px]">
      <p className="min-w-0 flex-1 basis-60 text-foreground">{QUESTION}</p>
      <div className="flex flex-wrap gap-2">
        <RowButton busy={isPending} onClick={() => mutate('simple')}>Simple view</RowButton>
        <RowButton busy={isPending} variant="quiet" onClick={() => mutate('everything')}>Keep everything</RowButton>
      </div>
      {isError && <p role="alert" className="basis-full text-destructive">{HOME_VIEW_FAILED}</p>}
    </div>
  );
}
