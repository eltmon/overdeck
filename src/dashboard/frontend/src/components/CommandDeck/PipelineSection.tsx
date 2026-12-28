/**
 * PAN-6397 FR-2, FR-3, FR-5, FR-15: the lanes of Project Home's Pipeline
 * card, in the shared issue table (`components/backlog/list`).
 *
 * Only non-empty lanes render, in the order building, review, ready,
 * stalled, parents (PAN-5294 G-D5). Each lane has a header `<title> ·
 * <count>` and one shared `IssueRow` per issue. In pickup order the rows keep
 * their most-recent-activity order (D-8); a column sort reorders them inside
 * each lane. While agent data is pending, the Stalled lane claims nothing and
 * no row reads stalled or no agent (FR-15). One context menu serves every
 * lane row: the shared issue menu, without the backlog Pickup section.
 */
import { useState, type Ref } from 'react';
import { BacklogRowContextMenu } from '../backlog/BacklogRowContextMenu';
import type { SequenceNode } from '../backlog/sequence';
import { IssueRow } from '../backlog/list/IssueRow';
import {
  compareSortable,
  isPickupOrder,
  issueNumberOf,
  matchesFilter,
  sizeOrderOf,
  type IssueSort,
} from '../backlog/list/backlogRows';
import styles from '../backlog/list/issueTable.module.css';
import { ContextMenuRoot, ContextMenuTrigger } from '../shared/ContextMenu';
import { useNow } from '../../hooks/useNow';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { issueMoments, type IssueMoments } from '../../lib/issueTimes';
import { issueByIdentifier } from '../../lib/selectors/issueIndex';
import { useDashboardStore } from '../../lib/store';
import { useMoneyFormat } from '../../lib/displayCurrency';
import {
  groupPipelineEntries,
  lastActivityAt,
  pipelineRowStatus,
  sublineFor,
  type BucketedFeature,
} from './pipeline-helpers';
import { keptWords, scanTime, SCAN_WORDS, type ProjectScanGap } from './projectScan';
import { NextTry } from './NextTry';

const NO_NEEDS_YOU: ReadonlySet<string> = new Set();

export const NO_ISSUES_IN_FLIGHT = 'No issues in flight.';
export const NO_ISSUES_IN_FLIGHT_REST = 'and it shows here as it is built, reviewed and merged.';

export interface PipelineSectionProps {
  entries: readonly BucketedFeature[];
  issueCosts: Record<string, number>;
  /** Upper-cased issue ids the Needs-you list names (PAN-5294 G-D6). */
  needsYouIssueIds?: ReadonlySet<string>;
  /** Attached to the In review lane so the In review fact can scroll to it; else to the section. */
  inReviewRef?: Ref<HTMLDivElement>;
  /** FR-15: the session trees have not answered yet. */
  agentsPending: boolean;
  /** PAN-7251: the list may miss issues, so an empty one does not mean that none is in flight. */
  scan?: ProjectScanGap;
  /** With `scan`: when the rows from before the server's start were read. */
  keptAt?: string;
  /** With `scan`: when the server asks GitHub again. */
  nextTryAt?: string;
  filter: string;
  sort: IssueSort;
  /** Sequence nodes by upper-cased issue id: the rank and size columns. */
  nodeById: ReadonlyMap<string, SequenceNode>;
  onOpenIssue: (issueId: string) => void;
  /** Opens the Start an issue dialog from the empty line. */
  onStartIssue?: () => void;
  /** The issue the page's side panel shows (the Backlog page). */
  selectedIssueId?: string | null;
}

interface LaneRow {
  entry: BucketedFeature;
  needsYou: boolean;
  status: ReturnType<typeof pipelineRowStatus>;
  rank: number | null;
  size: string | null;
  score: number | null;
  moments: IssueMoments;
}

export function PipelineSection({
  entries,
  issueCosts,
  needsYouIssueIds = NO_NEEDS_YOU,
  inReviewRef,
  agentsPending,
  scan,
  keptAt,
  nextTryAt,
  filter,
  sort,
  nodeById,
  onOpenIssue,
  onStartIssue,
  selectedIssueId = null,
}: PipelineSectionProps) {
  const { formatCost } = useMoneyFormat();
  const now = useNow(60_000).getTime();
  const issuesRaw = useDashboardStore((state) => state.issuesRaw);
  // The last right-clicked issue stays the menu's owner after the menu
  // closes, so a dialog-backed item's dialog (held in that owner) survives;
  // `menuOpen` only drives the row highlight.
  const [menuIssueId, setMenuIssueId] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const text = filter.trim();
  const options = { agentsPending };

  const allGroups = groupPipelineEntries(entries, options);
  const groups = allGroups
    .map((group, laneIndex) => {
      const rows: LaneRow[] = group.entries
        .filter((entry) => matchesFilter(entry.feature.issueId, entry.feature.title ?? '', text))
        .map((entry) => {
          const node = nodeById.get(entry.feature.issueId.toUpperCase());
          const needsYou = needsYouIssueIds.has(entry.feature.issueId.toUpperCase());
          const issue = issueByIdentifier(issuesRaw, entry.feature.issueId);
          const status = pipelineRowStatus(entry, needsYou, options, { issue, now });
          return {
            entry,
            needsYou,
            status,
            // An issue in flight has left the line, so it has no number (PAN-6396).
            rank: node?.place === undefined && node && Number.isFinite(node.rank) ? node.rank : null,
            size: node?.size || null,
            score: node?.score ?? null,
            moments: issueMoments(entry.feature.issueId, entry.derived, issue ?? entry.feature, status.since),
          };
        });
      if (!isPickupOrder(sort)) {
        const sortable = (row: LaneRow) => ({
          number: issueNumberOf(row.entry.feature.issueId),
          title: row.entry.feature.title ?? '',
          rank: row.rank,
          statusOrder: laneIndex,
          headline: row.status.headline,
          sizeOrder: sizeOrderOf(row.size),
          moments: row.moments,
          score: row.score,
        });
        rows.sort((a, b) => compareSortable(sortable(a), sortable(b), sort));
      }
      return { key: group.key, title: group.title, rows };
    })
    .filter((group) => group.rows.length > 0);
  const hasReview = groups.some((group) => group.key === 'review');
  // groupPipelineEntries always returns the Building, In review and Ready groups, so ask for entries.
  const anyInFlight = allGroups.some((group) => group.entries.length > 0);

  const menu = menuIssueId ? <BacklogRowContextMenu key={menuIssueId} issueId={menuIssueId} /> : null;

  if (groups.length === 0) {
    return (
      <ContextMenuRoot onOpenChange={setMenuOpen}>
      <div ref={inReviewRef} className={styles.empty} data-testid="pipeline-empty">
        {text && anyInFlight ? (
          `No issue in flight matches “${text}”.`
        ) : scan ? (
          nextTryAt ? (
            keptAt ? <>No issue in flight as of {scanTime(keptAt)}, <NextTry at={nextTryAt} />.</> : <NextTry at={nextTryAt} sentence />
          ) : keptAt ? `No issue in flight ${keptWords(scan, keptAt)}.` : SCAN_WORDS[scan].line
        ) : (
          <>
            {NO_ISSUES_IN_FLIGHT}{' '}
            {onStartIssue ? (
              <button type="button" className={styles.linkButton} data-testid="pipeline-start-issue" onClick={onStartIssue}>
                Start an issue
              </button>
            ) : 'Start an issue'}{' '}
            {NO_ISSUES_IN_FLIGHT_REST}
          </>
        )}
      </div>
      {menu}
      </ContextMenuRoot>
    );
  }

  return (
    <ContextMenuRoot onOpenChange={setMenuOpen}>
      <ContextMenuTrigger asChild>
        <div ref={hasReview ? undefined : inReviewRef} data-testid="pipeline-lanes">
          {groups.map((group) => (
            <div
              key={group.key}
              role="region"
              aria-label={`${group.title} lane`}
              data-phase-group={group.key}
              ref={group.key === 'review' ? inReviewRef : undefined}
            >
              <div className={styles.lane}>
                <b>{group.title}</b> · {group.rows.length}
              </div>
              {group.rows.map(({ entry, needsYou, status, rank, size }) => {
                const { feature } = entry;
                const cost = issueCosts[feature.issueId];
                const last = lastActivityAt(entry);
                const activity = last > 0 ? `Last active ${formatRelativeTime(new Date(last), new Date(now))}` : 'No recorded activity';
                const tooltip = `${sublineFor(entry, options)}${cost === undefined ? '' : ` · spent ${formatCost(cost)}`}\n${activity}`;
                return (
                  <IssueRow
                    key={feature.issueId}
                    issueId={feature.issueId}
                    title={feature.title ?? feature.issueId}
                    rank={rank}
                    size={size}
                    status={status}
                    filter={text}
                    testId="pipeline-row"
                    selected={feature.issueId === selectedIssueId}
                    tooltip={tooltip}
                    opened={feature}
                    dataAttrs={{
                      'data-issue-id': feature.issueId,
                      'data-lane': group.key,
                      'data-phase': entry.phase,
                      'data-needs-you': String(needsYou),
                      'data-menu-open': String(menuOpen && menuIssueId === feature.issueId),
                    }}
                    onOpen={onOpenIssue}
                    onContextMenuOpen={setMenuIssueId}
                  />
                );
              })}
            </div>
          ))}
        </div>
      </ContextMenuTrigger>
      {menu}
    </ContextMenuRoot>
  );
}
