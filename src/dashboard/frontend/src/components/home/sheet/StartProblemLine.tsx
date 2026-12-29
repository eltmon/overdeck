/** PAN-7978: why the start of a Home row failed and what to do. The raw text is its tooltip; the issue page shows it in full. */
import { SIMPLE_STRINGS } from '../../../lib/simple/strings';
import type { StartIssueProblem } from '../../../lib/simple/useStartIssue';

export function StartProblemLine({ problem }: { problem: StartIssueProblem | null }) {
  if (!problem) return null;
  return (
    <div role="alert" title={problem.raw ?? undefined} className="mt-0.5 break-words text-xs text-muted-foreground">
      <span className="text-state-stuck">{SIMPLE_STRINGS.home.startFailed}:</span> {problem.text} {problem.todo}
    </div>
  );
}
