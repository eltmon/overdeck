/** One quiet line of the Issues pane that opens a group under it: "Merged, nothing to do 6" (PAN-7480 FR-5). */
import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import styles from './issueRow.module.css';

export function FoldedLine({ testId, label, count, open, onToggle, dot = false, end }: {
  testId: string;
  label: string;
  count: number;
  open: boolean;
  /** Absent: the group is always open and the line is its heading. */
  onToggle?: () => void;
  /** A row in the closed group needs a person. */
  dot?: boolean;
  /** Controls beside the line. */
  end?: ReactNode;
}) {
  const content = (
    <>
      {label}
      <span data-testid={`${testId}-count`} className="tabular-nums">{count}</span>
      {dot && <span aria-hidden data-testid={`${testId}-dot`} className="h-[7px] w-[7px] rounded-full bg-state-needs-you" />}
    </>
  );
  return (
    <div className="flex items-end">
      {onToggle ? (
        <button
          type="button"
          data-testid={testId}
          aria-expanded={open}
          aria-label={`${label}, ${count}${dot ? ', needs you' : ''}`}
          onClick={onToggle}
          className={styles.line}
        >
          <ChevronRight aria-hidden className={`h-3 w-3 shrink-0 ${open ? 'rotate-90' : ''}`} />
          {content}
        </button>
      ) : (
        <h3 data-testid={testId} className={styles.line}>{content}</h3>
      )}
      {end}
    </div>
  );
}
