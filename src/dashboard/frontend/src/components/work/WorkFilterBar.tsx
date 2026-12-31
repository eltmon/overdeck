/**
 * The one filter bar of Work (PAN-8035). Board and List show it at the same place, and each control
 * writes the address (`lib/work/workFilters.ts`), so a change of the layout keeps every filter.
 * With "Canceled" the groups and the switches do not apply, with "Flywheel" also not the order: what
 * does not apply is hidden and keeps its value. On a narrow page the groups, the switches and the order
 * are behind "Filters", because they would leave no room for the issues; the line above names what is set.
 */
import { useQueryClient } from '@tanstack/react-query';
import { RotateCcw, SlidersHorizontal } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';

import { ISSUE_TIME_ORDERS } from '../../lib/issueTimes';
import { refreshDashboardState } from '../../lib/refresh-dashboard-state';
import { cn } from '../../lib/utils';
import { WORK_GROUP_IDS, type WorkFilters, type WorkGrouping, type WorkShow } from '../../lib/work/workFilters';
import { WORK_GROUP_TITLES, type WorkSelection } from '../../lib/work/workIssues';
import { setWorkFilter } from '../../lib/work/workRoute';
import { TicketsBeingRead } from '../tickets-being-read/TicketsBeingRead';

export type WorkLayout = 'board' | 'list';

const SHOWS: ReadonlyArray<readonly [WorkShow | null, string]> = [[null, 'Current'], ['flywheel', 'Flywheel'], ['canceled', 'Canceled']];
const SWITCHES = [
  ['blocked', 'Blocked', 'Its pull request has red checks or a conflict'],
  ['noPr', 'Not ready to merge', 'Its pull request is open, and the review or the checks are not done'],
  ['ready', 'Ready to start', 'Not started, and marked as ready'],
  ['closedOut', 'Include closed-out', 'Also show the issues that were closed out'],
] as const satisfies ReadonlyArray<readonly [keyof WorkFilters, string, string]>;

const change = (filters: Partial<WorkFilters>) => setWorkFilter({ filters });

function Segment({ pressed, onClick, children, testId }: { pressed: boolean; onClick: () => void; children: ReactNode; testId: string }) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        'whitespace-nowrap rounded-[calc(var(--radius-sm)-2px)] px-[9px] py-[5px] text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground',
        pressed && 'bg-accent text-foreground',
      )}
    >
      {children}
    </button>
  );
}

const SEGMENTS = 'flex flex-wrap items-center gap-[4px] rounded-[var(--radius-sm)] border border-border bg-card p-[2px]';
const SELECT = 'h-[28px] rounded-[var(--radius-sm)] border border-border bg-card px-[6px] text-[11px] text-foreground';

function Choice({ label, name, value, options, onChange, testId }: {
  label: string; name: string; value: string; options: ReadonlyArray<readonly [string, string]>; onChange: (value: string) => void; testId: string;
}) {
  return (
    <label className="flex items-center gap-[6px] text-[11px] font-medium text-muted-foreground">
      {label}
      <select data-testid={testId} aria-label={name} value={value} onChange={(event) => onChange(event.target.value)} className={SELECT}>
        {options.map(([option, text]) => <option key={option} value={option}>{text}</option>)}
      </select>
    </label>
  );
}

export function WorkFilterBar({ layout, filters, selection, onSearchOpen }: {
  layout: WorkLayout;
  filters: WorkFilters;
  selection: Pick<WorkSelection, 'counts' | 'total'>;
  onSearchOpen?: () => void;
}) {
  const queryClient = useQueryClient();
  const { counts, total } = selection;
  const [open, setOpen] = useState(false);
  const moreId = useId();
  const all = WORK_GROUP_IDS.reduce((sum, id) => sum + counts[id], 0);

  async function refresh() {
    try {
      await fetch('/api/trackers/refresh', { method: 'POST' });
      await Promise.all([refreshDashboardState(queryClient), queryClient.invalidateQueries({ queryKey: ['issues-canceled'] })]);
    } catch (error) {
      console.error('Refresh failed:', error);
    }
  }

  return (
    <div className="@container shrink-0">
      <div
        role="group"
        aria-label="Filters"
        data-testid="work-filter-bar"
        // Board and List read j, k and Enter on any target that is no input, a <select> included (D-16).
        onKeyDown={(event) => { if ((event.target as HTMLElement).tagName === 'SELECT') event.stopPropagation(); }}
        className="flex flex-wrap items-center gap-[8px] border-b border-border bg-background px-[22px] py-[10px]"
      >
        <div role="group" aria-label="Show" className={SEGMENTS}>
          {SHOWS.map(([show, label]) => (
            <Segment key={label} testId={`work-show-${show ?? 'current'}`} pressed={filters.show === show} onClick={() => change({ show })}>{label}</Segment>
          ))}
        </div>
        {filters.show !== 'flywheel' && (
          <>
            <button
              type="button"
              data-testid="work-filters-toggle"
              aria-expanded={open}
              aria-controls={moreId}
              onClick={() => setOpen(!open)}
              className="flex h-[28px] items-center gap-[6px] whitespace-nowrap rounded-[var(--radius-sm)] border border-border bg-card px-[9px] text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground @[700px]:hidden"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
              Filters
            </button>
            <div id={moreId} className={cn(open ? 'flex w-full flex-wrap items-center gap-[8px]' : 'hidden', '@[700px]:contents')}>
              {filters.show === null && (
                <>
                  <div role="group" aria-label="Group of issues" className={SEGMENTS}>
                    <Segment testId="work-phase-all" pressed={filters.phase === null} onClick={() => change({ phase: null })}>All {all}</Segment>
                    {WORK_GROUP_IDS.map((id) => (
                      <Segment key={id} testId={`work-phase-${id}`} pressed={filters.phase === id} onClick={() => change({ phase: id })}>
                        {WORK_GROUP_TITLES[id]} {counts[id]}
                      </Segment>
                    ))}
                  </div>
                  <div role="group" aria-label="More filters" className="flex flex-wrap items-center gap-[6px]">
                    {SWITCHES.map(([key, label, title]) => (
                      <button
                        key={key}
                        type="button"
                        data-testid={`work-switch-${key}`}
                        title={title}
                        aria-pressed={filters[key]}
                        onClick={() => change({ [key]: !filters[key] })}
                        className={cn(
                          'whitespace-nowrap rounded-[var(--radius-sm)] border border-border px-[9px] py-[5px] text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground',
                          filters[key] && 'border-primary/50 bg-accent text-foreground',
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </>
              )}
              <Choice
                label="Sort" name="Sort issues" testId="work-sort-select" value={filters.sort ?? 'priority'}
                options={[['priority', 'Priority'], ...ISSUE_TIME_ORDERS]}
                onChange={(value) => change({ sort: ISSUE_TIME_ORDERS.find(([order]) => order === value)?.[0] ?? null })}
              />
              {layout === 'list' && (
                <Choice
                  label="Group" name="Group issues" testId="work-group-select" value={filters.group ?? 'step'}
                  options={[['step', 'Step'], ['project', 'Project'], ['label', 'Label']]}
                  onChange={(value) => change({ group: value === 'step' ? null : value as WorkGrouping })}
                />
              )}
            </div>
          </>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-[8px]">
          <TicketsBeingRead />
          {filters.show !== 'flywheel' && (
            <span data-testid="work-issue-count" className="whitespace-nowrap text-[11px] text-muted-foreground">{total} {total === 1 ? 'issue' : 'issues'}</span>
          )}
          <button
            type="button"
            onClick={() => void refresh()}
            title="Read all trackers again"
            aria-label="Read all trackers again"
            className="flex h-[28px] w-[28px] items-center justify-center rounded-[var(--radius-sm)] border border-border bg-card text-muted-foreground transition-colors hover:text-foreground"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
          {onSearchOpen && (
            <button
              type="button"
              data-testid="work-start-agent"
              onClick={onSearchOpen}
              className="flex h-[28px] items-center gap-[6px] whitespace-nowrap rounded-[var(--radius-sm)] bg-primary px-[10px] text-[11px] font-medium text-primary-foreground hover:bg-primary/90"
            >
              <span aria-hidden="true">▶</span>
              Start agent
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
