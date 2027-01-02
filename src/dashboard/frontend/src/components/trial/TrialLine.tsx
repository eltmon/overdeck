/**
 * The line at the top of every page of a trial (PAN-8467), the first screen too: where the person is, and the way out.
 * After "End the trial" the page goes back to the one that started it, which asks what becomes of the trial.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';

import { changeTrial, isInsideTrial, TRIAL_CHANGE_FAILED } from '../../lib/trial';

export function TrialLine() {
  const client = useQueryClient();
  const end = useMutation({
    mutationFn: () => changeTrial(client, 'end'),
    onSuccess: (state) => { if (state.kind === 'inside' && state.parentUrl) window.location.assign(state.parentUrl); },
  });
  if (!isInsideTrial()) return null;
  // The page stays for a moment after the answer, until the other one is there.
  const ending = end.isPending || end.isSuccess;
  return (
    <div data-testid="trial-line" className="flex shrink-0 flex-wrap items-center justify-center gap-x-3 gap-y-0.5 border-b border-border px-3.5 py-1.5 text-[13px] text-muted-foreground">
      <p role="status">{ending ? 'Your trial ends…' : 'This is a trial. Your own Overdeck is not touched.'}</p>
      {!ending && (
        <button
          type="button"
          onClick={() => end.mutate()}
          className="rounded-[var(--radius-sm)] text-foreground underline underline-offset-4 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          End the trial
        </button>
      )}
      {end.isError && <p role="alert" className="text-destructive">{end.error.message || TRIAL_CHANGE_FAILED}</p>}
    </div>
  );
}
