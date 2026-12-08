import { useDerivedIssueState } from '../../lib/store';
import { LoadingBoundary } from '../primitives/LoadingBoundary';
import { PickupGateStrip } from './PickupGateStrip';
import { PickupPanel } from './PickupPanel';
import { pickupStageFor, type PickupStage } from './pickupStatus';
import { usePickupState } from './usePickupState';

// PAN-2059 / PAN-6327: the one exported entry point for the pickup controls of
// ONE issue, shared by the issue header, the Overview tab and the backlog side
// panel so the surfaces can never drift. The split (PAN-6327):
//   - pickupStatus.ts  — the one status function and the stage mapping
//   - usePickupState.ts — the query (/api/backlog/issue-state) and the mutations
//   - PickupPanel.tsx   — the full controls ('full' variant, and the popover body)
// This file picks the stage, handles loading and errors, and renders the variant.

// PAN-6327: the stage mapping lives with the pickup status function.
export { pickupStageFor, type PickupStage } from './pickupStatus';

export interface PipelineState {
  ready: boolean; planned: boolean; parked: boolean; vetoed: boolean;
  blocksMain: boolean; inPipeline: boolean; released: boolean; objection: boolean;
  gate: 'auto' | 'promote' | 'vetoed';
}

export function PickupGateControls({ issueId, onOpenIssueBrowser, onReadPlan, variant = 'full', stage: stageProp, host = 'issue' }: {
  issueId: string;
  /** Optional: open the issue (e.g. on GitHub) to read the full objection write-up. */
  onOpenIssueBrowser?: (issueId: string) => void;
  /** Optional: open the plan (the issue view switches to its Plan tab). */
  onReadPlan?: () => void;
  /** 'full': the panel. 'strip': the header control with the panel in a popover. */
  variant?: 'full' | 'strip';
  /** Omitted: `pickupStageFor(useDerivedIssueState(issueId)?.state)` (D-14). */
  stage?: PickupStage;
  host?: 'issue' | 'backlog';
}) {
  const derived = useDerivedIssueState(issueId);
  const stage = stageProp ?? pickupStageFor(derived?.state);
  const pickup = usePickupState(issueId, !(variant === 'strip' && stage === 'finished'));

  if (variant === 'strip' && stage === 'finished') return null;
  if (pickup.isLoading) {
    return variant === 'strip' ? null : (
      <LoadingBoundary label="Pickup state" timeoutMs={8000}>
        <div className="text-[12px] text-muted-foreground">Loading pickup state…</div>
      </LoadingBoundary>
    );
  }
  if (pickup.error || !pickup.loaded) {
    const failure = <div className="text-[12px] text-destructive-foreground">{pickup.error ? String(pickup.error) : 'No pickup state'}</div>;
    return variant === 'strip' ? <PickupGateStrip unavailable>{failure}</PickupGateStrip> : failure;
  }

  const panel = (
    <PickupPanel
      issueId={issueId}
      pickup={pickup}
      stage={stage}
      host={variant === 'strip' ? 'issue' : host}
      onReadPlan={onReadPlan}
      onOpenIssueBrowser={onOpenIssueBrowser}
    />
  );
  if (variant === 'full') return panel;

  const { facts } = pickup;
  return (
    <PickupGateStrip
      ready={facts.ready} blocksMain={facts.blocksMain} parked={facts.parked}
      planned={facts.planned} released={facts.released} objection={facts.objection}
      busy={pickup.busy} stage={stage === 'picked-up' ? 'picked-up' : 'open'}
      onToggle={(field, value) => void pickup.toggleLabel(field, value)}
      onRelease={() => void pickup.toggleLabel('released', true)}
      onRecall={() => void pickup.toggleLabel('released', false)}
    >
      {panel}
    </PickupGateStrip>
  );
}
