/**
 * MenuButton — one entry of the left menu (PAN-7480 FR-1): an icon in a 40 px
 * cell, and beside it the name when the menu is open. A count or a state is a
 * dot at the icon while the menu is narrow, and words or a number when it is
 * open; the accessible name carries it in both. The narrow entry shows its name
 * in a tooltip on hover and on keyboard focus.
 */

import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Tooltip } from '../shared/Tooltip';
import { useMenuHint } from './useMenuHint';

export interface MenuButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  testId: string;
  label: string;
  icon: LucideIcon;
  /** The menu shows names. */
  open: boolean;
  active?: boolean;
  /** The entry's count or state in words, for the accessible name: "2 need you". */
  state?: string | null;
  /** The background class of the dot that stands for `state`. */
  dot?: string | null;
  /** The narrow entry's tooltip, when it says more than the name and state. */
  hint?: string;
  /** What the open menu shows at the right end. */
  trailing?: ReactNode;
}

export const MenuButton = forwardRef<HTMLButtonElement, MenuButtonProps>(function MenuButton(
  { testId, label, icon: Icon, open, active = false, state, dot, hint, trailing, className = '', ...rest },
  ref,
) {
  const tip = useMenuHint(rest['aria-expanded'] === true);
  const name = state ? `${label}, ${state}` : label;
  return (
    // Always wrapped, so the button stays mounted (and focused) when the menu opens or closes.
    <Tooltip side="right" content={hint ?? name} open={tip.open && !open} onOpenChange={tip.onOpenChange}>
      <button
        {...rest}
        ref={ref}
        type="button"
        onBlur={tip.onBlur}
        data-testid={testId}
        aria-label={name}
        aria-current={active ? 'page' : undefined}
        className={`list-row relative flex h-9 w-full shrink-0 items-center rounded-md text-left text-sm font-medium ${active ? 'selected-row' : 'text-body-foreground'} ${className}`}
      >
        <span className="relative flex h-full w-10 shrink-0 items-center justify-center">
          <Icon aria-hidden className={`h-4 w-4 ${active ? '' : 'text-muted-foreground'}`} />
          {dot && !open && (
            <span aria-hidden data-testid={`${testId}-dot`} className={`absolute right-2 top-1.5 h-[7px] w-[7px] rounded-full ${dot}`} />
          )}
        </span>
        {open && (
          <>
            <span className="min-w-0 flex-1 truncate">{label}</span>
            {(trailing || dot) && (
              <span className="ml-1.5 mr-2.5 flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[11px] font-normal tabular-nums text-muted-foreground">
                {dot && <span aria-hidden data-testid={`${testId}-dot`} className={`h-[7px] w-[7px] rounded-full ${dot}`} />}
                {trailing}
              </span>
            )}
          </>
        )}
      </button>
    </Tooltip>
  );
});
