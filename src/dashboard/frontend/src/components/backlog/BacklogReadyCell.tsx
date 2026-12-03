import type { PipelineState } from './BacklogDAG';

const SUCCESS_CLASS = 'border border-success/32 bg-success/8 text-success-foreground';
const NEUTRAL_CLASS = 'border border-border bg-[var(--accent)] text-[var(--muted-foreground)]';
const WARNING_CLASS = 'border border-warning/32 bg-warning/8 text-warning-foreground';
const DESTRUCTIVE_CLASS = 'border border-destructive/32 bg-destructive/8 text-destructive-foreground';

function yesNo(value: boolean | undefined): 'yes' | 'no' {
  return value ? 'yes' : 'no';
}

export interface BacklogReadyCellProps {
  state?: PipelineState;
  bookMember: boolean;
}

export function BacklogReadyCell({ state, bookMember }: BacklogReadyCellProps) {
  const tooltip = [
    `Ready label: ${yesNo(state?.ready)}`,
    `Planned: ${yesNo(state?.planned)}`,
    `Released: ${yesNo(state?.released)}`,
    `Order book: ${yesNo(Boolean(state) && bookMember)}`,
    `Parked: ${yesNo(state?.parked)}`,
    `Vetoed: ${yesNo(state?.vetoed)}`,
    `Objection: ${yesNo(state?.objection)}`,
    `In pipeline: ${yesNo(state?.inPipeline)}`,
  ].join(' · ');

  const showReleased = Boolean(state?.released);
  const showBook = Boolean(state) && !showReleased && bookMember;

  return (
    <span data-testid="backlog-ready-cell" title={tooltip} className="inline-flex flex-wrap items-center justify-center gap-1">
      {state?.ready ? (
        <span data-testid="backlog-ready-badge" className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${SUCCESS_CLASS}`}>
          ready
        </span>
      ) : (
        <span className="text-muted-foreground">—</span>
      )}
      {state?.planned && (
        <span data-testid="backlog-ready-chip-planned" className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${NEUTRAL_CLASS}`}>
          planned
        </span>
      )}
      {showReleased && (
        <span data-testid="backlog-ready-chip-released" className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${NEUTRAL_CLASS}`}>
          released
        </span>
      )}
      {showBook && (
        <span data-testid="backlog-ready-chip-book" className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${NEUTRAL_CLASS}`}>
          book
        </span>
      )}
      {state?.parked && (
        <span data-testid="backlog-ready-chip-parked" className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${WARNING_CLASS}`}>
          parked
        </span>
      )}
      {state?.vetoed && (
        <span data-testid="backlog-ready-chip-vetoed" className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${DESTRUCTIVE_CLASS}`}>
          vetoed
        </span>
      )}
    </span>
  );
}
