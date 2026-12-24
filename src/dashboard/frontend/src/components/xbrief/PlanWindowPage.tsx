/** The page of a plan window with no dashboard tab: /popout/pane?plan=<target> (PAN-7200). */
import { useEffect, type ReactNode } from 'react';
import { Toaster } from 'sonner';
import { validate } from '../../../../../../packages/xbrief/model.mjs';
import { useWorkspacePlanQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { NewBuildBanner } from '../NewBuildBanner';
import DashboardDocument from './document/DashboardDocument';
import { DocumentViewer } from './document/DocumentViewer.jsx';
import { PlanFrame } from './document/PlanFrame';
import { livePlan, windowPlace, type PlanTarget } from './planWindow';
import type { XBriefDocument } from './types';
import XBriefFile from './XBriefFile';

function Message({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

// At module level, so the query keeps the result's identity while the plan does not change.
const selectLivePlan = (doc: XBriefDocument | null) => (doc ? livePlan(doc) : null);

/** Why the viewer cannot show the plan, or null. The viewer itself would crash on such a plan. */
function invalidReason(doc: XBriefDocument): string | null {
  try {
    validate(doc);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** An issue's plan with live item statuses, read only. The query refetches, and the viewer follows it. */
function LivePlan({ issue }: { issue: string }) {
  const { data, isLoading } = useWorkspacePlanQuery(issue, { select: selectLivePlan });
  if (isLoading) return <Message>Loading plan…</Message>;
  if (data === null) return <Message>This issue has no plan.</Message>;
  if (!data) return <Message>Failed to load the plan.</Message>;
  const reason = invalidReason(data);
  if (reason) return <Message>This plan can’t be shown: {reason}</Message>;
  return (
    <PlanFrame label={`${issue} xBRIEF viewer`}>
      <DocumentViewer
        readOnly
        initial={data}
        place={windowPlace()}
        filename={`${issue.toLowerCase()}.xbrief.json`}
        modeLabel="Read only · live plan"
      />
    </PlanFrame>
  );
}

function PlanWindowBody({ target }: { target: PlanTarget | null }) {
  if (!target) return <Message>This plan link is not valid.</Message>;
  if ('file' in target) return <XBriefFile inWindow target={{ path: target.file }} onClose={() => window.close()} />;
  return target.view === 'copy' ? <DashboardDocument issueId={target.issue} /> : <LivePlan issue={target.issue} />;
}

export default function PlanWindowPage({ target }: { target: PlanTarget | null }) {
  const name = !target ? 'Plan' : 'file' in target ? target.file.split(/[\\/]/).pop() || target.file : target.issue;
  useEffect(() => {
    document.title = `${name} — Overdeck`;
  }, [name]);
  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background" data-testid="plan-window">
      <NewBuildBanner />
      <div className="min-h-0 flex-1">
        <PlanWindowBody target={target} />
      </div>
      <Toaster />
    </div>
  );
}
