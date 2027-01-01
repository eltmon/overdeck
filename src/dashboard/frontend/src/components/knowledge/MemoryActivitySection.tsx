/**
 * PAN-6033 (FR-14), PAN-8034 (D-10) — Memory activity on the page Knowledge: the
 * observations with an action, newest first, each with its narrative, files and
 * tags in a disclosure.
 */
import type { MemoryObservation } from '@overdeck/contracts';
import { ActionStatusChip } from '../ActionStatusChip';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { useDashboardStore } from '../../lib/store';
import { useSharedTick } from '../../lib/useSharedTick';
import { IssueOpener } from '../issue-link/IssueOpener';
import { ShowMore } from '../home/sheet/ShowMore';

/** Rows before "Show more". */
const LIMIT = 3;

type ActionObservation = MemoryObservation & { actionStatus: string };

/** Every observation with an action status, newest first. */
function selectActionObservations(observationsByIssueId: Record<string, MemoryObservation[]>): ActionObservation[] {
  return Object.values(observationsByIssueId)
    .flatMap((observations) => observations)
    .filter((observation): observation is ActionObservation => observation.actionStatus !== null)
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

function ObservationRow({ observation, now }: { observation: ActionObservation; now: Date }) {
  const hasDetails = !!observation.narrative || observation.files.length > 0 || observation.tags.length > 0;
  return (
    <div data-testid="memory-activity-row" className="list-row px-4 py-2.5 text-[13px]">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <ActionStatusChip status={observation.actionStatus} />
        <span className="min-w-0 flex-1 break-words font-medium text-foreground">{observation.summary}</span>
      </div>
      <div className="mt-0.5 text-xs text-muted-foreground">
        {observation.issueId && <IssueOpener issueId={observation.issueId} className="font-mono-ui text-[11px]" />}
        {' · '}
        <span className="font-mono-ui text-[11px]">{observation.workspaceId}</span>
        {' · '}
        <time dateTime={observation.timestamp}>{formatRelativeTime(observation.timestamp, now)}</time>
      </div>
      {hasDetails && (
        <details className="mt-1">
          <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">Details</summary>
          {observation.narrative ? <p className="mt-1.5 text-xs leading-5 text-body-foreground">{observation.narrative}</p> : null}
          {observation.files.length > 0 ? (
            <div className="mt-2 flex flex-wrap gap-1" aria-label="Files">
              {observation.files.map((file) => (
                <code key={file} className="max-w-full rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground [overflow-wrap:anywhere]">{file}</code>
              ))}
            </div>
          ) : null}
          {observation.tags.length > 0 ? (
            <p className="mt-1.5 text-[11px] text-muted-foreground" aria-label="Tags">{observation.tags.join(' · ')}</p>
          ) : null}
        </details>
      )}
    </div>
  );
}

export function MemoryActivitySection() {
  const observations = selectActionObservations(useDashboardStore((state) => state.observationsByIssueId) ?? {});
  const now = useSharedTick();

  return (
    <section className="rounded-lg bg-card p-6" aria-labelledby="memory-activity-title" data-testid="memory-activity-section">
      <h2 id="memory-activity-title" className="text-sm font-medium text-foreground">
        Memory activity
        {observations.length > 0 && <span className="ml-2 font-normal tabular-nums text-muted-foreground">{observations.length}</span>}
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">What the agents changed and noted while they worked, newest first.</p>
      <div className="mt-4 rounded-lg border border-border">
        {observations.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">Nothing yet. An entry appears here when an agent makes a change that is worth keeping.</p>
        ) : (
          <ShowMore rows={observations.map((o) => <ObservationRow key={o.id} observation={o} now={now} />)} limit={LIMIT} />
        )}
      </div>
    </section>
  );
}
