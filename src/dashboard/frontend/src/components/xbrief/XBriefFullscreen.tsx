/**
 * An issue's plan over the whole window, for editing a copy (PAN-7198). Opened from the
 * Plan tab, the Kanban card, the issue tree and the workspace page. The edits are a draft
 * that the Plan tab shows too, so closing never asks what to do with them.
 */
import { lazy, Suspense } from 'react';
import { useWorkspacePlanFileQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { useDashboardStore, useDerivedIssueState } from '../../lib/store';
import { Modal } from '../shared/Modal';
import { IssueNoPlan } from './IssueNoPlan';

const IssuePlanDocument = lazy(() => import('./IssuePlanDocument'));

function PlanEditor({ issueId, onClose }: { issueId: string; onClose: () => void }) {
  const live = useDerivedIssueState(issueId)?.agentLive === true;
  const { data: plan, isLoading, isError } = useWorkspacePlanFileQuery(issueId, { live });
  const loading = <p role="status" className="text-sm text-muted-foreground">Loading plan…</p>;
  if (plan) {
    return (
      <Suspense fallback={<Modal title={`${issueId} plan`} size="xl" onClose={onClose}>{loading}</Modal>}>
        <IssuePlanDocument issueId={issueId} plan={plan} mode="edit" initialPage="plan" onClose={onClose} />
      </Suspense>
    );
  }
  return (
    <Modal title={`${issueId} plan`} size="xl" onClose={onClose}>
      {isLoading ? loading
        : isError ? <p role="alert" className="text-sm text-destructive-foreground">Failed to load plan.</p>
          : <IssueNoPlan issueId={issueId} />}
    </Modal>
  );
}

export function XBriefFullscreen() {
  const issueId = useDashboardStore((state) => state.xbriefViewerIssueId);
  const close = useDashboardStore((state) => state.closeXbriefViewer);
  return issueId ? <PlanEditor key={issueId} issueId={issueId} onClose={close} /> : null;
}
