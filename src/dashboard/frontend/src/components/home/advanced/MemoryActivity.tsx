/**
 * PAN-6033 (FR-14, FR-15) — Advanced Home's Memory activity: the action
 * observations the Activity Feed showed, newest first, each with its
 * narrative, files and tags in a disclosure. The Feature registry moved to
 * the Knowledge page; this section shows its size and links there.
 */
import { useQuery } from '@tanstack/react-query';
import type { MemoryObservation } from '@overdeck/contracts';
import { ActionStatusChip } from '../../ActionStatusChip';
import { formatRelativeTime } from '../../../lib/formatRelativeTime';
import { IssueOpener } from '../../issue-link/IssueOpener';
import { FEATURE_REGISTRY_QUERY_KEY, fetchFeatureRegistry } from '../../knowledge/FeatureRegistrySection';
import { HomeSection } from '../sheet/HomeSection';
import { ShowMore } from '../sheet/ShowMore';
import { ADVANCED_GROUP_LIMIT } from '../sheet/sheetLimits';
import { openPath } from './homeLinks';

export type ActionObservation = MemoryObservation & { actionStatus: string };

/** Every observation with an action status, newest first. */
export function selectActionObservations(observationsByIssueId: Record<string, MemoryObservation[]>): ActionObservation[] {
  return Object.values(observationsByIssueId)
    .flatMap((observations) => observations)
    .filter((observation): observation is ActionObservation => observation.actionStatus !== null)
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

function ObservationRow({ observation, now }: { observation: ActionObservation; now: Date }) {
  const hasDetails = !!observation.narrative || observation.files.length > 0 || observation.tags.length > 0;
  return (
    <div data-testid="home-memory-activity-row" className="list-row px-4 py-2.5 text-[13px]">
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

export function MemoryActivity({ observations, now }: { observations: ActionObservation[]; now: Date }) {
  const registryQuery = useQuery({
    queryKey: FEATURE_REGISTRY_QUERY_KEY,
    queryFn: fetchFeatureRegistry,
    staleTime: 30_000,
    retry: false,
  });
  const featureCount = registryQuery.data?.length;

  return (
    <div data-testid="home-memory-activity">
      <HomeSection title="Memory activity" count={observations.length > 0 ? observations.length : undefined}>
        {observations.length === 0 ? (
          <div className="px-4 py-3.5 text-[13px] text-muted-foreground">
            <p className="font-medium text-foreground">No actionable observations yet.</p>
            <p className="mt-1">Observations are extracted from running work agents — they appear here once an agent makes a change worth recording.</p>
          </div>
        ) : (
          <ShowMore rows={observations.map((o) => <ObservationRow key={o.id} observation={o} now={now} />)} limit={ADVANCED_GROUP_LIMIT} />
        )}
      </HomeSection>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 px-0.5 text-xs text-muted-foreground">
        {featureCount !== undefined && <span>{featureCount} feature{featureCount === 1 ? '' : 's'} in the registry</span>}
        <button type="button" onClick={() => openPath('/knowledge')} className="font-medium text-primary-ink hover:underline hover:underline-offset-[3px]">
          Feature registry
        </button>
      </div>
    </div>
  );
}
