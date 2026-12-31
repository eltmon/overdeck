/**
 * "Flywheel" in Work (PAN-8035): the seven steps with the cards that the Flywheel page showed. They
 * come from the server's status of the Flywheel, not from the issue store, because most of them are
 * merges of today or issues that the store does not have. Only the project and the search filter them.
 */
import { useQuery } from '@tanstack/react-query';

import { useFlywheelStatus } from '../../lib/flywheelApi';
import { NO_READ_ON_MOUNT_AFTER_FAILURE } from '../../lib/readAgain';
import { fetchRegisteredProjects } from '../../lib/registeredProjects';
import { useSharedTick } from '../../lib/useSharedTick';
import { matchesWorkQuery } from '../../lib/work/workRoute';
import { FlywheelLaneBoard } from '../flywheel/FlywheelLaneBoard';
import type { WorkLayout } from './WorkFilterBar';

const NOTE = 'px-[22px] py-4 text-[13px] text-muted-foreground';
const CANNOT_READ = 'Overdeck could not read the Flywheel. It asks again in 30 seconds.';

export function FlywheelSteps({ layout, project, query, onOpenIssue }: {
  layout: WorkLayout;
  project: string | null;
  query: string;
  onOpenIssue?: (issueId: string) => void;
}) {
  const { data: status, isError, errorUpdateCount } = useFlywheelStatus({ pauseOnFailure: true });
  const { data: projects, errorUpdateCount: projectFailures } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, ...NO_READ_ON_MOUNT_AFTER_FAILURE });
  const nowMs = useSharedTick().getTime();

  const projectsPending = project !== null && !projects && projectFailures === 0;
  if (!status || projectsPending) return <p role="status" className={NOTE}>{!status && errorUpdateCount > 0 ? CANNOT_READ : 'Loading the steps of the Flywheel…'}</p>;

  const nameOf = (key: string) => projects?.find((one) => one.key === key)?.name || key;
  // Without the list of projects nobody knows whose steps these are, so they show.
  const own = projects?.find((one) => one.path === status.projectRoot)?.key;
  if (project && projects && own !== project) {
    const ownName = own ? nameOf(own) : status.projectRoot.split('/').filter(Boolean).at(-1);
    return <p role="status" className={NOTE}>The Flywheel works on {ownName}. It has no issue of {nameOf(project)}.</p>;
  }

  const inFlight = status.inFlight.filter((row) => matchesWorkQuery([row.issueId, row.title, row.pr && `PR #${row.pr.number}`], query));
  const merges = (status.shipped?.merges ?? []).filter((merge) => matchesWorkQuery([merge.issueId, merge.title ?? merge.subject, merge.prNumber === null ? 'merge batch' : `PR #${merge.prNumber}`], query));
  const nothingFits = query.trim() !== '' && inFlight.length + merges.length === 0;

  return (
    <div data-testid="work-flywheel-steps" className="h-full w-full overflow-auto">
      {isError && <p role="status" className={NOTE}>{CANNOT_READ}</p>}
      {nothingFits ? <p role="status" className={NOTE}>No step of the Flywheel matches “{query.trim()}”.</p> : (
        <div className="p-6">
          <FlywheelLaneBoard layout={layout} status={{ inFlight, shipped: { merges, events: [] } }} nowMs={nowMs} onNavigateIssue={onOpenIssue} />
        </div>
      )}
    </div>
  );
}
