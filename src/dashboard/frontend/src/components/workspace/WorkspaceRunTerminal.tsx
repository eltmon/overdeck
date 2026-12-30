/**
 * The terminal of the workspace's run command (PAN-3331); nothing while no run
 * session is known. Each run that somebody asks for, also one that was live
 * already, scrolls it into view (PAN-8030). Opening the page does not.
 */
import { useEffect, useRef } from 'react';

import { XTerminal } from '../XTerminal';
import { subscribeRunSessions, takeRunToShow, useRunSession } from './WorkspaceActionBand';

export function WorkspaceRunTerminal({ workspaceId }: { workspaceId: string }) {
  const runSessionName = useRunSession(workspaceId);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const show = () => {
      if (box.current && takeRunToShow(workspaceId)) box.current.scrollIntoView({ block: 'nearest' });
    };
    show();
    return subscribeRunSessions(show);
  }, [workspaceId, runSessionName]);

  if (!runSessionName) return null;
  return (
    <div ref={box} className="flex-1 min-h-0 flex flex-col border-t border-border first:border-t-0" data-testid="workspace-view-run-terminal">
      <span className="text-[10px] font-medium uppercase tracking-widest text-muted-foreground px-3 py-1 shrink-0">
        Run
      </span>
      <div className="flex-1 min-h-0">
        <XTerminal sessionName={runSessionName} embedded />
      </div>
    </div>
  );
}
