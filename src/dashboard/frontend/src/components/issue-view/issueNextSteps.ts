// PAN-6327 D-3: the issue header shows the next step or nothing. This pure
// table names, for a pipeline phase and (in PLANNED_IDLE) the pickup status,
// the header's buttons in order: at most one filled, the rest outlined. Every
// other action stays in the Actions menu. `IssueNextStep` renders the result,
// skipping any action whose registry view is not enabled; a done or cancelled
// issue (Reopen) is handled there, not here.
import type { DerivedCloseOut } from '@overdeck/contracts';
import { closesByItself } from '../../lib/mergedWords';
import type { IssueActionKey, PipelinePhase } from '../../lib/issueActions';
import type { PickupStatusKey } from '../backlog/pickupStatus';

export type NextStep =
  | { kind: 'action'; key: IssueActionKey; style: 'fill' | 'outline' }
  | { kind: 'release'; style: 'fill' };

const fill = (key: IssueActionKey): NextStep => ({ kind: 'action', key, style: 'fill' });
const outline = (key: IssueActionKey): NextStep => ({ kind: 'action', key, style: 'outline' });

function plannedIdleSteps(pickup: PickupStatusKey | null): NextStep[] {
  switch (pickup) {
    case 'needsrelease': return [{ kind: 'release', style: 'fill' }, outline('startAgent')];
    case 'pickable': return [outline('startAgent')];
    case 'parked':
    case 'vetoed':
    case 'objection': return [];
    default: return [fill('startAgent')];
  }
}

/** No agent works on the issue yet, so its next step is a plan or a start. */
export const waitsForStart = (phase: PipelinePhase) => phase === 'QUEUED_FOR_PLAN' || phase === 'PLANNED_IDLE';

/** The header's buttons for a phase. At most one 'fill'. PAN-6327 D-3. */
export function issueNextSteps(phase: PipelinePhase, pickup: PickupStatusKey | null, closeOut?: DerivedCloseOut, now?: number): NextStep[] {
  switch (phase) {
    case 'QUEUED_FOR_PLAN': return [fill('plan'), outline('startAgent')];
    case 'PLANNING': return [fill('donePlanning')];
    case 'PLANNED_IDLE': return plannedIdleSteps(pickup);
    case 'WORK_RUNNING': return [];
    // The needs-you banner under the header is the next step.
    case 'INPUT': return [];
    case 'REVIEW_RUNNING': return [outline('viewPr')];
    case 'CHANGES_REQUESTED': return [fill('resumeSession'), outline('restartAgent')];
    case 'STUCK': return [fill('restartAgent')];
    case 'READY_TO_MERGE': return [fill('merge'), outline('viewPr')];
    // PAN-7452: no button for what Overdeck does by itself.
    case 'MERGED': return closesByItself(closeOut, now) ? [] : [outline('closeOut')];
    // A phase this table does not know shows nothing; the Actions menu still has every action.
    default: return [];
  }
}
