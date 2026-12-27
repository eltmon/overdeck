/**
 * IssuesFilterMenu — the Issues pane's filter button (PAN-5293 F-D17, PAN-7480):
 * issues with any agent, one that is alive or one that failed, the order of the
 * rows (PAN-7616), plus a Planned checkbox for spec-only planned issues. A dot
 * marks a choice that is not the default, and the tooltip names it.
 */

import { useRef, useState } from 'react';
import { Check, ListFilter } from 'lucide-react';
import type { TreeSessionFilter } from '../CommandDeck/ProjectTree/FeatureItem';
import { usePlannedBacklogVisibility } from '../../hooks/usePlannedBacklogVisibility';
import { ISSUE_TIME_ORDERS } from '../../lib/issueTimes';
import { useListOnScreen, type IssueListOrder } from '../../lib/leftLists';
import { MenuItemButton, MenuOverlay, MenuSeparator, MenuSurface } from '../shared/ContextMenu';

const FILTER_LABELS: Record<TreeSessionFilter, string> = { all: 'All', alive: 'Alive', failed: 'Failed' };

const SORT_LABELS: ReadonlyArray<readonly [IssueListOrder, string]> = [['default', 'Project order'], ...ISSUE_TIME_ORDERS];

export interface IssuesFilterMenuProps {
  selectedProject: string;
  filter: TreeSessionFilter;
  onFilterChange: (filter: TreeSessionFilter) => void;
  sort: IssueListOrder;
  onSortChange: (sort: IssueListOrder) => void;
}

export function IssuesFilterMenu({ selectedProject, filter, onFilterChange, sort, onSortChange }: IssuesFilterMenuProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const onScreen = useListOnScreen(selectedProject, 'issues');
  if (open && !onScreen) setOpen(false);
  const showPlannedBacklog = usePlannedBacklogVisibility((state) => state.showPlannedBacklog);
  const toggleShowPlannedBacklog = usePlannedBacklogVisibility((state) => state.toggleShowPlannedBacklog);
  const choices = [
    ...(filter !== 'all' ? [`Agents: ${FILTER_LABELS[filter]}`] : []),
    ...(sort !== 'default' ? [`Sort: ${SORT_LABELS.find(([value]) => value === sort)![1]}`] : []),
  ];
  const chosen = choices.length > 0;
  const name = chosen ? `Filter issues, now ${choices.join(', ')}` : 'Filter issues';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="issues-filter"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={name}
        title={name}
        onClick={() => setOpen((v) => !v)}
        className="list-row relative flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground"
      >
        <ListFilter aria-hidden className="h-3.5 w-3.5" />
        {chosen && <span aria-hidden data-testid="issues-filter-dot" className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-primary" />}
      </button>
      {open && (
        <>
          <MenuOverlay onClick={() => setOpen(false)} />
          <MenuSurface
            aria-label="Filter issues"
            onClose={() => setOpen(false)}
            returnFocusRef={triggerRef}
            anchorRef={triggerRef}
            anchorSide="bottom-end"
            className="fixed z-[1000] w-[180px]"
          >
            <div role="group" aria-label="Agents">
              <p aria-hidden className="px-3 pt-1.5 pb-0.5 text-[11px] font-medium text-muted-foreground">Agents</p>
              {(Object.keys(FILTER_LABELS) as TreeSessionFilter[]).map((value) => (
                <MenuItemButton
                  key={value}
                  role="menuitemradio"
                  aria-checked={filter === value}
                  onClick={() => { onFilterChange(value); setOpen(false); }}
                >
                  {FILTER_LABELS[value]}
                  {filter === value && <Check aria-hidden size={14} className="ml-auto" />}
                </MenuItemButton>
              ))}
            </div>
            <MenuSeparator />
            <div role="group" aria-label="Sort">
              <p aria-hidden className="px-3 pt-1.5 pb-0.5 text-[11px] font-medium text-muted-foreground">Sort</p>
              {SORT_LABELS.map(([value, label]) => (
                <MenuItemButton key={value} role="menuitemradio" aria-checked={sort === value} onClick={() => { onSortChange(value); setOpen(false); }}>
                  {label}
                  {sort === value && <Check aria-hidden size={14} className="ml-auto" />}
                </MenuItemButton>
              ))}
            </div>
            <MenuSeparator />
            <MenuItemButton
              role="menuitemcheckbox"
              aria-checked={showPlannedBacklog}
              data-testid="planned-backlog-toggle"
              title="Show spec-only planned items (planned_backlog)"
              onClick={toggleShowPlannedBacklog}
            >
              Planned
              {showPlannedBacklog && <Check aria-hidden size={14} className="ml-auto" />}
            </MenuItemButton>
          </MenuSurface>
        </>
      )}
    </>
  );
}
