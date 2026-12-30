/**
 * PAN-2908 · C-SIMPLE — shared simple-mode presentational parts.
 * Copy comes from SIMPLE_STRINGS / userFacingDisplay (copy-linted catalogs);
 * no internal jargon in this file (guarded by simple-copy-lint).
 */
import type { ReactNode, Ref } from 'react';
import { Check, CircleHelp, LoaderCircle, PauseCircle } from 'lucide-react';
import type { PhaseRailState } from '../../lib/simple/phases';
import { PHASES } from '../../lib/simple/phases';
import type { UserFacingDisplay, UserFacingState } from '../../lib/simple/userFacingState';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { useUiMode, type UiMode } from '../../lib/simple/uiMode';
import { cn } from '../../lib/utils';

/** The page's action fill. White on the dark `--primary` of Ledger and Broadsheet is 4.35:1, so it is a shade darker (PAN-7978). */
export const PRIMARY_FILL = 'bg-[color-mix(in_srgb,var(--primary)_92%,black)] text-primary-foreground';
/** A disabled control: a dashed outline in rest colors instead of a faded copy, so its text stays readable. */
export const DISABLED_FILL = 'cursor-not-allowed border border-dashed border-input text-muted-foreground';
/** Inside a box that clips, so the ring is drawn inward. */
export const INSET_RING = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring';

/* ── Mode toggle (Simple | Advanced) ─────────────────────────────────── */
export function ModeToggle() {
  const mode = useUiMode((s) => s.mode);
  const setMode = useUiMode((s) => s.setMode);
  const options: { id: UiMode; label: string }[] = [
    { id: 'simple', label: SIMPLE_STRINGS.mode.simple },
    { id: 'advanced', label: SIMPLE_STRINGS.mode.advanced },
  ];
  return (
    <div className="inline-flex overflow-hidden rounded-lg border border-input">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          aria-pressed={mode === o.id}
          onClick={() => setMode(o.id)}
          className={cn(
            'px-3 py-1.5 text-xs font-medium transition-colors first:rounded-l-lg last:rounded-r-lg',
            INSET_RING,
            mode === o.id ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/* ── Progress steps: Started → Writing code → Checking → Ready ───────── */
export function StepsTrack({ display }: { display: Pick<UserFacingDisplay, 'state' | 'step'> }) {
  const steps = SIMPLE_STRINGS.issue.steps;
  // The step comes from where the machine actually is; the user-facing state
  // only picks the tone. Without a step nothing is lit (PAN-7978).
  const { state, step: current } = display;
  // PAN-3090: a blocked agent is not working — the current node turns amber
  // and says so, instead of pulsing blue "Writing code" (FR-4).
  const waiting = state === 'needs-you';
  return (
    <div className="mt-5 flex" role="list">
      {steps.map((name, i) => {
        const now = i === current;
        const done = current !== null && (i < current || (now && state === 'ready'));
        const last = i === steps.length - 1;
        return (
          <div key={name} role="listitem" aria-current={now ? 'step' : undefined} className="relative flex-1 pt-3.5 text-center">
            <span
              className={cn(
                'absolute left-0 right-0 top-[5px] h-0.5',
                i === 0 && 'left-1/2',
                last && 'right-1/2',
                done || now ? 'bg-success' : 'bg-muted',
              )}
            />
            <span
              className={cn(
                'absolute left-1/2 top-0 h-3 w-3 -translate-x-1/2 rounded-full border-2',
                done && 'border-transparent bg-success',
                now && !done && !waiting && 'border-transparent bg-info shadow-[0_0_0_3px] shadow-info/25',
                now && waiting && 'border-transparent bg-warning shadow-[0_0_0_3px] shadow-warning/25',
                !done && !now && 'border-border bg-muted',
              )}
            />
            <span
              className={cn(
                'text-[11.5px]',
                done && 'text-success-foreground',
                now && 'font-medium text-foreground',
                !done && !now && 'text-muted-foreground',
              )}
            >
              {name}
            </span>
            {now && waiting && (
              <span className="mt-0.5 block text-[10.5px] text-warning-foreground">
                {SIMPLE_STRINGS.issue.waitingOnYou}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

/* ── Status card ─────────────────────────────────────────────────────── */
const STATUS_TONE: Record<UserFacingState, { accent: string; iconBg: string; icon: ReactNode }> = {
  'not-started': {
    accent: 'border-transparent',
    iconBg: 'bg-muted text-muted-foreground',
    icon: <PauseCircle size={15} />,
  },
  working: {
    accent: 'border-info',
    iconBg: 'bg-info/10 text-info-foreground',
    icon: <LoaderCircle size={15} />,
  },
  'needs-you': {
    accent: 'border-warning',
    iconBg: 'bg-warning/10 text-warning-foreground',
    icon: <CircleHelp size={15} />,
  },
  ready: {
    accent: 'border-success',
    iconBg: 'bg-success/10 text-success-foreground',
    icon: <Check size={15} />,
  },
  done: {
    accent: 'border-transparent',
    iconBg: 'bg-success/10 text-success-foreground',
    icon: <Check size={15} />,
  },
};

/** `ref`: where the focus goes when the card's own button goes away. */
export function StatusCard({ display, children, ref }: { display: UserFacingDisplay; children?: ReactNode; ref?: Ref<HTMLDivElement> }) {
  const tone = STATUS_TONE[display.state];
  // PAN-3090: 3px left accent carries the state color; light mode is
  // borderless with an ambient shadow, dark mode keeps a hairline border.
  return (
    <div
      ref={ref}
      role="group"
      aria-label={display.title}
      tabIndex={-1}
      className={cn(
        'mt-4 rounded-2xl border-l-[3px] bg-card p-4',
        'shadow-[0_1px_2px_rgb(0_0_0/0.05),0_4px_16px_rgb(0_0_0/0.05)] dark:border dark:border-border dark:shadow-none',
        tone.accent,
      )}
    >
      <div className="flex items-center gap-3">
        <span className={cn('flex h-8 w-8 flex-none items-center justify-center rounded-full', tone.iconBg)}>
          {tone.icon}
        </span>
        <div>
          <div className="text-[15px] font-medium">{display.title}</div>
          <div className="mt-0.5 text-xs text-muted-foreground">{display.sentence}</div>
        </div>
      </div>
      {children && <div className="mt-3.5 flex flex-wrap items-center gap-2 empty:hidden">{children}</div>}
    </div>
  );
}

/* ── Thin progress bar ───────────────────────────────────────────────── */
export function ProgressBar({ completed, total }: { completed: number; total: number }) {
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
  return (
    <div className="mt-2.5 h-1 overflow-hidden rounded-full bg-accent" aria-label={`${completed} of ${total}`}>
      <div className="h-full rounded-full bg-info" style={{ width: `${pct}%` }} />
    </div>
  );
}

/* ── Small buttons with simple-mode shapes ───────────────────────────── */
export function PrimaryButton({ children, onClick, disabled, tone = 'primary' }: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  tone?: 'primary' | 'success';
}) {
  return (
    <button
      type="button"
      data-slot="primary-action"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'inline-flex h-9 flex-none items-center whitespace-nowrap rounded-lg border px-4 text-[13.5px] font-medium transition-shadow',
        disabled ? DISABLED_FILL
          : tone === 'success' ? 'badge-bg-success badge-border-success text-success-foreground hover:border-success'
            : cn('border-transparent hover:shadow-sm', PRIMARY_FILL),
      )}
    >
      {children}
    </button>
  );
}

export function QuietButton({ children, onClick, disabled }: { children: ReactNode; onClick?: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'inline-flex h-9 flex-none items-center whitespace-nowrap rounded-lg border border-input px-4 text-[13.5px] font-medium text-muted-foreground transition-colors',
        disabled ? DISABLED_FILL : 'hover:bg-accent hover:text-foreground',
      )}
    >
      {children}
    </button>
  );
}

/* Re-export rail type for page components. */
export type { PhaseRailState };
export { PHASES };
