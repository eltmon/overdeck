/**
 * PAN-6327 · the issue header's pickup control (D-5).
 *
 * Before pickup (`open` stage) one chip shows the pickup status and opens the
 * pickup panel in a popover. After pickup (`picked-up`) a quiet "Pickup" button
 * opens the panel, and a red "Blocks main" badge shows only when the label is
 * on. A finished issue renders nothing (the caller returns null). It replaces
 * the three permanent switches of the old PickupGateStrip.
 *
 * Presentational over `usePickupState`: `PickupGateControls` owns the one copy
 * of the pickup state and passes it in.
 */
import { useRef, useState } from 'react';
import { Check, ChevronDown, SlidersHorizontal } from 'lucide-react';

import { cn } from '../../lib/utils';
import { MenuOverlay, PopoverSurface } from '../shared/ContextMenu';
import { PickupPanel } from './PickupPanel';
import { PICKUP_TONE_CLASS, pickupStatus } from './pickupStatus';
import type { PickupStateHook } from './usePickupState';

export interface PickupChipProps {
  issueId: string;
  pickup: PickupStateHook;
  stage: 'open' | 'picked-up';
  /** True when the pickup state failed to load: only the quiet button renders; the popover shows the error. */
  unavailable?: boolean;
  /** Shown in the popover when `unavailable`. */
  error?: unknown;
  onReadPlan?: () => void;
  onOpenIssueBrowser?: (issueId: string) => void;
}

const CHIP_BASE = 'inline-flex h-[26px] items-center gap-[6px] whitespace-nowrap rounded-[var(--radius)] border px-[8px] text-[12px] font-medium transition-colors';

export function PickupChip({ issueId, pickup, stage, unavailable = false, error, onReadPlan, onOpenIssueBrowser }: PickupChipProps) {
  const [open, setOpen] = useState(false);
  const chipRef = useRef<HTMLButtonElement | null>(null);
  const status = pickupStatus(pickup.facts, {
    stage,
    rank: pickup.rank,
    autoPickupBacklog: pickup.autoPickupBacklog,
    activeBookMember: pickup.activeBookMember,
    constraint: pickup.constraint,
  });
  const quiet = unavailable || stage === 'picked-up';

  return (
    <div
      data-component="pickup-strip"
      data-testid="drawer-pickup-strip"
      className="relative inline-flex items-center gap-[6px]"
      onKeyDown={(event) => {
        // Escape must close the popover wherever focus sits in this control: the
        // surface only handles it when focus is inside the surface.
        if (open && event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault();
          setOpen(false);
        }
      }}
    >
      {!unavailable && stage === 'picked-up' && pickup.facts.blocksMain ? (
        <span
          data-testid="pickup-blocks-main"
          title="Its pull request merges on its own, without waiting for a batch."
          className={cn('inline-flex h-[22px] items-center whitespace-nowrap rounded-[4px] border px-[7px] text-[11.5px] font-medium', PICKUP_TONE_CLASS.bad)}
        >
          Blocks main
        </span>
      ) : null}
      {quiet ? (
        <button
          ref={chipRef}
          type="button"
          data-testid="pickup-chip"
          aria-haspopup="dialog"
          aria-expanded={open}
          title={unavailable ? 'Pickup state unavailable' : 'Pickup settings'}
          onClick={() => setOpen((value) => !value)}
          className={cn(CHIP_BASE, 'border-border text-muted-foreground hover:text-foreground', open && 'bg-accent text-foreground')}
        >
          <SlidersHorizontal aria-hidden className="h-3 w-3" />
          Pickup
        </button>
      ) : (
        <button
          ref={chipRef}
          type="button"
          data-testid="pickup-chip"
          data-status={status.key}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={status.verdict}
          onClick={() => setOpen((value) => !value)}
          className={cn(CHIP_BASE, status.tone === 'rest' ? 'border-border text-body-foreground' : PICKUP_TONE_CLASS[status.tone])}
        >
          {status.tone === 'outcome' ? <Check aria-hidden className="h-3 w-3" /> : null}
          <span className="text-muted-foreground">Pickup</span>
          <span>{status.label}</span>
          <ChevronDown aria-hidden className="h-3 w-3" />
        </button>
      )}
      {open && (
        <>
          <MenuOverlay onClick={() => setOpen(false)} />
          <PopoverSurface
            aria-label="Pickup"
            data-testid="pickup-strip-popover"
            onClose={() => setOpen(false)}
            returnFocusRef={chipRef}
            className="absolute right-0 top-full z-[1000] mt-1 max-h-[calc(100vh-150px)] w-[340px] overflow-auto"
          >
            <div className="p-[14px]">
              {unavailable ? (
                <div className="text-[12px] text-destructive-foreground">{error ? String(error) : 'No pickup state'}</div>
              ) : (
                <PickupPanel
                  issueId={issueId}
                  pickup={pickup}
                  stage={stage}
                  host="issue"
                  onReadPlan={onReadPlan ? () => { setOpen(false); onReadPlan(); } : undefined}
                  onOpenIssueBrowser={onOpenIssueBrowser}
                />
              )}
            </div>
          </PopoverSurface>
        </>
      )}
    </div>
  );
}
