/**
 * PAN-6033 — the Home sheet heading: one h1, the Simple | Advanced toggle at
 * the right, a slot under the heading for the status line, and the quiet
 * "Open the loop" link to /loop (PAN-6143).
 */
import type { ReactNode } from 'react';
import { ModeToggle } from '../../simple/parts';
import { NotificationPauseButton } from '../NotificationPauseButton';

export function HomeSheetHeader({ title = 'How can I help you?', children }: { title?: string; children?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
      <div className="min-w-0">
        <h1 className="text-[21px] font-semibold leading-tight tracking-[-0.015em] text-foreground @[640px]/home:text-2xl">{title}</h1>
        {children}
        {/* PAN-6143 (FR-20): a quiet door to the Loop page (URL door). */}
        <button
          type="button"
          className="mt-1 text-[12px] font-medium text-primary-ink underline-offset-4 hover:underline"
          data-testid="home-open-loop"
          onClick={() => {
            window.history.pushState({}, '', '/loop');
            window.dispatchEvent(new PopStateEvent('popstate'));
          }}
        >
          Open the loop
        </button>
      </div>
      <div className="flex items-center gap-2">
        {/* PAN-6264: one-click pause of every notification on this machine. */}
        <NotificationPauseButton />
        <ModeToggle />
      </div>
    </header>
  );
}
