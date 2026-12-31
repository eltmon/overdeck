import { useState } from 'react';

import { X } from 'lucide-react';
import { useOutOfSight } from '../issue-detail/useOutOfSight';

/**
 * PAN-8234 — the drawer's ✕ at the end of the row of tabs, while the whole issue scrolls and the header's ✕ is out of
 * sight. Its place is always there, so that nothing moves when it appears. While it is not needed the button is not on
 * the page: there are never two with the same name.
 */
export function RowCloseButton({ onClose }: { onClose: () => void }) {
  // State, not a ref: the observer starts once the element is on the page.
  const [place, setPlace] = useState<HTMLSpanElement | null>(null);
  const needed = useOutOfSight(place, '[data-drawer-close]');
  return (
    <span ref={setPlace} className="hidden h-[34px] w-[44px] max-sm:h-[44px] whole-scroll:block">
      {needed && (
        <button
          type="button"
          aria-label="Close issue drawer"
          className="inline-flex h-full w-full items-center justify-center rounded-[var(--radius)] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          onClick={onClose}
        >
          <X aria-hidden className="h-[14px] w-[14px]" />
        </button>
      )}
    </span>
  );
}
