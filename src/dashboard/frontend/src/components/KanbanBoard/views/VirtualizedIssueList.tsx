/**
 * PAN-6446: the Kanban list views (all, backlog, canceled) as one virtualized
 * list. Groups flatten into header rows and issue rows under one scroll
 * element, so a board with hundreds of issues mounts only the rows in view.
 */
import { useEffect, useRef, type ReactNode } from 'react';
import { useVirtualList } from '../../../lib/useVirtualList';
import type { Agent, Issue } from '../../../types';
import type { IssueCost } from '../types';
import { ListIssueRow } from '../cards';

export interface VirtualizedIssueGroup {
  key: string;
  header: ReactNode;
  issues: Issue[];
}

type FlatRow =
  | { kind: 'header'; key: string; group: VirtualizedIssueGroup }
  | { kind: 'issue'; key: string; group: VirtualizedIssueGroup; issue: Issue };

const HEADER_ESTIMATE = 48;
const ROW_ESTIMATE = 54;

export function VirtualizedIssueList({
  groups,
  emptyMessage,
  issueWorkAgentsById,
  agents,
  specialists,
  issueCosts,
  costsLoading,
  selectedIssue,
  onSelectIssue,
  onPlan,
  isBulkSelected,
  onBulkToggle,
}: {
  groups: VirtualizedIssueGroup[];
  emptyMessage?: string;
  issueWorkAgentsById: Map<string, Agent[]>;
  agents: Agent[];
  specialists: Agent[];
  issueCosts: Record<string, IssueCost>;
  costsLoading?: boolean;
  selectedIssue: string | null | undefined;
  onSelectIssue: (id: string | null) => void;
  onPlan: (issue: Issue) => void;
  isBulkSelected: (id: string) => boolean;
  onBulkToggle: (id: string) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const rows: FlatRow[] = [];
  for (const group of groups) {
    rows.push({ kind: 'header', key: `header:${group.key}`, group });
    for (const issue of group.issues) rows.push({ kind: 'issue', key: `issue:${group.key}:${issue.id}`, group, issue });
  }
  const list = useVirtualList({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => rows[index]!.key,
    estimateSize: (index) => (rows[index]!.kind === 'header' ? HEADER_ESTIMATE : ROW_ESTIMATE),
    overscan: 8,
  });

  // A row selected from search must be mounted before it can scroll itself in.
  const selectedIndex = selectedIssue
    ? rows.findIndex((row) => row.kind === 'issue' && row.issue.identifier === selectedIssue)
    : -1;
  const { scrollToIndex } = list;
  useEffect(() => {
    if (selectedIndex >= 0) scrollToIndex(selectedIndex, { align: 'auto' });
  }, [selectedIndex, scrollToIndex]);

  if (groups.length === 0) {
    return emptyMessage ? <div className="text-center py-12 text-muted-foreground">{emptyMessage}</div> : null;
  }

  return (
    <div ref={scrollRef} data-component="virtualized-issue-list" className="@container max-h-[calc(100vh-220px)] overflow-y-auto pb-4">
      <div className="relative w-full" style={{ height: list.totalSize }}>
        {list.virtualItems.map((item) => {
          const row = rows[item.index]!;
          return (
            <div
              key={item.key}
              ref={list.measureElement}
              data-index={item.index}
              data-group={row.group.key}
              data-row-kind={row.kind}
              className={row.kind === 'header' ? 'bg-card px-4 py-3 border-b border-border' : 'bg-card'}
              style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${item.start}px)` }}
            >
              {row.kind === 'header' ? row.group.header : (
                <ListIssueRow
                  issue={row.issue}
                  issueWorkAgentsById={issueWorkAgentsById}
                  agents={agents}
                  specialists={specialists}
                  issueCosts={issueCosts}
                  costsLoading={costsLoading}
                  selectedIssue={selectedIssue}
                  onSelectIssue={onSelectIssue}
                  onPlan={onPlan}
                  isBulkSelected={isBulkSelected(row.issue.identifier)}
                  onBulkToggle={() => onBulkToggle(row.issue.identifier)}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
