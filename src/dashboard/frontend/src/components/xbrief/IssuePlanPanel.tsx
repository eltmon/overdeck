/**
 * An issue's plan inside a tab or a pane (PAN-7198): the document viewer, read-only,
 * or the reason why there is no plan. The full-screen button opens the same plan for
 * editing, and this panel then shows the edits.
 */
import { lazy, Suspense } from 'react';
import { useDashboardStore, useDerivedIssueState } from '../../lib/store';
import { useWorkspacePlanFileQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { IssueViewFullscreenButton } from '../issue-view/IssueView';
import { LoadingBoundary } from '../primitives/LoadingBoundary';
import { IssueNoPlan } from './IssueNoPlan';
import { issueDraftKey, usePlanDrafts } from './planDrafts';
import { ReadFromLine } from './ReadFromLine';

const IssuePlanDocument = lazy(() => import('./IssuePlanDocument'));

const BUTTON = 'rounded border border-border bg-card px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground';

function Loading() {
  return (
    <div className="text-[12px] text-muted-foreground">
      <LoadingBoundary label="The plan"><span>Loading plan…</span></LoadingBoundary>
    </div>
  );
}

export function IssuePlanPanel({ issueId, initialPage }: { issueId: string; initialPage: 'plan' | 'map' }) {
  const openXbriefViewer = useDashboardStore((state) => state.openXbriefViewer);
  const live = useDerivedIssueState(issueId)?.agentLive === true;
  const { data: plan, isLoading, isError } = useWorkspacePlanFileQuery(issueId, { live });
  const draftKey = issueDraftKey(issueId);
  const draft = usePlanDrafts((state) => state.drafts[draftKey]);

  if (isLoading) return <Loading />;
  // A failed refresh keeps the plan that is on the page.
  if (isError && !plan) return <div className="text-[12px] text-destructive-foreground">Failed to load plan.</div>;
  if (!plan) return <IssueNoPlan issueId={issueId} />;
  return (
    <div className="flex flex-1 flex-col gap-[8px]" data-testid="issue-plan-panel">
      <div className="flex shrink-0 flex-wrap items-center gap-[8px]">
        {draft && !draft.copy ? (
          <>
            <span className="text-[12px] text-warning-foreground">This plan has edits that are not saved to its file.</span>
            <button type="button" className={BUTTON} onClick={() => usePlanDrafts.getState().drop(draftKey)}>Discard edits</button>
          </>
        ) : <ReadFromLine readFrom={plan.readFrom} />}
        <IssueViewFullscreenButton
          ariaLabel="Expand xBRIEF full screen"
          onClick={() => openXbriefViewer(issueId)}
          className={`ml-auto ${BUTTON}`}
        />
      </div>
      {/* The absolute box gives the viewer a definite height, whatever the tab around it does: at least 480 px inside the border. */}
      <div className="relative min-h-[482px] flex-1 overflow-hidden rounded border border-border">
        <div className="absolute inset-0">
          <Suspense fallback={<Loading />}>
            <IssuePlanDocument key={issueId} issueId={issueId} plan={plan} mode="read" initialPage={initialPage} />
          </Suspense>
        </div>
      </div>
    </div>
  );
}
