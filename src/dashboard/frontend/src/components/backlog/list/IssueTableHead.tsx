/**
 * PAN-6397 FR-1, FR-5: the sticky top of the shared issue table. A filter
 * box, "Back to pickup order" while another sort is on, the Sort menu of named
 * orders, and the sortable column header row. Props only.
 */
import type { ReactNode } from 'react';
import { ArrowDown, ArrowUp, Search } from 'lucide-react';
import { BACKLOG_ORDERS, isPickupOrder, type IssueSort, type IssueSortKey } from './backlogRows';
import styles from './issueTable.module.css';

export interface IssueTableHeadProps {
  filter: string;
  onFilter: (text: string) => void;
  placeholder: string;
  sort: IssueSort;
  onSort: (key: IssueSortKey) => void;
  onResetSort: () => void;
  /** One of the named orders of the Sort menu, shown at every width. */
  onPickOrder: (sort: IssueSort) => void;
  /** Extra controls after the filter box. */
  children?: ReactNode;
}

const COLUMNS: ReadonlyArray<{ key: IssueSortKey; label: string; right?: boolean; hint?: string }> = [
  { key: 'rank', label: '#', hint: 'Place in pickup order, waiting issues included' },
  { key: 'id', label: 'Issue' },
  { key: 'title', label: 'Title' },
  { key: 'status', label: 'Status' },
  { key: 'size', label: 'Size', right: true },
  { key: 'age', label: 'Age', right: true, hint: 'How long the issue is open' },
];

/** PAN-6981: the visible Sort menu. A sort that only a column header can set shows as its column. */
function OrderMenu({ sort, onPick }: { sort: IssueSort; onPick: (sort: IssueSort) => void }) {
  const current = BACKLOG_ORDERS.find((order) => order.sort.key === sort.key && order.sort.desc === sort.desc);
  const column = COLUMNS.find((entry) => entry.key === sort.key)?.label ?? sort.key;
  return (
    <label className={styles.orderMenu}>
      Sort
      <select
        data-testid="backlog-sort-select"
        aria-label="Sort issues"
        value={current?.id ?? 'column'}
        onChange={(event) => {
          const picked = BACKLOG_ORDERS.find((order) => order.id === event.target.value);
          if (picked) onPick(picked.sort);
        }}
      >
        {!current && <option value="column" disabled>{`${column}, ${sort.desc ? 'reversed' : 'in order'}`}</option>}
        {BACKLOG_ORDERS.map((order) => <option key={order.id} value={order.id}>{order.label}</option>)}
      </select>
    </label>
  );
}

export function IssueTableHead({ filter, onFilter, placeholder, sort, onSort, onResetSort, onPickOrder, children }: IssueTableHeadProps) {
  const custom = !isPickupOrder(sort);
  return (
    <div className={styles.stick} data-testid="issue-table-head">
      <div className={styles.toolbar}>
        <label className={`${styles.find} field-frame`}>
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
        <OrderMenu sort={sort} onPick={onPickOrder} />
      </div>
      {/* A group of sort buttons, not a table head: the rows below are no table (PAN-8429). */}
      <div className={`${styles.cols} ${styles.head}`} role="group" aria-label="Sort the issues">
        {COLUMNS.map((column) => {
          const active = sort.key === column.key;
          const direction = active ? (sort.desc ? 'descending' : 'ascending') : 'none';
          return (
            <span key={column.key} data-sort={direction} className={column.right ? styles.right : undefined}>
              <button
                type="button"
                title={column.hint}
                // A hidden span would put a space before the comma in Chromium's name.
                aria-label={active ? `${column.label}, ${sort.desc ? 'reversed' : 'in order'}` : undefined}
                data-testid={`issue-sort-${column.key}`}
                onClick={() => onSort(column.key)}
              >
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
