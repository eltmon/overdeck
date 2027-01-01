/**
 * What an external A2A agent answered, in place of a transcript (PAN-8205).
 *
 * The answer is somebody else's data, so it is plain text here: no markdown, no
 * link that opens and no picture that loads. Its files are downloads.
 */
import { useQuery } from '@tanstack/react-query';
import type { DirectoryEntry } from '@overdeck/contracts';

import { formatSize } from '../../explorer/viewers/shared/formatSize';

interface WorkerAnswer {
  reports: Array<{ seq: number; body: string; files?: Array<{ name: string; mediaType: string; bytes: number }> }>;
  lastAssistantMessage: string | null;
}

async function fetchAnswer(id: string): Promise<WorkerAnswer> {
  const response = await fetch(`/api/workers/${encodeURIComponent(id)}/status`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json() as Promise<WorkerAnswer>;
}

export function DelegationReport({ entry }: { entry: DirectoryEntry }) {
  const outcome = entry.delegation?.outcome ?? null;
  const answer = useQuery({ queryKey: ['worker-answer', entry.id, outcome], queryFn: () => fetchAnswer(entry.id), enabled: outcome !== null });
  const report = answer.data?.reports.at(-1);

  return (
    <div data-component="delegation-report" className="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-[13px] text-foreground">
      {outcome === null ? (
        <p className="text-muted-foreground">No reply yet. Overdeck asks until ten minutes are over.</p>
      ) : answer.isPending ? (
        <p className="text-muted-foreground">Loading the report…</p>
      ) : answer.isError ? (
        <div role="alert">
          <p>The report could not be loaded.</p>
          <button type="button" onClick={() => void answer.refetch()} className="mt-1 text-[12px] font-medium text-primary hover:underline">Try again</button>
        </div>
      ) : (
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{report?.body ?? answer.data.lastAssistantMessage ?? 'There is no report.'}</p>
      )}
      {report?.files && report.files.length > 0 && (
        <section aria-label="Files" className="mt-4 border-t border-border pt-3">
          <h3 className="text-[12px] font-medium">Files</h3>
          <ul>
            {report.files.map(({ name, bytes }) => (
              <li key={name} className="py-1">
                <a
                  href={`/api/workers/${encodeURIComponent(entry.id)}/files/${encodeURIComponent(name)}`}
                  download={name}
                  className="text-primary [overflow-wrap:anywhere] hover:underline"
                >
                  {name}
                </a>
                <span className="ml-2 font-mono-ui text-[11px] tabular-nums text-muted-foreground">{formatSize(bytes)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
