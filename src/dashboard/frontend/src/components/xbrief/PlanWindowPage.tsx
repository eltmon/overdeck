/** The page of a plan window with no dashboard tab: /popout/pane?plan=<target> (PAN-7200). */
import { useEffect, type ReactNode } from 'react';
import { Toaster } from 'sonner';
import { useWorkspacePlanFileQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { NewBuildBanner } from '../NewBuildBanner';
import IssuePlanDocument from './IssuePlanDocument';
import type { PlanTarget } from './planWindow';
import XBriefFile from './XBriefFile';

function Message({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

/** An issue's plan: the live one to read, or a copy to edit. Both follow the plan while the window is open. */
function IssuePlan({ issue, view }: { issue: string; view: 'live' | 'copy' }) {
  // This window has no live agent state, so it refreshes at the pace of a working agent.
  const { data: plan, isLoading } = useWorkspacePlanFileQuery(issue, { live: true });
  if (isLoading) return <Message>Loading plan…</Message>;
  if (plan === null) return <Message>This issue has no plan.</Message>;
  if (!plan) return <Message>Failed to load the plan.</Message>;
  return <IssuePlanDocument inWindow issueId={issue} plan={plan} mode={view === 'live' ? 'read' : 'edit'} initialPage="plan" />;
}

function PlanWindowBody({ target }: { target: PlanTarget | null }) {
  if (!target) return <Message>This plan link is not valid.</Message>;
  if ('file' in target) return <XBriefFile inWindow target={{ path: target.file }} onClose={() => window.close()} />;
  return <IssuePlan issue={target.issue} view={target.view} />;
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
