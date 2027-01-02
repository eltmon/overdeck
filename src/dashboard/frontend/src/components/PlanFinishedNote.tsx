import { CheckCircle2 } from 'lucide-react';

/** PAN-8473: the line above the plan window's footer once the planner has handed its plan in. */
export function PlanFinishedNote() {
  return (
    <div role="status" className="flex items-center gap-2 border-t border-border badge-bg-success px-4 py-2 text-sm text-success-foreground">
      <CheckCircle2 className="h-4 w-4 shrink-0" />
      <span className="min-w-0">Planning is finished. The plan is saved with the issue.</span>
    </div>
  );
}
