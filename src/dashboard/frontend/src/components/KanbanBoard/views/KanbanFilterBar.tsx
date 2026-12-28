import { ChevronDown, ChevronRight, Filter, RotateCcw } from 'lucide-react';
import type { CycleFilter } from '../types';
import { TicketsBeingRead } from '../../tickets-being-read/TicketsBeingRead';

interface KanbanFilterBarProps {
  cycleFilter: CycleFilter;
  onCycleFilterChange: (cycle: CycleFilter) => void;
  includeCompleted: boolean;
  onIncludeCompletedChange: (includeCompleted: boolean) => void;
  onRefreshTrackers: () => Promise<void>;
  issueCount: number;
  hasAnyRallyHierarchy: boolean;
  allExpanded: boolean;
  onExpandAllFeatures: () => void;
  onCollapseAllFeatures: () => void;
}

export function KanbanFilterBar({
  cycleFilter,
  onCycleFilterChange,
  includeCompleted,
  onIncludeCompletedChange,
  onRefreshTrackers,
  issueCount,
  hasAnyRallyHierarchy,
  allExpanded,
  onExpandAllFeatures,
  onCollapseAllFeatures,
}: KanbanFilterBarProps) {
  return (
    <div className="flex flex-col gap-2">
      {/* Row 1: Cycle + controls */}
      <div className="flex items-center gap-4 flex-wrap">
        <div className="flex items-center gap-2">
          <Filter className="w-4 h-4 text-muted-foreground" />
          <span className="text-sm font-medium text-muted-foreground">Cycle:</span>
          <div className="flex rounded-lg overflow-hidden border border-border">
            {(['current', 'all', 'backlog', 'canceled'] as CycleFilter[]).map((cycle) => (
              <button
                key={cycle}
                onClick={() => onCycleFilterChange(cycle)}
                className={`px-3 py-1 text-xs font-medium transition-colors ${
                  cycleFilter === cycle
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-background text-foreground/70 hover:text-foreground hover:bg-accent'
                }`}
              >
                {cycle === 'current' ? 'Current' : cycle === 'all' ? 'All' : cycle === 'backlog' ? 'Backlog' : 'Canceled'}
              </button>
            ))}
          </div>
        </div>

        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={includeCompleted}
            onChange={(e) => onIncludeCompletedChange(e.target.checked)}
            className="w-4 h-4 rounded border-border bg-background text-primary focus:ring-ring focus:ring-offset-surface"
          />
          <span className="text-sm font-medium text-muted-foreground">Include closed-out</span>
        </label>

        <button
          onClick={onRefreshTrackers}
          className="flex items-center gap-1 px-2 py-1 text-xs text-muted-foreground hover:text-foreground bg-background border border-border hover:bg-accent rounded-lg transition-colors"
          title="Force refresh all trackers"
        >
          <RotateCcw className="w-3.5 h-3.5" />
        </button>

        <span className="text-sm text-muted-foreground">
          {issueCount} issues
        </span>
        <TicketsBeingRead />

        {/* Expand/Collapse all Rally features — only visible when Rally hierarchy exists */}
        {hasAnyRallyHierarchy && cycleFilter === 'current' && (
          <div className="flex items-center gap-1 ml-auto">
            <button
              onClick={allExpanded ? onCollapseAllFeatures : onExpandAllFeatures}
              className="flex items-center gap-1 px-2 py-1 text-xs text-muted-foreground hover:text-foreground bg-background border border-border hover:bg-accent rounded-lg transition-colors"
              title={allExpanded ? 'Collapse all features' : 'Expand all features'}
            >
              {allExpanded ? (
                <ChevronRight className="w-3.5 h-3.5" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5" />
              )}
              <span>{allExpanded ? 'Collapse' : 'Expand'} all</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
