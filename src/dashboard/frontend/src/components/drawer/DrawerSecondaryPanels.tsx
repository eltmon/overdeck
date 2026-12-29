import { useNow } from '../../hooks/useNow';
import { cn } from '../../lib/utils';
import { sameLocalDay } from '../activityFeed/feedText';
import { IssuePlanPanel } from '../xbrief/IssuePlanPanel';
import { useDashboardStore } from '../../lib/store';
import { useIssueData, type DrawerActivityPhase } from './useDrawerData';

const DOT_CLASSES = { work: 'bg-activity', review: 'bg-signal-review', ship: 'bg-warning', done: 'bg-success', info: 'bg-info' } satisfies Record<DrawerActivityPhase, string>;

export function DrawerActivityPanel({ issueId }: { issueId?: string | null }) {
  const drawerIssueId = useDashboardStore((state) => state.drawer.issueId);
  const { activityFull } = useIssueData(issueId ?? drawerIssueId);
  const now = useNow();
  return <div data-testid="drawer-tab-panel-activity">{activityFull.length === 0 ? <div className="rounded-[12px] border border-dashed border-border px-[12px] py-[18px] text-center text-[12px] text-muted-foreground">No activity yet.</div> : <div className="space-y-[12px]">{activityFull.map((item) => {
    const date = new Date(item.when);
    const when = !item.when ? 'just now' : Number.isNaN(date.getTime()) ? item.when : date.toLocaleString([], { ...(sameLocalDay(item.when, now) ? {} : { month: 'short', day: 'numeric' }), hour: '2-digit', minute: '2-digit' });
    return <div key={item.id} className="grid grid-cols-[14px_1fr] gap-[10px]" data-phase={item.phase}><span aria-hidden="true" className={cn('mt-[4px] h-[8px] w-[8px] rounded-full', DOT_CLASSES[item.phase])} /><div className="min-w-0"><div className="text-[12px] leading-[18px] text-foreground">{item.message}</div><div className="mt-[2px] font-mono text-[10px] leading-none text-muted-foreground">{when}</div></div></div>;
  })}</div>}</div>;
}

/** The Map view of the Plan tab. It opens on the dependency map, because the map leads there (PAN-7198). */
export function DrawerPlanPanel({ issueId }: { issueId: string }) {
  return <div data-testid="drawer-tab-panel-plan" className="flex flex-1 flex-col"><IssuePlanPanel issueId={issueId} initialPage="map" /></div>;
}
