/**
 * A pooled Limits bar (PAN-6056 WI-18, mockup `usage.js` pooledBar): one
 * segment per account, its width the account's capacity share, a health-
 * coloured fill (the only health colour outside the popover, NFR-8), a 2 px
 * even-pace tick, and hatching on the segments the soonest reset gives back.
 * Hovering or clicking a segment opens the shared account popover, which
 * hides 220 ms after the pointer leaves both.
 */
import { useEffect, useRef, useState } from 'react';

import { healthFill } from '../../plan-usage/ProviderUsageDetail';
import { formatDuration, health, minutesToReset, shownPercent, type UsageUnit } from '../../plan-usage/usageFormat';
import type { PoolWindow } from './poolMath';
import { SegmentPopover } from './SegmentPopover';

const HIDE_DELAY_MS = 220;

export function PooledBar({ pool, unit, nowMs }: { pool: PoolWindow; unit: UsageUnit; nowMs: number }) {
  const [active, setActive] = useState<number | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pooled = pool.segments.length > 1;

  const cancelHide = () => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = null;
  };
  const show = (index: number) => {
    cancelHide();
    setActive(index);
  };
  const scheduleHide = () => {
    cancelHide();
    hideTimer.current = setTimeout(() => setActive(null), HIDE_DELAY_MS);
  };
  useEffect(() => cancelHide, []);

  return (
    <div className="relative">
      <div className="flex gap-0.5" data-testid="pooled-bar">
        {pool.segments.map((segment, index) => {
          const used = segment.usedPercent;
          const shown = shownPercent(used, unit);
          const tick = segment.paceTick === null ? null : unit === 'left' ? 100 - segment.paceTick : segment.paceTick;
          const hatch = pooled && segment.refillsSoonest && used > 0;
          return (
            <button
              key={segment.accountKey}
              type="button"
              data-testid={`pool-segment-${segment.accountKey}`}
              aria-label={`${segment.label}: ${Math.round(shown)}% ${unit}`}
              style={{ width: `${segment.share * 100}%` }}
              className="relative h-3.5 overflow-hidden rounded-sm bg-muted text-left"
              onMouseEnter={() => show(index)}
              onMouseLeave={scheduleHide}
              onFocus={() => show(index)}
              onClick={() => (active === index ? setActive(null) : show(index))}
            >
              <i
                className={`absolute inset-y-0 left-0 ${healthFill(health(used, segment.window.limitReached))}`}
                style={{ width: `${shown}%` }}
              />
              {hatch && (
                <i
                  data-testid="pool-hatch"
                  className="absolute inset-y-0 opacity-60"
                  style={{
                    left: unit === 'left' ? `${shown}%` : 0,
                    width: `${unit === 'left' ? Math.min(100 - shown, used) : shown}%`,
                    backgroundImage: 'repeating-linear-gradient(135deg, var(--foreground) 0 2px, transparent 2px 6px)',
                  }}
                />
              )}
              {tick !== null && <b className="absolute inset-y-0 -ml-px w-0.5 bg-foreground" style={{ left: `${tick}%` }} title="Even pace" />}
            </button>
          );
        })}
      </div>
      {pooled && (
        <div className="mt-1 flex gap-0.5 text-[11px] text-muted-foreground">
          {pool.segments.map((segment) => (
            <span key={segment.accountKey} style={{ width: `${segment.share * 100}%` }} className="flex min-w-0 items-center gap-1.5 truncate">
              <span className="truncate">{segment.label}</span>
              <span className="font-mono-ui">{Math.round(shownPercent(segment.usedPercent, unit))}%</span>
              {segment.resetsAt && <span className="font-mono-ui">↻ {formatDuration(minutesToReset(segment.resetsAt, nowMs))}</span>}
            </span>
          ))}
        </div>
      )}
      {active !== null && pool.segments[active] && (
        <SegmentPopover
          segment={pool.segments[active]!}
          pooled={pooled}
          unit={unit}
          nowMs={nowMs}
          onPointerEnter={cancelHide}
          onPointerLeave={scheduleHide}
        />
      )}
    </div>
  );
}
