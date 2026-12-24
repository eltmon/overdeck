/**
 * PAN-6397 FR-6 to FR-8, FR-10, FR-11: the backlog area of the shared issue
 * table. A bar (heading, one chip per status group plus All with the counts
 * of the rows that pass the filter, Taller/Shorter list, Backlog page), the
 * "will not start" note, and a virtualized region that scrolls in place.
 * One context menu serves every row: the Pickup items, then the shared issue
 * menu. Props only. The Backlog page mounts it with `variant="page"`: the rows
 * scroll with the page, and the note and the links are left out, because the
 * page's facts row says the same (PAN-6396).
 */
import { useRef, useState } from 'react';
import { findScrollParent, useVirtualList } from '../../../lib/useVirtualList';
import { BacklogRowContextMenu } from '../BacklogRowContextMenu';
import { ContextMenuRoot, ContextMenuTrigger } from '../../shared/ContextMenu';
import { BacklogPickupMenuItems } from './BacklogPickupMenuItems';
import { IssueRow } from './IssueRow';
import { groupCounts, matchesFilter, regionItems, willNotStartCount, type BacklogRow, type BacklogSectionKey, type IssueSort, type RegionItem } from './backlogRows';
import { BACKLOG_GROUPS, type BacklogGroupKey, type RowAction } from './rowStatus';
import styles from './issueTable.module.css';

export interface BacklogPanelProps {
  rows: BacklogRow[];
  filter: string;
  onClearFilter: () => void;
  sort: IssueSort;
  onOpenIssue: (issueId: string) => void;
  onRowAction: (row: BacklogRow, action: RowAction) => void;
  /** Opens the /backlog page; the "Backlog page" link shows only when given. */
  onOpenBacklogPage?: () => void;
  variant?: 'home' | 'page';
  /** The status group on show, when the page controls it. */
  chip?: BacklogGroupKey | 'all';
  onChip?: (chip: BacklogGroupKey | 'all') => void;
  /** A short sentence at the right end of a section's header. */
  sectionNotes?: Partial<Record<BacklogSectionKey, string>>;
  /** The issue the page's side panel shows. */
  selectedIssueId?: string | null;
}

const GROUP_ROW_HEIGHT = 28;
const ROW_HEIGHT = 37;

export function willNotStartNote(n: number): string {
  return n === 1
    ? '1 planned issue will not start. Nobody has released it, and it is in no active order book.'
    : `${n} planned issues will not start. Nobody has released them, and they are in no active order book.`;
}

function emptyChipText(chip: BacklogGroupKey | 'all'): string {
  const label = BACKLOG_GROUPS.find((g) => g.key === chip)?.label;
  return label ? `No backlog issue is in ${label}.` : 'Every backlog issue of this project is in flight or done.';
}

function itemKey(item: RegionItem): string {
  return item.kind === 'group' ? `group:${item.key}` : item.row.issueId;
}

export function BacklogPanel({
  rows, filter, onClearFilter, sort, onOpenIssue, onRowAction, onOpenBacklogPage,
  variant = 'home', chip: chipProp, onChip, sectionNotes, selectedIssueId = null,
}: BacklogPanelProps) {
  const [ownChip, setOwnChip] = useState<BacklogGroupKey | 'all'>('all');
  const chip = chipProp ?? ownChip;
  const setChip = onChip ?? setOwnChip;
  const onPage = variant === 'page';
  const [tall, setTall] = useState(false);
  // The last right-clicked row stays the menu's owner after the menu closes:
  // a dialog-backed item (Plan…, Message agent, …) keeps its dialog state in
  // that owner, so clearing it on close would unmount the dialog. A new
  // right-click replaces it (keyed by issue id). `menuOpen` only drives the
  // row highlight.
  const [menuRow, setMenuRow] = useState<BacklogRow | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const regionRef = useRef<HTMLDivElement>(null);

  const text = filter.trim();
  const passing = text ? rows.filter((row) => matchesFilter(row.issueId, row.title, text)) : rows;
  const counts = groupCounts(passing);
  const items = regionItems(passing, { sort, chip });
  const notReleased = willNotStartCount(rows);
  const showNote = !onPage && notReleased > 0 && !text && chip !== 'notReleased';
  const openMenuFor = (issueId: string) => {
    const row = rows.find((candidate) => candidate.issueId === issueId);
    if (row) setMenuRow(row);
  };

  // PAN-6446: useVirtualList is the one way to virtualize a dashboard list;
  // it measures each row, so two-line rows (58 px) size themselves.
  const list = useVirtualList({
    count: items.length,
    getScrollElement: () => (onPage ? findScrollParent(regionRef.current) : regionRef.current),
    getListElement: onPage ? () => regionRef.current : undefined,
    estimateSize: (index) => (items[index]?.kind === 'group' ? GROUP_ROW_HEIGHT : ROW_HEIGHT),
    getItemKey: (index) => (items[index] ? itemKey(items[index]) : index),
    overscan: 10,
  });

  const chipButton = (key: BacklogGroupKey | 'all', label: string, count: number) => (
    <button
      key={key}
      type="button"
      className={styles.chip}
      aria-pressed={chip === key}
      data-testid={`backlog-chip-${key}`}
      onClick={() => setChip(key)}
    >
      {key === 'notReleased' && count > 0 && <span aria-hidden className={styles.needDot} data-testid="backlog-chip-needs-you" />}
      {label}
      <span>{count}</span>
    </button>
  );

  return (
    <section aria-label="Backlog" data-testid="backlog-panel">
      <div className={styles.bar}>
        <h3>Backlog <span>{passing.length}</span></h3>
        {chipButton('all', 'All', passing.length)}
        {BACKLOG_GROUPS.map((group) => chipButton(group.key, group.label, counts[group.key]))}
        {!onPage && <span className={styles.barLinks}>
          <button type="button" className={styles.lnk} data-testid="backlog-taller" onClick={() => setTall((v) => !v)}>
            {tall ? 'Shorter list' : 'Taller list'}
          </button>
          {onOpenBacklogPage && (
            <button type="button" className={styles.lnk} data-testid="backlog-page-link" onClick={onOpenBacklogPage}>
              Backlog page
            </button>
          )}
        </span>}
      </div>

      {showNote && (
        <div className={styles.note} data-testid="backlog-will-not-start">
          <span aria-hidden className={styles.needDot} />
          <span>{willNotStartNote(notReleased)}</span>
          <button type="button" className={styles.linkButton} onClick={() => setChip('notReleased')}>
            Show the {notReleased}
          </button>
        </div>
      )}

      <ContextMenuRoot onOpenChange={setMenuOpen}>
      {items.length === 0 ? (
        <div className={styles.state} data-testid="backlog-no-match">
          <span>
            {text ? `No backlog issue matches “${text}”.` : emptyChipText(chip)}
          </span>
          <button
            type="button"
            className={styles.linkButton}
            onClick={() => { onClearFilter(); setChip('all'); }}
          >
            {text ? 'Clear the filter' : 'Show all'}
          </button>
        </div>
      ) : (
          <ContextMenuTrigger asChild>
            <div
              ref={regionRef}
              className={onPage ? undefined : `${styles.region}${tall ? ` ${styles.regionTall}` : ''}`}
              data-testid="backlog-region"
              data-tall={tall ? 'true' : 'false'}
            >
              <div style={{ height: list.totalSize, position: 'relative' }}>
                {list.virtualItems.map((virtual) => {
                  const item = items[virtual.index];
                  if (!item) return null;
                  return (
                    <div
                      key={virtual.key}
                      data-index={virtual.index}
                      ref={list.measureElement}
                      style={{ position: 'absolute', top: 0, left: 0, right: 0, transform: `translateY(${virtual.start}px)` }}
                    >
                      {item.kind === 'group' ? (
                        <div className={styles.lane} data-testid="backlog-group" data-group={item.key}>
                          <b>{item.label}</b> · {item.count}
                          {sectionNotes?.[item.key] && <span className={styles.laneNote}>{sectionNotes[item.key]}</span>}
                        </div>
                      ) : (
                        <IssueRow
                          issueId={item.row.issueId}
                          title={item.row.title}
                          rank={item.row.rank}
                          size={item.row.size}
                          age={item.row.age}
                          ageTitle={item.row.ageTitle}
                          status={item.row.status}
                          filter={text}
                          testId="backlog-row"
                          selected={item.row.issueId === selectedIssueId}
                          tooltip={item.row.why || undefined}
                          dataAttrs={{ 'data-issue-id': item.row.issueId, 'data-group': item.row.group, 'data-menu-open': String(menuOpen && menuRow?.issueId === item.row.issueId) }}
                          onOpen={onOpenIssue}
                          onAction={(action) => onRowAction(item.row, action)}
                          onContextMenuOpen={openMenuFor}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </ContextMenuTrigger>
      )}
        {menuRow ? (
          <BacklogRowContextMenu
            key={menuRow.issueId}
            issueId={menuRow.issueId}
            leading={<BacklogPickupMenuItems issueId={menuRow.issueId} group={menuRow.group} facts={menuRow.facts} />}
          />
        ) : null}
      </ContextMenuRoot>
    </section>
  );
}
