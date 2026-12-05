import { cn } from '../../../lib/utils';

export interface ToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  locked?: boolean;
  /** The switch's accessible name when no visible label is associated with it. */
  ariaLabel?: string;
}

export function Toggle({ checked, onChange, disabled = false, locked = false, ariaLabel }: ToggleProps) {
  const handleClick = () => {
    if (!disabled && !locked) {
      onChange(!checked);
    }
  };

  return (
    <div
      className={cn(
        'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors',
        checked ? 'bg-[#a078f7]' : 'bg-card',
        locked ? 'bg-[#a078f7]/40 cursor-not-allowed' : 'cursor-pointer',
        disabled && !locked && 'opacity-50 cursor-not-allowed'
      )}
      onClick={handleClick}
      onKeyDown={(event) => {
        // A focusable switch toggles on Space and Enter, like a native control.
        if (event.key === ' ' || event.key === 'Enter') {
          event.preventDefault();
          handleClick();
        }
      }}
      role="switch"
      tabIndex={disabled || locked ? -1 : 0}
      aria-label={ariaLabel}
      aria-checked={checked}
      aria-disabled={disabled || locked}
    >
      <span
        className={cn(
          'inline-block h-4 w-4 rounded-full bg-white transition-transform',
          checked ? 'translate-x-6' : 'translate-x-1',
          locked && 'bg-[#a078f7]'
        )}
      />
    </div>
  );
}
