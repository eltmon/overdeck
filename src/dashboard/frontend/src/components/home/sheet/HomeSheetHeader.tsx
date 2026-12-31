/**
 * PAN-6033 — the Home sheet heading: one h1 with `tools` at its right, a slot under them for the status line, and the quiet
 * "Open the loop" link to /loop (PAN-6143).
 */
import type { ReactNode } from 'react';
import { useHomeColumns } from '../../../lib/homeColumns';
import { cn } from '../../../lib/utils';
import { NotificationPauseButton } from '../NotificationPauseButton';
import { RowButton } from './RowButton';

/**
 * PAN-8034: adds the agent and the cost to the rows, and remembers it. Both words lie in one cell, so the button is as
 * wide with "Hide" as with "Show", and a second click at the same place undoes the first.
 */
export function HomeColumnsButton() {
  const shown = useHomeColumns((state) => state.shown);
  const setShown = useHomeColumns((state) => state.setShown);
  return (
    <RowButton variant="quiet" pressed={shown} onClick={() => setShown(!shown)}>
      <span className="grid justify-items-center">
        {[false, true].map((hide) => (
          <span key={String(hide)} aria-hidden={hide !== shown || undefined} className={cn('col-start-1 row-start-1', hide !== shown && 'invisible')}>
            {hide ? 'Hide' : 'Show'} agents and cost
          </span>
        ))}
      </span>
    </RowButton>
  );
}

export function HomeSheetHeader({ title = 'How can I help you?', tools, children }: { title?: string; tools?: ReactNode; children?: ReactNode }) {
  return (
    <header>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h1 className="text-[21px] font-semibold leading-tight tracking-[-0.015em] text-foreground @[640px]/home:text-2xl">{title}</h1>
        <div className="flex flex-wrap items-center gap-2">
          {tools}
          {/* PAN-6264: one-click pause of every notification on this machine. */}
          <NotificationPauseButton />
        </div>
      </div>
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
    </header>
  );
}
