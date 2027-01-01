/**
 * PAN-8285 — while a page holds its places (`lib/useListHold.ts`), what needs the person can be known and not drawn. This
 * line stands in the room that is there and says so; a press shows the rows, like "3 changes · Show".
 */
import { countNeedsYou } from '@overdeck/contracts';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import { cn } from '../../lib/utils';

const isQuestion = ({ subjects, decision }: NeedsYouItem): boolean => {
  const asked = subjects ?? (decision ? [decision] : []);
  return asked.length > 0 && asked.every(({ kinds }) => kinds.includes('askUserQuestion') || kinds.includes('agentQuestion'));
};

/** `items`: those that are not drawn. `more`: others are. */
export function WaitingLine({ items, more = false, onShow, className }: { items: readonly NeedsYouItem[]; more?: boolean; onShow: () => void; className?: string }) {
  const count = countNeedsYou(items);
  const noun = `${more ? 'more ' : ''}${items.every(isQuestion) ? 'question' : 'item'}`;
  return (
    <button type="button" data-testid="needs-you-waiting" onClick={onShow} className={cn('group text-left tabular-nums text-foreground', className)}>
      {count === 1 ? `1 ${noun} waits for you` : `${count} ${noun}s wait for you`} · <span className="font-medium text-primary-ink group-hover:underline group-hover:underline-offset-[3px]">Show</span>
    </button>
  );
}
