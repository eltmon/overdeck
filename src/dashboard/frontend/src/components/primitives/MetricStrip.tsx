import { useEffect, useRef, useState, type CSSProperties } from 'react';

import { cn } from '../../lib/utils';
import MetricTile, { type MetricTileProps, type MetricTileVariant } from './MetricTile';

export type MetricStripTile = Omit<MetricTileProps, 'variant'> & {
  id?: string;
};

export type MetricStripProps = {
  tiles: MetricStripTile[];
  columns: number;
  variant?: MetricTileVariant;
  className?: string;
};

const STRIP_PADDING_CLASSES = {
  pipeline: 'border-b border-border px-[22px] py-[10px] @[1100px]:py-[14px]',
  agents: 'p-0',
} satisfies Record<MetricTileVariant, string>;

export default function MetricStrip({ tiles, columns, variant = 'pipeline', className }: MetricStripProps) {
  const style = {
    gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
  } satisfies CSSProperties;

  // A row wider than its box scrolls, and without a Tab stop a keyboard cannot reach its end (PAN-8431).
  const stripRef = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setScrolls(strip.scrollWidth > strip.clientWidth));
    observer.observe(strip);
    for (const tile of strip.children) observer.observe(tile);
    return () => observer.disconnect();
  }, [tiles.length]);

  return (
    <div
      ref={stripRef}
      {...(scrolls ? { tabIndex: 0, role: 'group', 'aria-label': 'Key numbers' } : {})}
      data-component="metric-strip"
      data-columns={columns}
      data-variant={variant}
      className={cn('flex shrink-0 gap-[8px] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary overflow-x-auto @[1100px]:grid @[1100px]:gap-[12px] @[1100px]:overflow-visible', STRIP_PADDING_CLASSES[variant], className)}
      style={style}
    >
      {tiles.map((tile, index) => (
        <MetricTile key={tile.id ?? index} {...tile} variant={variant} />
      ))}
    </div>
  );
}
