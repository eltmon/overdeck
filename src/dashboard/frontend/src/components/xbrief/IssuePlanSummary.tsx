/** An issue's plan in one line on the workspace page, which is too low for the viewer (PAN-7198). */
import { useDashboardStore } from '../../lib/store';
import { useWorkspacePlanQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { PlanProgress } from './document/PlanProgress';
import { summarizePlan } from './document/readiness';

const PROGRESS = [
  'flex flex-wrap items-center gap-x-[16px] gap-y-[4px] text-[12px] text-muted-foreground [&_strong]:font-medium [&_strong]:text-foreground',
  '[&_[role=progressbar]]:h-[4px] [&_[role=progressbar]]:w-[160px] [&_[role=progressbar]]:overflow-hidden [&_[role=progressbar]]:rounded-sm [&_[role=progressbar]]:bg-muted',
  '[&_[role=progressbar]>div]:h-full [&_[role=progressbar]>div]:bg-success',
].join(' ');

export function IssuePlanSummary({ issueId }: { issueId: string }) {
  const openXbriefViewer = useDashboardStore((state) => state.openXbriefViewer);
  const { data, isLoading, isError } = useWorkspacePlanQuery(issueId);
  if (!data?.plan) {
    return (
      <p data-testid="issue-plan-summary" className="text-[12px] text-muted-foreground">
        {isLoading ? 'Loading plan…' : isError ? 'Failed to load plan.' : 'This issue has no plan.'}
      </p>
    );
  }
  return (
    <div data-testid="issue-plan-summary" className="space-y-[6px]">
      <div className="flex items-center gap-[12px]">
        <h3 className="min-w-0 flex-1 truncate text-[13px] font-semibold text-foreground" title={data.plan.title}>{data.plan.title}</h3>
        <button
          type="button"
          className="shrink-0 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
          onClick={() => openXbriefViewer(issueId)}
        >
          Open plan
        </button>
      </div>
      <PlanProgress className={PROGRESS} summary={summarizePlan(data, (item) => item.status)} />
    </div>
  );
}
