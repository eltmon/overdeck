/**
 * PAN-6327 · the issue header's next step (D-3), shared by both shells.
 *
 * It looks up the pipeline phase and, before pickup, the pickup status, asks
 * `issueNextSteps` for the header's buttons, and renders them through
 * `IssueActionMenu mode="next-step"`: at most one filled button and one
 * outlined alternative, then the "Actions" menu with every action. A planned
 * issue that waits for release gets a filled "Release for pickup" button. A
 * done or cancelled issue shows Reopen, outlined.
 *
 * PAN-8025: while the issue waits for a start, a start that failed says why and
 * what to do on its own line under the header's buttons, also after a reload.
 *
 * The pickup query shares its key with the header's Pickup chip, so the two
 * cost one request.
 */
import { useDerivedIssueState } from '../../lib/store';
import { useStartIssue } from '../../lib/simple/useStartIssue';
import { useSharedTick } from '../../lib/useSharedTick';
import { IssueActionMenu } from '../IssueActionMenu/IssueActionMenu';
import { useIssueActions } from '../IssueActionMenu/useIssueActions';
import { pickupStageFor, pickupStatus } from '../backlog/pickupStatus';
import { usePickupState } from '../backlog/usePickupState';
import { StartProblemLine } from '../home/sheet/StartProblemLine';
import { issueNextSteps, type NextStep } from './issueNextSteps';

const RELEASE_CLASS = 'inline-flex h-[28px] shrink-0 items-center gap-[6px] whitespace-nowrap rounded-[var(--radius)] bg-primary px-[10px] text-[12.5px] font-medium text-primary-foreground transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60';

export function IssueNextStep({ issueId }: { issueId: string }) {
  const actions = useIssueActions(issueId);
  const derived = useDerivedIssueState(issueId);
  const now = useSharedTick();
  const { problem } = useStartIssue(issueId);
  const stage = pickupStageFor(derived?.state);
  const pickup = usePickupState(issueId, stage === 'open');
  const key = stage === 'open' && pickup.loaded
    ? pickupStatus(pickup.facts, {
      stage,
      rank: pickup.rank,
      autoPickupBacklog: pickup.autoPickupBacklog,
      activeBookMember: pickup.activeBookMember,
    }).key
    : null;
  // The registry already says a closed issue's one next move is Reopen.
  const closed = actions.primary.length === 1 && actions.primary[0]?.action.key === 'reopen';
  // PAN-7425: an issue that may have a merged pull request is not offered a plan or a start.
  const startable = ['QUEUED_FOR_PLAN', 'PLANNED_IDLE'].includes(actions.phase);
  const unknown = (derived === undefined || derived.prUnknown === true) && startable;
  const steps: NextStep[] = closed
    ? [{ kind: 'action', key: 'reopen', style: 'outline' }]
    : unknown ? [] : issueNextSteps(actions.phase, key, derived?.closeOut, now.getTime());
  const release = steps.some((step) => step.kind === 'release') ? (
    <button
      type="button"
      data-testid="issue-next-release"
      disabled={pickup.busy}
      title="Let the Flywheel pick this issue up in its turn."
      onClick={() => void pickup.toggleLabel('released', true)}
      className={RELEASE_CLASS}
    >
      Release for pickup
    </button>
  ) : null;

  return (
    <>
      <IssueActionMenu issueId={issueId} mode="next-step" steps={steps} leading={release} className="flex items-center gap-[6px]" />
      {/* The header's meta row wraps, so the full width is a line of its own. */}
      {startable && problem && <div className="order-last basis-full"><StartProblemLine problem={problem} /></div>}
    </>
  );
}
