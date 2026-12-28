import type { ReactNode } from 'react';

/** One section of the feed: a heading with its count over a single list surface. */
export function FeedSectionList({ title, count, testId, children }: { title: string; count: number | string; testId: string; children: ReactNode }) {
  if (count === 0) return null;
  return (
    <section aria-label={title} data-testid={`feed-section-${testId}`}>
      <h2 className="mb-1.5 flex items-baseline gap-2 px-1 text-[12px] font-medium text-muted-foreground">
        {title} <span className="font-mono-ui text-[11px] font-normal">{count}</span>
      </h2>
      <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">{children}</ul>
    </section>
  );
}
