// PAN-6327 D-3: the top of an issue shows the next step or nothing. This pure
// table names, for a pipeline phase and (in PLANNED_IDLE) the pickup status,
// the candidates in order: at most one filled, the rest outlined. Every other
// action stays in the Actions menu. `bandSteps` puts what outranks the phase
// before it, and `IssueTopBand` renders the first enabled one.
import type { DerivedCloseOut } from '@overdeck/contracts';
import { closesByItself } from '../../lib/mergedWords';
import type { IssueActionKey, PipelinePhase } from '../../lib/issueActions';
import type { PickupStatusKey } from '../backlog/pickupStatus';

export type NextStep =
  | { kind: 'action'; key: IssueActionKey; style: 'fill' | 'outline' }
  | { kind: 'release'; style: 'fill' | 'outline' };

/** The pickup status of the issue; 'reading' until the server has answered, or has failed to. */
export type NextPickup = PickupStatusKey | 'reading' | null;

const fill = (key: IssueActionKey): NextStep => ({ kind: 'action', key, style: 'fill' });
const outline = (key: IssueActionKey): NextStep => ({ kind: 'action', key, style: 'outline' });

function plannedIdleSteps(pickup: NextPickup): NextStep[] {
  switch (pickup) {
    // PAN-8089: a filled Start work here would turn into Release for pickup when the answer comes.
    case 'reading': return [];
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

/** The candidates for a phase. At most one 'fill'. PAN-6327 D-3. */
export function issueNextSteps(phase: PipelinePhase, pickup: NextPickup, closeOut?: DerivedCloseOut, now?: number): NextStep[] {
  switch (phase) {
    case 'QUEUED_FOR_PLAN': return [fill('plan'), outline('startAgent')];
    case 'PLANNING': return [fill('donePlanning')];
    case 'PLANNED_IDLE': return plannedIdleSteps(pickup);
    case 'WORK_RUNNING': return [];
    // A question says nothing about the next step; the band asks with the phase the issue has without it (PAN-8089).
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
