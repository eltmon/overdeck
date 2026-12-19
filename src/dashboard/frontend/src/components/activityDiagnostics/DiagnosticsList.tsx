import { useRef, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { findScrollParent, useVirtualList } from '../../lib/useVirtualList';

/** Rows are up to 7 days old, so an older row names its weekday. */
const TODAY_FORMAT = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const EARLIER_FORMAT = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });

export function RowTime({ iso }: { iso: string }) {
  const date = new Date(iso);
  const valid = !Number.isNaN(date.getTime());
  const today = date.toDateString() === new Date().toDateString();
  return (
    <time dateTime={iso} title={valid ? date.toLocaleString() : iso} className="font-mono-ui text-[11px] tabular-nums text-muted-foreground @[561px]:whitespace-nowrap">
      {valid ? (today ? TODAY_FORMAT : EARLIER_FORMAT).format(date) : '—'}
    </time>
  );
}

/**
 * PAN-6446: a Diagnostics list rendered through useVirtualList, so a long log
 * mounts only the rows in view. The page scrolls as a whole, counters and
 * filter included, so offsets are taken from the list's own top.
 */
export function DiagnosticsList<T extends { id: string }>({ items, estimate, render }: {
  items: T[];
  estimate: number;
  render: (item: T) => ReactNode;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const list = useVirtualList({
    count: items.length,
    getScrollElement: () => findScrollParent(listRef.current),
    getListElement: () => listRef.current,
    getItemKey: (index) => items[index]!.id,
    estimateSize: () => estimate,
  });
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <div ref={listRef} className="relative w-full" style={{ height: list.totalSize }}>
        {list.virtualItems.map((item) => (
          <div
            key={item.key}
            ref={list.measureElement}
            data-index={item.index}
            className={item.index === 0 ? '' : 'border-t border-border'}
            style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${item.start}px)` }}
          >
            {render(items[item.index]!)}
          </div>
        ))}
      </div>
    </div>
  );
}

export function DiagnosticsNote({ children }: { children: ReactNode }) {
  return <p className="mb-3 max-w-[80ch] text-xs text-muted-foreground">{children}</p>;
}

export function DiagnosticsLoading() {
  return (
    <div role="status" aria-label="Loading" className="flex h-32 items-center justify-center text-muted-foreground">
      <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
    </div>
  );
}

export function DiagnosticsEmpty({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="flex h-32 flex-col items-center justify-center px-4 text-center text-muted-foreground">
      <p className="text-sm">{title}</p>
      {hint && <p className="mt-1 text-xs">{hint}</p>}
    </div>
  );
}
