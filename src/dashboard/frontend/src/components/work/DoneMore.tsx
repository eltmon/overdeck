import { cn } from '../../lib/utils';
import { DONE_LIMIT, type WorkGroup } from '../../lib/work/workIssues';
import { setWorkFilter, useWorkFilters } from '../../lib/work/workRoute';

/** Under Done: shows the issues that its limit hides, or hides them again. Nothing when there are none. */
export function DoneMore({ group, className }: { group: WorkGroup; className?: string }) {
  const { doneAll } = useWorkFilters();
  if (group.id !== 'done' || (doneAll ? group.issues.length <= DONE_LIMIT : group.more === 0)) return null;
  return (
    <button
      type="button"
      data-testid="done-column-overflow-toggle"
      onClick={() => setWorkFilter({ filters: { doneAll: !doneAll } })}
      className={cn('w-full border-t border-border px-4 py-2 text-left text-[11px] text-muted-foreground transition-colors hover:text-foreground', className)}
    >
      {doneAll ? 'Show only the newest' : `${group.more} more in Done. Show all`}
    </button>
  );
}
