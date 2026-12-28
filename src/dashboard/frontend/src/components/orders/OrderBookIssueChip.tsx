import type { OrderBook } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';

import { withProject } from './projectScope';

/** The server names the project of every book; an older server does not. */
type ListedBook = OrderBook & { project?: string };

async function fetchOrderBooks(): Promise<ListedBook[]> {
  const response = await fetch('/api/orders');
  if (!response.ok) throw new Error(`GET /api/orders → ${response.status}`);
  const payload = await response.json() as { books?: ListedBook[] };
  return payload.books ?? [];
}

/** `compact` drops the visible book name (it stays in the tooltip and label) for narrow rows. */
export function OrderBookIssueChip({ issueId, compact = false }: { issueId: string; compact?: boolean }) {
  const { data: books = [] } = useQuery({
    queryKey: ['order-books'],
    queryFn: fetchOrderBooks,
    staleTime: 15_000,
  });
  const membership = books
    .filter((book) => book.status !== 'complete')
    .map((book) => ({ book, item: book.items.find((item) => item.issue.toUpperCase() === issueId.toUpperCase()) }))
    .find((entry) => entry.item);

  if (!membership?.item) return null;
  return (
    <a
      href={withProject(`/orders?book=${encodeURIComponent(membership.book.id)}`, membership.book.project)}
      data-section="OrderBookIssueChip"
      onClick={(event) => event.stopPropagation()}
      className="inline-flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground hover:text-primary"
      title={`${membership.book.name} — ${membership.item.lane}${membership.item.order}`}
      aria-label={`${membership.item.lane}${membership.item.order} in order book ${membership.book.name}`}
    >
      <span className="shrink-0 rounded-[3px] border border-primary/30 bg-primary/[0.08] px-1.5 py-px font-mono text-[10px] text-foreground">{membership.item.lane}{membership.item.order}</span>
      {!compact && <span className="max-w-24 truncate">{membership.book.name}</span>}
    </a>
  );
}
