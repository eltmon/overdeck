/**
 * Shared brand pieces for the phone screens (PAN-5208): the `/m` web shell and the phone app's
 * shell screens import these so both surfaces speak one visual language.
 *
 * Token classes only, so the pieces render under every theme, light and dark. The control-ring mark
 * and the wordmark take the header's lockup tokens, and the action and text colors where a header
 * sets none (PAN-7942).
 *
 * `lucide-react` resolves only from `src/dashboard/frontend/node_modules`, so files under
 * `apps/mobile/src` import their icons from this module, never from `lucide-react` directly.
 */
import type { ReactNode } from 'react';

import { OverdeckMark } from '../OverdeckMark';
import './phoneTokens.css';

export { Plus as PlusIcon, Settings as SettingsIcon } from 'lucide-react';

/**
 * The control-ring mark's colors. `.chrome-control` sets `--lockup-mark` and `--lockup-ink` inside a
 * header (PAN-7134). The satellite is a lighter tone of the ring unless the theme names one color.
 */
export const MARK_CLASSES = {
  ring: 'stroke-[color:var(--lockup-mark,var(--primary))]',
  hub: 'fill-[var(--lockup-mark,var(--primary))]',
  satellite: 'fill-[var(--lockup-mark,color-mix(in_srgb,var(--primary),white_45%))]',
  wordmark: 'text-[color:var(--lockup-ink,var(--foreground))]',
} as const;

/** The settled mark plus the "Overdeck" wordmark, sized by the height in `className` (for example `h-6`). */
export function OverdeckLockup({ className = '' }: { className?: string }) {
  return (
    <span data-component="overdeck-lockup" className={`inline-flex items-center gap-2 ${className}`}>
      <svg viewBox="0 0 40 40" aria-hidden="true" className="h-full w-auto shrink-0" fill="none">
        <circle cx="20" cy="20" r="12.5" strokeWidth="4" fill="none" className={MARK_CLASSES.ring} />
        <circle cx="20" cy="20" r="4.5" className={MARK_CLASSES.hub} />
        <circle cx="30.8" cy="13.2" r="3.4" className={MARK_CLASSES.satellite} />
      </svg>
      <span className={`font-display text-[length:var(--phone-text-wordmark)] font-[600] leading-none tracking-[0.02em] ${MARK_CLASSES.wordmark}`}>Overdeck</span>
    </span>
  );
}

/**
 * A faint control-ring mark centered behind a landing page's content (PAN-5208 FR-9). Place it
 * first inside a `relative` wrapper, before the scroller, so it never scrolls and never takes taps.
 */
export function LogoWatermark() {
  return (
    <div
      aria-hidden="true"
      data-component="logo-watermark"
      className="pointer-events-none absolute inset-0 flex items-center justify-center overflow-hidden"
    >
      <OverdeckMark className="h-auto w-[min(78vw,360px)] text-primary opacity-[0.05] dark:opacity-[0.04]" />
    </div>
  );
}

/** A centered empty state: the title, then a short detail and an action. */
export function MobileEmptyState({ title, detail, action }: { title: string; detail?: ReactNode; action?: ReactNode }) {
  return (
    <div data-component="mobile-empty-state" className="flex flex-col items-center gap-1 px-6 py-16 text-center">
      <p className="text-sm font-medium text-foreground">{title}</p>
      {detail ? <p className="text-xs text-muted-foreground">{detail}</p> : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}

/**
 * A tappable list row: title and secondary line on the left, age on the right. The title is never cut to one
 * line. With large text the age moves below, because the left part keeps a width of 11rem where it can.
 */
export const MOBILE_ROW_CLASS = 'phone-row flex min-h-14 w-full flex-wrap items-start justify-between gap-x-3 px-4 py-3 text-left active:bg-muted';
export const MOBILE_ROW_MAIN_CLASS = 'min-w-0 flex-[1_1_11rem]';
export const MOBILE_ROW_TITLE_CLASS = 'block min-w-0 break-words text-[length:var(--phone-text-title,0.9375rem)] font-medium text-foreground';
export const MOBILE_ROW_META_CLASS = 'block text-xs text-muted-foreground';
export const MOBILE_ROW_AGE_CLASS = 'shrink-0 text-xs tabular-nums text-muted-foreground';

/** The phone screens' top bar, with the safe-area inset above it. It holds no menu, so it may carry `.chrome-control`. */
export function MobileScreenHeader({ leading, title, trailing }: { leading?: ReactNode; title?: string; trailing?: ReactNode }) {
  return (
    <header className="chrome-control flex min-h-touch shrink-0 items-center gap-[12px] border-b border-chrome-border bg-chrome-phone text-foreground px-[16px] pt-[env(safe-area-inset-top)]">
      {leading}
      {title ? <h1 className="text-base font-medium text-foreground">{title}</h1> : null}
      {trailing ? <div className="ml-auto flex min-w-0 items-center gap-1">{trailing}</div> : null}
    </header>
  );
}
