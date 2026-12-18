/**
 * A shared project's access log (PAN-630 FR-2, D-12, D-29): what teammates did on this dashboard and every
 * refusal, newest first, behind a closed <details>; it loads only once opened. A mutation writes an intent line
 * (`pending`) before it acts and an outcome line after, joined by `requestId`; the list shows one row per request,
 * and an intent with no outcome line reads "outcome unknown" (for example after a crash between the two writes).
 */
import { useState } from 'react';
import { useTeamAudit, type TeamAuditLine } from './useDashboardAccess';

const MUTED = 'text-[11px] text-muted-foreground';

function actorText(line: TeamAuditLine): string {
  return line.actor.kind === 'member' ? line.actor.login : line.actor.kind;
}

function outcomeText(line: TeamAuditLine): string {
  const outcome = line.outcome === 'pending' ? 'outcome unknown' : line.outcome;
  return `${outcome}${line.reason ? ` (${line.reason})` : ''}`;
}

/** Newest first, one row per request: an intent line is dropped once its outcome line exists. */
function foldByRequest(entries: TeamAuditLine[]): TeamAuditLine[] {
  const settled = new Set(entries.filter((line) => line.requestId && line.outcome !== 'pending').map((line) => line.requestId));
  return entries.filter((line) => !(line.outcome === 'pending' && line.requestId && settled.has(line.requestId)));
}

export function TeamAuditList({ projectKey }: { projectKey: string }) {
  const [open, setOpen] = useState(false);
  const audit = useTeamAudit(projectKey, open);
  const rows = audit.data ? foldByRequest(audit.data.entries) : [];
  return (
    <details className="text-[11px]" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-muted-foreground">Access log</summary>
      <div className="mt-2">
        {audit.isPending && open && <span className={MUTED}>Loading the access log…</span>}
        {audit.error && <span role="alert" className="text-destructive">{audit.error.message}</span>}
        {audit.data && rows.length === 0 && <span className={MUTED}>No teammate has used this dashboard yet.</span>}
        {rows.length > 0 && (
          <ol className="flex flex-col gap-1">
            {rows.map((line) => (
              <li key={line.seq} className="flex flex-wrap gap-x-2">
                <time className="text-muted-foreground" dateTime={line.at}>{new Date(line.at).toLocaleString()}</time>
                <span className="text-foreground">{actorText(line)}</span>
                <span className="text-foreground">{line.action}</span>
                <span className="text-muted-foreground">{outcomeText(line)}</span>
                <span className="text-muted-foreground">#{line.seq}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </details>
  );
}
