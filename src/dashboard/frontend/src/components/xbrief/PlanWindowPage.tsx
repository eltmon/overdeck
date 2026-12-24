/** The page of a plan window with no dashboard tab: /popout/pane?plan=<target> (PAN-7200). */
import { useEffect } from 'react';
import { Toaster } from 'sonner';
import { NewBuildBanner } from '../NewBuildBanner';
import DashboardDocument from './document/DashboardDocument';
import XBriefFile from './XBriefFile';
import type { PlanTarget } from './planWindow';

export default function PlanWindowPage({ target }: { target: PlanTarget | null }) {
  const name = !target ? 'Plan' : 'file' in target ? target.file.split(/[\\/]/).pop() || target.file : target.issue;
  useEffect(() => {
    document.title = `${name} — Overdeck`;
  }, [name]);
  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background" data-testid="plan-window">
      <NewBuildBanner />
      <div className="min-h-0 flex-1">
        {target && 'file' in target ? (
          <XBriefFile inWindow target={{ path: target.file }} onClose={() => window.close()} />
        ) : target?.view === 'copy' ? (
          <DashboardDocument issueId={target.issue} />
        ) : (
          <div className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
            This plan link is not valid.
          </div>
        )}
      </div>
      <Toaster />
    </div>
  );
}
