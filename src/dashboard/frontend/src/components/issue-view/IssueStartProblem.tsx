/**
 * PAN-8025: while the issue waits for a start, why the last one failed, what to do, and the report. It stands under the
 * title in the header of both shells, also after a reload.
 */
import { useStartIssue } from '../../lib/simple/useStartIssue';
import { StartProblemLine } from '../home/sheet/StartProblemLine';
import { useIssueActions } from '../IssueActionMenu/useIssueActions';
import { StartReport } from '../simple/StartReport';
import { waitsForStart } from './issueNextSteps';

export function IssueStartProblem({ issueId }: { issueId: string }) {
  const { phase } = useIssueActions(issueId);
  const { problem } = useStartIssue(issueId);
  if (!problem || !waitsForStart(phase)) return null;
  return (
    <div className="mb-[6px] flex flex-col gap-1">
      <StartProblemLine problem={problem} />
      <StartReport raw={problem.raw} />
    </div>
  );
}
