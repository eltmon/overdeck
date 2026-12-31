import { useState } from 'react';
import { createPortal } from 'react-dom';

import { X } from 'lucide-react';
import { cn } from '../../lib/utils';
import { useOutOfSight } from '../issue-detail/useOutOfSight';
import { usePlaceInSight } from '../issue-detail/usePlaceInSight';

/**
 * PAN-8234, PAN-8265 — the drawer's ✕ while the whole issue scrolls and the header's ✕ is out of sight. It stands at the
 * end of the row of tabs, or in `gapSlot` at the top of the drawer while that place is out of sight below, beside a long
 * question. Its place in the row is always there, so that nothing moves when it appears. One component decides, and
 * while the ✕ is not needed it is not on the page: there are never two with the same name.
 */
export function RowCloseButton({ onClose, gapSlot }: { onClose: () => void; gapSlot: HTMLElement | null }) {
  // In a narrow window the place is 44 px high and the tabs beside it 34 px, at its lower edge. The padding takes the ✕ and
  // the word Question down to the line of their names.
  // State, not a ref: the observers start once the element is on the page.
  const [place, setPlace] = useState<HTMLSpanElement | null>(null);
  const needed = useOutOfSight(place, '[data-drawer-close]');
  const inRow = usePlaceInSight(place);
  const button = (className: string) => (
    <button
      type="button"
      aria-label="Close issue drawer"
      className={cn('inline-flex items-center justify-center rounded-[var(--radius)] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground', className)}
      onClick={onClose}
    >
      <X aria-hidden className="h-[14px] w-[14px]" />
    </button>
  );
  return (
    <span ref={setPlace} className="hidden h-[34px] w-[44px] max-sm:h-[44px] whole-scroll:block">
      {needed && inRow && button('h-full w-full max-sm:pt-[10px]')}
      {needed && !inRow && gapSlot && createPortal(button('absolute right-[7px] top-0 h-[44px] w-[44px] bg-background'), gapSlot)}
    </span>
  );
}
