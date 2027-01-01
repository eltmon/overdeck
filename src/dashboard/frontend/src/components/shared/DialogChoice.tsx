import { Check } from 'lucide-react';
import { cn } from '../../lib/utils';
import type { KeyTarget } from '../answerKeys/keyTargets';

interface DialogChoiceProps {
  label: string;
  /** What happens then. Empty when the asker did not say (PAN-8359). */
  effect: string;
  recommended?: boolean;
  selected?: boolean;
  sending?: boolean;
  disabled?: boolean;
  onClick: () => void;
  /** The key that presses it on Home and in the drawer (PAN-8037). */
  keyTarget?: KeyTarget;
}

/** A recommendation is a hint. Only the user's selection gets a check mark. */
export function DialogChoice({ label, effect, recommended, selected, sending, disabled, onClick, keyTarget }: DialogChoiceProps) {
  return (
    <button
      type="button"
      data-testid="agent-question-choice"
      data-key={keyTarget}
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'block w-full rounded-md border px-3 py-2 text-left text-[13px] transition-colors disabled:cursor-not-allowed disabled:opacity-60 max-sm:min-h-touch',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-ink focus-visible:ring-offset-2 focus-visible:ring-offset-background',
        selected || sending ? 'border-primary bg-[var(--selection,var(--accent))]' : 'border-border bg-card hover:bg-accent',
      )}
    >
      <span className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="min-w-0 break-words font-medium text-foreground">
          {selected && <Check size={14} aria-hidden="true" className="mr-1 inline text-primary-ink" />}
          {label}
        </span>
        {sending
          ? <span className="text-xs text-muted-foreground">Sending…</span>
          : recommended && <span className="text-xs font-medium text-[color:color-mix(in_srgb,var(--primary-ink)_70%,var(--foreground))]">Recommended</span>}
      </span>
      {effect ? <span className="mt-0.5 block break-words text-xs text-body-foreground">{effect}</span> : null}
    </button>
  );
}
