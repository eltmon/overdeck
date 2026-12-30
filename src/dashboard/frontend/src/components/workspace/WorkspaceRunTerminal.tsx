/** The terminal of the workspace's run command (PAN-3331); nothing while no run session is known. */
import { XTerminal } from '../XTerminal';
import { useRunSession } from './WorkspaceActionBand';

export function WorkspaceRunTerminal({ workspaceId }: { workspaceId: string }) {
  const runSessionName = useRunSession(workspaceId);
  if (!runSessionName) return null;
  return (
    <div className="flex-1 min-h-0 flex flex-col border-t border-border first:border-t-0" data-testid="workspace-view-run-terminal">
      <span className="text-[10px] font-medium uppercase tracking-widest text-muted-foreground px-3 py-1 shrink-0">
        Run
      </span>
      <div className="flex-1 min-h-0">
        <XTerminal sessionName={runSessionName} embedded />
      </div>
    </div>
  );
}
