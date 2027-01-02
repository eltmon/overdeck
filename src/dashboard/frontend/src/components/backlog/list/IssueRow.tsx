/**
 * PAN-6397 FR-3: one row of the shared issue table, for a lane row or a
 * backlog row. Rank, id, title, status (dot, headline, rest, the time in this
 * state, at most one action), size, the time open and a ⋯ button. The row is a plain box for the mouse: the
 * title link is its Tab stop and has its name, so Enter or Space on it opens the issue (PAN-8429). The id is a
 * link too, but no Tab stop (PAN-8072);
 * a right-click or ⋯ opens the one context menu of the table (the ⋯ button
 * dispatches a `contextmenu` event on the row, so the surrounding Radix
 * `ContextMenuRoot` opens the same menu a right-click does). Props only, but
 * the two times read the store and the clock themselves (PAN-7616).
 */
import { useId, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { PLAN_AND_START } from '../../../lib/issueStateWords';
import type { Opened } from '../../../lib/issueTimes';
import { IssuePeek } from '../../issue-detail/IssuePeek';
import { IssueAnchor, keepBrowserMenu } from '../../issue-link/IssueAnchor';
import { IssueOpenTime, IssueStateTime } from '../../issue-times/IssueCellTimes';
import type { RowAction, RowStatus } from './rowStatus';
import { RowStatusRest } from './RowStatusRest';
import styles from './issueTable.module.css';

export interface IssueRowProps {
  issueId: string;
  title: string;
  rank: number | null;
  size: string | null;
  status: RowStatus;
  filter: string;
  testId: 'pipeline-row' | 'backlog-row';
  dataAttrs?: Record<string, string>;
  /** The row's hover tooltip (lane rows: the subline, the spend and the last activity). */
  tooltip?: string;
  /** The row of the list, for the open time while the store has no such issue (PAN-7647). */
  opened?: Opened;
  onOpen: (issueId: string) => void;
  onAction?: (action: RowAction) => void;
  onContextMenuOpen: (issueId: string) => void;
  /** The hover card on the number and the title, in place of the row's tooltip there (PAN-8072). */
  peek?: boolean;
}

const ACTION_LABEL: Record<RowAction, string> = { start: 'Start', plan: PLAN_AND_START, unpark: 'Unpark', decide: 'Decide' };

/** Wrap the first case-insensitive match of the filter (or, failing that, of its first matching word) in <mark>. */
export function highlightMatch(text: string, filter: string): ReactNode {
  const needle = filter.trim().toLowerCase();
  if (!needle) return text;
  const lower = text.toLowerCase();
  const candidates = [needle, ...needle.split(/\s+/)].filter(Boolean);
  for (const candidate of candidates) {
    const at = lower.indexOf(candidate);
    if (at < 0) continue;
    return (
      <>
        {text.slice(0, at)}
        <mark className={styles.mark}>{text.slice(at, at + candidate.length)}</mark>
        {text.slice(at + candidate.length)}
      </>
    );
  }
  return text;
}

export function IssueRow({
  issueId, title, rank, size, status, filter, testId, dataAttrs, tooltip, opened, onOpen, onAction, onContextMenuOpen, peek = false,
}: IssueRowProps) {
  const sentence = `${status.headline}${status.rest}`;
  const action = onAction ? status.action : undefined;
  const timesId = useId();

  const openMenuFromButton = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const row = event.currentTarget.closest<HTMLElement>(`[data-testid="${testId}"]`);
    if (!row) return;
    const rect = event.currentTarget.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.bottom,
    }));
  };

  const link = { issueId, onOpen: () => onOpen(issueId) };
  // The row's own tooltip would lie on the card.
  const noTooltip = peek ? '' : undefined;
  const names = (
    <>
      <span className={styles.id} data-cell="id" title={noTooltip}><IssueAnchor {...link} tabIndex={-1} onContextMenu={keepBrowserMenu}>{highlightMatch(issueId, filter)}</IssueAnchor></span>
      <span className={styles.title} data-cell="title" title={noTooltip}><IssueAnchor {...link} aria-label={`${issueId} ${title}: ${sentence}`} aria-describedby={`${timesId}-state ${timesId}-open`}>{highlightMatch(title, filter)}</IssueAnchor></span>
    </>
  );

  return (
    <div
      title={tooltip}
      data-testid={testId}
      className={`${styles.cols} ${styles.row}`}
      {...dataAttrs}
      onClick={() => onOpen(issueId)}
      onContextMenu={() => onContextMenuOpen(issueId)}
    >
      <span className={`${styles.num} ${styles.rankCell}`} data-cell="rank">{rank ?? '–'}</span>
      {peek ? <IssuePeek issueId={issueId}>{names}</IssuePeek> : names}
      <span className={styles.status} data-tone={status.tone} data-cell="status" title={sentence}>
        <span aria-hidden className={styles.dot} />
        <span className={styles.statusText}><b>{status.headline}</b><RowStatusRest status={status} /></span>
        <span id={`${timesId}-state`} className={styles.stateTime}><IssueStateTime issueId={issueId} since={status.since} /></span>
        {action && (
          <button
            type="button"
            data-testid={`row-action-${action}`}
            className={`${styles.action}${action === 'start' ? ` ${styles.actionStrong}` : ''}`}
            onClick={(event) => { event.stopPropagation(); onAction?.(action); }}
          >
            {ACTION_LABEL[action]}
          </button>
        )}
      </span>
      <span className={`${styles.num} ${styles.right} ${styles.sizeCell}`} data-cell="size">{size ?? '–'}</span>
      <span className={`${styles.num} ${styles.right} ${styles.ageCell}`} data-cell="age" id={`${timesId}-open`}><IssueOpenTime issueId={issueId} opened={opened} /></span>
      <button
        type="button"
        aria-label={`Actions for ${issueId}`}
        data-testid="row-menu-button"
        className={styles.dots}
        onClick={openMenuFromButton}
      >
        <MoreHorizontal aria-hidden className="h-[14px] w-[14px]" />
      </button>
    </div>
  );
}
