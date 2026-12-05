/**
 * PAN-6033 — the Home sheet heading: one h1, the Simple | Advanced toggle at
 * the right, and a slot under the heading for the status line.
 */
import type { ReactNode } from 'react';
import { ModeToggle } from '../../simple/parts';

export function HomeSheetHeader({ title = 'How can I help you?', children }: { title?: string; children?: ReactNode }) {
  return (
    <header className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold leading-tight tracking-[-0.015em] text-foreground">{title}</h1>
        {children}
      </div>
      <ModeToggle />
    </header>
  );
}
