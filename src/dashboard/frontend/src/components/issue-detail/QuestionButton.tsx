import { ArrowUp } from 'lucide-react';
import { useOutOfSight } from './useOutOfSight';

const SLOT = '[data-section="NeedsYouSlot"]';

/**
 * PAN-8234 — "Question" at the end of the row of tabs, while the whole issue scrolls and the question card is out of
 * sight above. A press goes back to the card. No answer gets the focus: a permission must stay a choice of its own.
 * Its place is always there while a card waits. `from` is any element in the issue's shell.
 */
export function QuestionButton({ from }: { from: HTMLElement | null }) {
  const needed = useOutOfSight(from, SLOT);
  const goToQuestion = () => {
    const slot = from?.closest('[data-issue-scroller]')?.querySelector<HTMLElement>(SLOT);
    if (!slot) return;
    slot.scrollIntoView({ block: 'start' });
    // The button goes away now, and the focus would be lost with it.
    slot.setAttribute('tabindex', '-1');
    slot.focus({ preventScroll: true });
  };
  return (
    <span className="hidden h-[34px] w-[90px] items-center justify-center max-sm:h-[44px] whole-scroll:flex">
      {needed && (
        <button
          type="button"
          title="Go to the question"
          className="inline-flex h-full items-center gap-[4px] whitespace-nowrap rounded-[var(--radius)] px-[4px] text-[13px] font-medium text-state-needs-you transition-colors hover:bg-accent"
          onClick={goToQuestion}
        >
          <ArrowUp aria-hidden className="h-[14px] w-[14px]" />
          Question
        </button>
      )}
    </span>
  );
}
