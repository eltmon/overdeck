import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import type { BacklogSort, BacklogSortKey } from './backlogTableSort';

export interface SortableHeaderProps {
  label: string;
  sortKey: BacklogSortKey;
  sort: BacklogSort;
  onSort: (key: BacklogSortKey) => void;
  className?: string;
  title?: string;
}

export function SortableHeader({ label, sortKey, sort, onSort, className, title }: SortableHeaderProps) {
  const active = sort.key === sortKey;
  return (
    <th className={className} title={title} aria-sort={active ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button
        type="button"
        data-testid={`backlog-sort-${sortKey}`}
        onClick={() => onSort(sortKey)}
        className="inline-flex items-center gap-1 hover:text-foreground"
      >
        {label}
        {active
          ? (sort.direction === 'asc' ? <ArrowUp className="h-3 w-3" data-testid={`backlog-sort-${sortKey}-asc`} /> : <ArrowDown className="h-3 w-3" data-testid={`backlog-sort-${sortKey}-desc`} />)
          : <ArrowUpDown aria-hidden className="h-3 w-3 opacity-40" data-testid={`backlog-sort-${sortKey}-idle`} />}
      </button>
    </th>
  );
}
