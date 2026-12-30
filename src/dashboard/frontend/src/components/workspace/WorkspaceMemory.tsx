/** What Overdeck remembers about one workspace: its status, the next steps and the observations. */
import { useQuery } from '@tanstack/react-query';

interface WorkspaceMemoryStatus {
  headline: string;
  summary: string;
  phase: string;
  /** Synthesis confidence, surfaced beside the phase in the Memory header (PAN-3286 FR-12). */
  confidence?: number;
  nextSteps: string[];
}

interface WorkspaceMemoryObservation {
  id: string;
  timestamp: string;
  summary: string;
  actionStatus: string | null;
}

interface WorkspaceMemoryResponse {
  headline: string | null;
  status: WorkspaceMemoryStatus | null;
  observations: WorkspaceMemoryObservation[];
}

export function WorkspaceMemory({ workspaceId }: { workspaceId: string }) {
  const { data: memory, errorUpdateCount } = useQuery({
    queryKey: ['workspace-registry', workspaceId, 'memory'],
    queryFn: async (): Promise<WorkspaceMemoryResponse | null> => {
      const res = await fetch(`/api/workspace-registry/${workspaceId}/memory`);
      if (!res.ok) return null;
      return res.json() as Promise<WorkspaceMemoryResponse>;
    },
    refetchInterval: 15000,
    // The next poll is the next try.
    retry: false,
  });
  const failed = memory === null || (memory === undefined && errorUpdateCount > 0);

  return (
    <div data-testid="workspace-memory">
      {/* PAN-3286 FR-12: the memory-synthesized phase and its confidence sit
          in the section header, so the panel says what this workspace is
          doing before you read the headline. */}
      <p className="text-[10px] font-medium uppercase tracking-widest text-muted-foreground mb-2">
        Memory
        {memory?.status && (
          <span className="ml-2 normal-case tracking-normal text-muted-foreground/70" data-testid="workspace-view-memory-phase">
            {memory.status.phase}
            {typeof memory.status.confidence === 'number' && ` · confidence ${memory.status.confidence}`}
          </span>
        )}
      </p>
      {failed ? (
        <p className="text-xs text-muted-foreground" data-testid="workspace-view-memory-failed">Could not read the notes.</p>
      ) : (
        <>
          {memory?.status ? (
            <div className="space-y-2" data-testid="workspace-view-memory-status">
              <p className="text-sm text-foreground">{memory.status.headline}</p>
              <p className="text-xs text-muted-foreground">{memory.status.summary}</p>
              {memory.status.nextSteps.length > 0 && (
                <ul className="text-xs text-muted-foreground list-disc pl-4">
                  {memory.status.nextSteps.map((step) => <li key={step}>{step}</li>)}
                </ul>
              )}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground/70">No memory status yet.</p>
          )}
          <p className="text-[10px] font-medium uppercase tracking-widest text-muted-foreground mt-4 mb-2">Observations</p>
          <ul className="space-y-2" data-testid="workspace-view-observation-timeline">
            {(memory?.observations ?? []).map((obs) => (
              <li key={obs.id} className="text-xs text-muted-foreground border-l-2 border-border pl-2">
                <span className="text-[10px] text-muted-foreground/70">{obs.timestamp}</span>
                <p className="text-foreground">{obs.actionStatus ?? obs.summary}</p>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
