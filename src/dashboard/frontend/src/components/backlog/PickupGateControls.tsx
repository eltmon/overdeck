import { useDerivedIssueState } from '../../lib/store';
import { LoadingBoundary } from '../primitives/LoadingBoundary';
import { PickupChip } from './PickupChip';
import { PickupPanel } from './PickupPanel';
import { pickupStageFor, type PickupStage } from './pickupStatus';
import { usePickupState } from './usePickupState';

// PAN-2059 / PAN-6327: the one exported entry point for the pickup controls of
// ONE issue, shared by the issue header, the Overview tab and the backlog side
// panel so the surfaces can never drift. The split (PAN-6327):
//   - pickupStatus.ts  — the one status function and the stage mapping
//   - usePickupState.ts — the query (/api/backlog/issue-state) and the mutations
//   - PickupPanel.tsx   — the full controls ('full' variant, and the popover body)
//   - PickupChip.tsx    — the issue header's chip ('strip' variant)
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
  /** 'full': the panel. 'strip': the header chip with the panel in a popover (D-5). */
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
  if (variant === 'strip') {
    // `finished` returned above, so the chip's stage is open or picked-up.
    const chipStage = stage === 'picked-up' ? 'picked-up' : 'open';
    return (
      <PickupChip
        issueId={issueId}
        pickup={pickup}
        stage={chipStage}
        unavailable={!!pickup.error || !pickup.loaded}
        error={pickup.error}
        onReadPlan={onReadPlan}
        onOpenIssueBrowser={onOpenIssueBrowser}
      />
    );
  }
  if (pickup.error || !pickup.loaded) {
    return <div className="text-[12px] text-destructive-foreground">{pickup.error ? String(pickup.error) : 'No pickup state'}</div>;
  }
  return (
    <PickupPanel
      issueId={issueId}
      pickup={pickup}
      stage={stage}
      host={host}
      onReadPlan={onReadPlan}
      onOpenIssueBrowser={onOpenIssueBrowser}
    />
  );
}
