/**
 * Canceled cycle view — list grouped by cancellation type.
 * Extracted from KanbanBoard.tsx (file-size ratchet; PAN-2908 C-BOARD).
 */
import { X } from 'lucide-react';
import type { Issue, Agent } from '../../types';
import type { IssueCost } from './types';
import { VirtualizedIssueList } from './views';

type CanceledGroup = { name: string; issues: Issue[] };

export function CanceledListView({
  groups,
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
  groups: CanceledGroup[];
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
  // PAN-6446: rendered through the shared virtualized list.
  return (
    <VirtualizedIssueList
      groups={groups.map((group) => ({
        key: group.name,
        issues: group.issues,
        header: (
          <div className="flex items-center gap-2">
            <X className="w-4 h-4 text-destructive-foreground" />
            <h3 className="font-semibold text-foreground">{group.name}</h3>
            <span className="text-sm text-muted-foreground">({group.issues.length})</span>
          </div>
        ),
      }))}
      emptyMessage="No canceled issues"
      issueWorkAgentsById={issueWorkAgentsById}
      agents={agents}
      specialists={specialists}
      issueCosts={issueCosts}
      costsLoading={costsLoading}
      selectedIssue={selectedIssue}
      onSelectIssue={onSelectIssue}
      onPlan={onPlan}
      isBulkSelected={isBulkSelected}
      onBulkToggle={onBulkToggle}
    />
  );
}
