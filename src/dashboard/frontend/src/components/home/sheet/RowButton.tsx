/** PAN-6033 — the small row buttons of the Home sheet: primary, plain and quiet. */
import type { ReactNode } from 'react';
import { cn } from '../../../lib/utils';
import type { KeyTarget } from '../../answerKeys/keyTargets';
import { PRIMARY_FILL } from '../../simple/parts';

export function RowButton({
  children,
  onClick,
  disabled,
  busy,
  variant = 'plain',
  testId,
  expanded,
  pressed,
  label,
  keyTarget,
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  /** It works on the last press: it ignores another one and, unlike `disabled`, keeps the focus. */
  busy?: boolean;
  variant?: 'primary' | 'plain' | 'quiet';
  testId?: string;
  /** For a button that shows and hides something. */
  expanded?: boolean;
  /** For a button that stays on until the next press. */
  pressed?: boolean;
  /** The accessible name, when several rows have the same button. */
  label?: string;
  /** The key that presses it on Home and in the drawer (PAN-8037). */
  keyTarget?: KeyTarget;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      data-key={keyTarget}
      aria-expanded={expanded}
      aria-pressed={pressed}
      aria-label={label}
      onClick={busy ? undefined : onClick}
      disabled={disabled}
      aria-disabled={busy || undefined}
      className={cn(
        'inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 text-xs font-medium transition-colors disabled:cursor-not-allowed',
        // PAN-8026: a fill and a disabled look that can be read in every theme.
        variant === 'primary' && cn('border-transparent enabled:hover:opacity-90 disabled:border-dashed disabled:border-input disabled:bg-transparent disabled:text-muted-foreground [&_.keycap]:text-inherit', PRIMARY_FILL),
        variant !== 'primary' && 'disabled:opacity-50',
        busy && 'cursor-not-allowed',
        variant === 'plain' && 'border-border bg-card text-foreground hover:bg-accent',
        variant === 'quiet' && 'border-transparent text-muted-foreground hover:bg-accent hover:text-foreground',
      )}
    >
      {children}
    </button>
  );
}
