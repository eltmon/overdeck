/**
 * PAN-6033 — one line of counts under the Home heading (FR-2). A zero count is
 * left out, except "need you". A count with a target is a button that scrolls
 * to that section; it never changes the URL.
 */
import { cn } from '../../../lib/utils';

export type StatusTone = 'needs-you' | 'live' | 'cost';

export interface StatusLineItem {
  id: string;
  count: number | string;
  label: string;
  /** The id of the section this count scrolls to. */
  target?: string;
  tone?: StatusTone;
}

const DOT: Record<Exclude<StatusTone, 'cost'>, string> = {
  'needs-you': 'bg-state-needs-you',
  live: 'bg-state-live',
};

function scrollToSection(target: string) {
  document.getElementById(target)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

export function StatusLine({ items }: { items: StatusLineItem[] }) {
  const shown = items.filter((item) => item.count !== 0 || item.id === 'needs-you');
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[13px] text-muted-foreground">
      {shown.map((item) => {
        const content = (
          <>
            {item.tone && item.tone !== 'cost' && (
              <span aria-hidden className={cn('inline-block h-1.5 w-1.5 shrink-0 rounded-full', DOT[item.tone])} />
            )}
            <b className={cn('font-medium tabular-nums group-hover:underline group-hover:underline-offset-[3px]', item.tone === 'cost' ? 'text-signal-cost-foreground' : 'text-foreground')}>
              {item.count}
            </b>
            <span>{item.label}</span>
          </>
        );
        const testId = `home-status-${item.id}`;
        if (item.target) {
          const target = item.target;
          return (
            <button
              key={item.id}
              type="button"
              data-testid={testId}
              onClick={() => scrollToSection(target)}
              className="group inline-flex items-center gap-1.5"
            >
              {content}
            </button>
          );
        }
        return (
          <span key={item.id} data-testid={testId} className="inline-flex items-center gap-1.5">
            {content}
          </span>
        );
      })}
    </div>
  );
}
