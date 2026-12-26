/**
 * XBriefTab: the issue's plan in the Stage plan pane. `IssuePlanPanel` owns the read, the
 * viewer and what shows when there is no plan (PAN-7198).
 */
import { IssuePlanPanel } from '../../xbrief/IssuePlanPanel';

export function XBriefTab({ issueId }: { issueId: string }) {
  return (
    <div data-testid="xbrief-tab" className="flex min-h-full flex-col p-4">
      <IssuePlanPanel issueId={issueId} initialPage="plan" />
    </div>
  );
}
