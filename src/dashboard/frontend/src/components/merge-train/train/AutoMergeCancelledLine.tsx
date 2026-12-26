/**
 * PAN-7352: the line on a car or strike whose auto-merge was cancelled. The PR
 * then waits for a person, so the closed row names who stopped it and offers to
 * schedule it again. `canSchedule` is false where the server would refuse.
 */
import { useMutation } from '@tanstack/react-query';
import { toast } from 'sonner';
import { postJson } from '../mergeTrainApi';
import type { AutoMergeCancelled } from './boardTypes';
import { SCHEDULE_AGAIN_LABEL, autoMergeCancelledLine, formatAgo } from './trainCopy';
import { useInvalidateBoard, useNow } from './useMergeTrainBoard';

export function AutoMergeCancelledLine({ issueId, kind, cancelled, canSchedule }: {
  issueId: string;
  kind: 'feature' | 'strike';
  cancelled: AutoMergeCancelled;
  canSchedule: boolean;
}) {
  const invalidate = useInvalidateBoard();
  const now = useNow(60_000, cancelled.at !== null);
  const schedule = useMutation({
    mutationFn: () => postJson('/api/merge-train/auto-merge/schedule', { issueId, kind }),
    onSuccess: () => { toast.success(`Scheduled the merge of ${issueId} again`); invalidate(); },
    onError: (err) => toast.error(err instanceof Error ? err.message : 'Scheduling failed'),
  });
  return (
    <div
      data-testid={`auto-merge-cancelled-${issueId}`}
      className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-border px-3 py-1.5 text-[11px] text-muted-foreground"
    >
      <span>
        {autoMergeCancelledLine(cancelled.by)}
        {cancelled.at && ` · ${formatAgo(cancelled.at, now)}`}
      </span>
      {canSchedule && (
        <button
          type="button"
          className="shrink-0 rounded-md border border-border bg-background px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-accent disabled:opacity-50"
          disabled={schedule.isPending}
          onClick={() => schedule.mutate()}
          data-testid={`auto-merge-reschedule-${issueId}`}
        >
          {schedule.isPending ? 'Scheduling…' : SCHEDULE_AGAIN_LABEL}
        </button>
      )}
    </div>
  );
}
