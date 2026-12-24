/**
 * PAN-6397 FR-1, FR-5: the sticky top of the shared issue table. A filter
 * box, "Back to pickup order" while a column sort is on, a Sort select for
 * narrow panes, and the sortable column header row. Props only.
 */
import type { ReactNode } from 'react';
import { ArrowDown, ArrowUp, Search } from 'lucide-react';
import { isPickupOrder, type IssueOrder, type IssueSort, type IssueSortKey } from './backlogRows';
import styles from './issueTable.module.css';

export interface IssueTableHeadProps {
  filter: string;
  onFilter: (text: string) => void;
  placeholder: string;
  sort: IssueSort;
  onSort: (key: IssueSortKey) => void;
  onResetSort: () => void;
  /** A Sort menu of named orders, shown at every width, in place of the narrow Sort select. */
  orders?: { list: readonly IssueOrder[]; onPick: (sort: IssueSort) => void };
  /** Extra controls after the filter box. */
  children?: ReactNode;
}

const COLUMNS: ReadonlyArray<{ key: IssueSortKey; label: string; right?: boolean }> = [
  { key: 'rank', label: '#' },
  { key: 'id', label: 'Issue' },
  { key: 'title', label: 'Title' },
  { key: 'status', label: 'Status' },
  { key: 'size', label: 'Size', right: true },
  { key: 'age', label: 'Age', right: true },
];

const SELECT_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'rank', label: 'Pickup order' },
  { value: 'id', label: 'Issue' },
  { value: 'title', label: 'Title' },
  { value: 'status', label: 'Status' },
  { value: 'size', label: 'Size' },
  { value: 'age', label: 'Age' },
];

/** PAN-6981: the visible Sort menu. A sort that only a column header can set shows as its column. */
function OrderMenu({ orders, sort }: { orders: NonNullable<IssueTableHeadProps['orders']>; sort: IssueSort }) {
  const current = orders.list.find((order) => order.sort.key === sort.key && order.sort.desc === sort.desc);
  const column = COLUMNS.find((entry) => entry.key === sort.key)?.label ?? sort.key;
  return (
    <label className={styles.orderMenu}>
      Sort
      <select
        data-testid="backlog-sort-select"
        aria-label="Sort issues"
        value={current?.id ?? 'column'}
        onChange={(event) => {
          const picked = orders.list.find((order) => order.id === event.target.value);
          if (picked) orders.onPick(picked.sort);
        }}
      >
        {!current && <option value="column" disabled>{`${column}, ${sort.desc ? 'reversed' : 'in order'}`}</option>}
        {orders.list.map((order) => <option key={order.id} value={order.id}>{order.label}</option>)}
      </select>
    </label>
  );
}

export function IssueTableHead({ filter, onFilter, placeholder, sort, onSort, onResetSort, orders, children }: IssueTableHeadProps) {
  const custom = !isPickupOrder(sort);
  return (
    <div className={styles.stick} data-testid="issue-table-head">
      <div className={styles.toolbar}>
        <label className={styles.find}>
          <Search aria-hidden className="h-[13px] w-[13px] shrink-0" />
          <input
            type="search"
            value={filter}
            placeholder={placeholder}
            aria-label="Filter issues by id or title"
            onChange={(event) => onFilter(event.target.value)}
          />
        </label>
        {children}
        {custom && (
          <button type="button" className={styles.lnk} data-testid="issue-sort-reset" onClick={onResetSort}>
            Back to pickup order
          </button>
        )}
        {orders ? <OrderMenu orders={orders} sort={sort} /> : <label className={`${styles.sortSelect} ml-auto items-center gap-[6px] text-[12px] text-muted-foreground`}>
          Sort
          <select
            aria-label="Sort issues"
            className="h-[28px] rounded-[6px] border border-border bg-background px-[6px] text-[12px] text-foreground"
            value={custom ? sort.key : 'rank'}
            onChange={(event) => {
              const key = event.target.value as IssueSortKey;
              if (key === 'rank') onResetSort();
              else onSort(key);
            }}
          >
            {SELECT_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>}
      </div>
      <div className={`${styles.cols} ${styles.head}`} role="row">
        {COLUMNS.map((column) => {
          const active = sort.key === column.key;
          const ariaSort = active ? (sort.desc ? 'descending' : 'ascending') : 'none';
          return (
            <span key={column.key} role="columnheader" aria-sort={ariaSort} className={column.right ? styles.right : undefined}>
              <button type="button" title={column.key === 'rank' ? 'Place in pickup order, waiting issues included' : undefined} data-testid={`issue-sort-${column.key}`} onClick={() => onSort(column.key)}>
                {column.label}
                {active && (sort.desc ? <ArrowDown aria-hidden className="h-[11px] w-[11px]" /> : <ArrowUp aria-hidden className="h-[11px] w-[11px]" />)}
              </button>
            </span>
          );
        })}
        <span aria-hidden />
      </div>
    </div>
  );
}
