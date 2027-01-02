/**
 * The top bar's "Needs you · N" button (PAN-5292 WI-E2, FR-E3, E-D18). It opens
 * `NeedsYouPanel`, where the items are listed and answered (PAN-8026).
 *
 * N is `countNeedsYou(useNeedsYouItems())` — the one needs-you list every surface
 * shares (PAN-5287 D-8), so the top bar and the Home page agree. The button is
 * always present: "Needs you · 0" renders neutral, and amber appears only when
 * something is waiting. Until every source has answered once (PAN-7795), it is
 * neutral and shows this browser's last complete number in grey, or none, in the
 * width of the number to come.
 *
 * This is aggregate chrome (docs/DASHBOARD-ARCHITECTURE.md "Render discipline
 * (PAN-4560)"): it must stay a leaf and never move into AppChrome or App.
 */
import { countNeedsYou } from '@overdeck/contracts';
import { useEffect, useRef, useState } from 'react';

import { keepNeedsYouCount, lastNeedsYouCount, needsYouCount, needsYouGapLine, stillReading, useNeedsYouGaps } from '../../lib/needsYouPush';
import { useNeedsYouItems } from '../../lib/selectors/needsYou';
import { NeedsYouPanel } from './NeedsYouPanel';

export function NeedsYouIndicator() {
  const items = useNeedsYouItems();
  const [open, setOpen] = useState(false);
  const [lastCount] = useState(lastNeedsYouCount);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      // A prevented Escape was for a text box of the panel, or for a window over it.
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const count = countNeedsYou(items);
  const gaps = useNeedsYouGaps();
  const gapLine = needsYouGapLine(gaps);
  const shown = needsYouCount(count, gaps);
  const reading = stillReading(gaps);
  useEffect(() => {
    // Only a complete number is a plain one.
    if (typeof shown === 'number') keepNeedsYouCount(shown);
  }, [shown]);
  const alert = count > 0 && !reading;
  // The name starts with the shown words; what is missing stands behind them (PAN-8428).
  const number = reading ? (lastCount === null ? '' : `: ${lastCount} last time`) : `: ${shown}`;
  const label = `Needs you${number}${gapLine ? `. ${gapLine}` : ''}`;
  const lastTime = lastCount === null ? '' : ` Last time it was ${lastCount}.`;
  const tone = alert
    ? 'badge-border-state-needs-you badge-bg-state-needs-you'
    : 'border-border bg-card';

  return (
    <div ref={wrapRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label}
        title={reading ? `${gapLine}${lastTime}` : gapLine ?? undefined}
        data-testid="flywheel-needs-you-indicator"
        onClick={() => setOpen((value) => !value)}
        className={`chrome-control inline-flex h-7 items-center gap-[7px] whitespace-nowrap rounded-md border px-2.5 text-[12.5px] text-foreground transition-colors hover:bg-accent group-data-[out~=padding]/topbar:gap-1 group-data-[out~=padding]/topbar:px-1.5 ${tone}`}
      >
        <span
          data-testid="needs-you-dot"
          aria-hidden="true"
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${alert ? 'bg-state-needs-you' : 'bg-state-waiting'}`}
        />
        <span className="max-sm:hidden group-data-[out~=sign-words]/topbar:hidden">Needs you{reading && lastCount === null ? <span className="invisible"> · </span> : ' · '}</span>
        <span data-testid="needs-you-count" className={`inline-block min-w-[1ch] text-center tabular-nums ${reading ? 'text-muted-foreground' : ''}`}>
          {reading ? lastCount : shown}
        </span>
      </button>
      {open && <NeedsYouPanel items={items} gaps={gaps} onClose={() => setOpen(false)} returnFocusRef={triggerRef} />}
    </div>
  );
}
