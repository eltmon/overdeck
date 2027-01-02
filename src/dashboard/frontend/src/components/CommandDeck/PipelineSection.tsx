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
 *
 * PAN-8285, PAN-8573: with `held`, the lanes and the rows are those of
 * `useHeldLanes`. A kept row is dimmed, says what this browser last showed, and
 * offers only to open its issue.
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
import { UNKNOWN_STATUS, type RowStatus } from '../backlog/list/rowStatus';
import styles from '../backlog/list/issueTable.module.css';
import { ContextMenuRoot, ContextMenuTrigger } from '../shared/ContextMenu';
import { useNow } from '../../hooks/useNow';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { issueMoments, type IssueMoments } from '../../lib/issueTimes';
import { issueStateWords } from '../../lib/issueStateWords';
import { derivedForIssue } from '../../lib/pipeline-state';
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
import type { HeldLanes, HeldRow } from './useHeldLanes';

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
  /** The hover card on the number and the title of each row (PAN-8072). */
  peek?: boolean;
  /** The places of the lanes while the page reads (PAN-8285). */
  held?: HeldLanes;
}

interface LaneRow {
  id: string;
  /** Only the memory of this browser knows it. */
  kept: boolean;
  issueId: string;
  /** Empty while nobody has said it. */
  title: string;
  entry?: BucketedFeature;
  needsYou: boolean;
  status: RowStatus;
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
  peek,
  held,
}: PipelineSectionProps) {
  const { formatCost } = useMoneyFormat();
  const now = useNow(60_000).getTime();
  const issuesRaw = useDashboardStore((state) => state.issuesRaw);
  const derivedById = useDashboardStore((state) => state.derivedIssueStateByIssueId);
  // The last right-clicked issue stays the menu's owner after the menu
  // closes, so a dialog-backed item's dialog (held in that owner) survives;
  // `menuOpen` only drives the row highlight.
  const [menuIssueId, setMenuIssueId] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const text = filter.trim();
  const options = { agentsPending };

  const rowOf = ({ id, entry, title = '', word, kept = false }: HeldRow): LaneRow => {
    const issueId = entry?.feature.issueId ?? id;
    const node = nodeById.get(id);
    const needsYou = needsYouIssueIds.has(id);
    const issue = issueByIdentifier(issuesRaw, issueId);
    const derived = entry ? entry.derived : derivedForIssue(derivedById, { identifier: issueId });
    const status = entry ? pipelineRowStatus(entry, needsYou, options, { issue, now })
      : derived ? { ...UNKNOWN_STATUS, headline: issueStateWords({ derived, issue, standing: null, now }).text }
        : { ...UNKNOWN_STATUS, headline: word ?? '–' };
    return {
      id,
      kept,
      issueId,
      title,
      entry,
      needsYou,
      status,
      // An issue in flight has left the line, so it has no number (PAN-6396).
      rank: node?.place === undefined && node && Number.isFinite(node.rank) ? node.rank : null,
      size: node?.size || null,
      score: node?.score ?? null,
      moments: issueMoments(issueId, derived, issue ?? entry?.feature, status.since),
    };
  };
  const allGroups: { key: string; title: string; rows: HeldRow[]; count?: number | '–' }[] = held?.held ? held.groups
    : groupPipelineEntries(entries, options).map(({ key, title, entries: own }) => ({ key, title, rows: own.map((entry) => ({ id: entry.feature.issueId.toUpperCase(), entry, title: entry.feature.title })) }));
  const groups = allGroups
    .map((group, laneIndex) => {
      const rows = group.rows.map(rowOf).filter((row) => matchesFilter(row.issueId, row.title, text));
      if (!isPickupOrder(sort)) {
        const sortable = (row: LaneRow) => ({
          number: issueNumberOf(row.issueId),
          title: row.title,
          rank: row.rank,
          statusOrder: laneIndex,
          headline: row.status.headline,
          sizeOrder: sizeOrderOf(row.size),
          moments: row.moments,
          score: row.score,
        });
        rows.sort((a, b) => compareSortable(sortable(a), sortable(b), sort));
      }
      return { key: group.key, title: group.title, rows, count: group.count ?? rows.length };
    })
    .filter((group) => group.rows.length > 0);
  const hasReview = groups.some((group) => group.key === 'review');
  // groupPipelineEntries always returns the Building, In review and Ready groups, so ask for entries.
  const anyInFlight = allGroups.some((group) => group.rows.length > 0);

  const menu = menuIssueId ? <BacklogRowContextMenu key={menuIssueId} issueId={menuIssueId} /> : null;

  if (groups.length === 0 && held?.held) {
    return <div ref={inReviewRef} className={styles.empty} data-testid="running-unknown">Reading what is running…</div>;
  }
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
                <b>{group.title}</b> · {group.count}
              </div>
              {group.rows.map(({ id, kept, issueId, title, entry, needsYou, status, rank, size }) => {
                let tooltip = kept ? 'As this browser last showed it' : undefined;
                if (entry) {
                  const cost = issueCosts[issueId];
                  const last = lastActivityAt(entry);
                  const activity = last > 0 ? `Last active ${formatRelativeTime(new Date(last), new Date(now))}` : 'No recorded activity';
                  tooltip = `${sublineFor(entry, options)}${cost === undefined ? '' : ` · spent ${formatCost(cost)}`}\n${activity}`;
                }
                return (
                  <IssueRow
                    key={id}
                    issueId={issueId}
                    title={title || (held?.held ? 'Reading…' : issueId)}
                    rank={rank}
                    size={size}
                    status={status}
                    filter={text}
                    testId="pipeline-row"
                    tooltip={tooltip}
                    opened={entry?.feature}
                    dataAttrs={{
                      'data-issue-id': issueId,
                      'data-lane': group.key,
                      ...(entry ? { 'data-phase': entry.phase } : {}),
                      ...(kept ? { 'data-kept': 'true' } : {}),
                      'data-needs-you': String(needsYou),
                      'data-menu-open': String(menuOpen && menuIssueId === issueId),
                    }}
                    onOpen={onOpenIssue}
                    onContextMenuOpen={kept ? undefined : setMenuIssueId}
                    peek={peek}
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
