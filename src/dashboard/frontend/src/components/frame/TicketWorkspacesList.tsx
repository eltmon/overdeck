/**
 * PAN-6979 · the ticket rows of the left column's Workspaces section (approved
 * design, navigation option A: https://github.com/eltmon/overdeck/issues/6979#issuecomment-7931554125).
 *
 * Each row shows the ticket key and title, then one quiet line: the repo
 * count, "L of N merged" and one status signal (a dot beside its text). The
 * section lists the first {@link SECTION_ACTIVE_LIMIT} active tickets and the
 * most recent finished one under a "Finished" caption; the "All workspaces ·
 * N active" link at the foot opens the All workspaces page. Rows come from
 * `GET /api/workspace-registry` (see `ticketWorkspaces.ts` for the rules).
 */
import { issueByIdentifier } from '../../lib/selectors/issueIndex';
import { useDashboardStore } from '../../lib/store';
import { cn } from '../../lib/utils';
import {
  SECTION_ACTIVE_LIMIT,
  SECTION_FINISHED_LIMIT,
  SIGNAL_DOT_CLASSES,
  ticketCountsText,
  ticketWorkspaceSummary,
  type TicketWorkspaceGroups,
} from './ticketWorkspaces';
import type { WorkspaceRegistryRow } from './workspaceRows';

/** The ticket title: the registry row's title, else the tracker issue's title, else none. */
export function useTicketTitle(row: Pick<WorkspaceRegistryRow, 'title' | 'issueId'>): string | null {
  const trackerTitle = useDashboardStore((state) => (row.issueId ? issueByIdentifier(state.issuesRaw, row.issueId)?.title ?? null : null));
  return row.title ?? trackerTitle;
}

function TicketRow({ row, selected, onSelect }: { row: WorkspaceRegistryRow; selected: boolean; onSelect: (id: string) => void }) {
  const title = useTicketTitle(row);
  const summary = ticketWorkspaceSummary(row);
  return (
    <button
      type="button"
      onClick={() => onSelect(row.id)}
      aria-current={selected ? 'page' : undefined}
      title={title ? `${row.issueId} ${title}` : row.issueId ?? undefined}
      data-testid={`sidebar-ticket-workspace-${row.id}`}
      className={cn('list-row flex w-full flex-col gap-[2px] rounded-md px-2 py-1.5 text-left', selected && 'bg-accent')}
    >
      <span className="flex w-full min-w-0 items-baseline gap-[6px]">
        <span className="shrink-0 font-mono-ui text-[11px] text-muted-foreground">{row.issueId}</span>
        {title ? <span className="min-w-0 truncate text-sm font-medium text-body-foreground">{title}</span> : null}
      </span>
      <span className="flex w-full min-w-0 items-center gap-[6px] text-[11px] text-muted-foreground">
        <span className="min-w-0 truncate">{ticketCountsText(summary)}</span>
        <span className="ml-auto flex shrink-0 items-center gap-[4px]" data-testid={`sidebar-ticket-signal-${row.id}`}>
          <span aria-hidden className={cn('inline-block h-[6px] w-[6px] rounded-full', SIGNAL_DOT_CLASSES[summary.signal.tone])} />
          {summary.signal.text}
        </span>
      </span>
    </button>
  );
}

export interface TicketWorkspacesListProps {
  groups: TicketWorkspaceGroups;
  selectedWorkspaceId?: string | null;
  onSelectWorkspace: (workspaceId: string) => void;
  onOpenAllWorkspaces: () => void;
}

export function TicketWorkspacesList({ groups, selectedWorkspaceId = null, onSelectWorkspace, onOpenAllWorkspaces }: TicketWorkspacesListProps) {
  const active = groups.active.slice(0, SECTION_ACTIVE_LIMIT);
  const finished = groups.finished.slice(0, SECTION_FINISHED_LIMIT);
  return (
    <div data-testid="sidebar-ticket-workspaces">
      {active.length === 0 && finished.length === 0 ? (
        <p data-testid="sidebar-ticket-workspaces-empty" className="px-2 py-1 text-xs text-muted-foreground">
          No tickets in flight. A workspace opens here when work on a ticket starts.
        </p>
      ) : null}
      {active.map((row) => <TicketRow key={row.id} row={row} selected={row.id === selectedWorkspaceId} onSelect={onSelectWorkspace} />)}
      {finished.length > 0 ? (
        <>
          <div className="px-2 pt-2 pb-[2px] text-[11px] text-muted-foreground">Finished</div>
          {finished.map((row) => <TicketRow key={row.id} row={row} selected={row.id === selectedWorkspaceId} onSelect={onSelectWorkspace} />)}
        </>
      ) : null}
      <button
        type="button"
        data-testid="sidebar-all-workspaces"
        onClick={onOpenAllWorkspaces}
        className="list-row w-full rounded-md px-2 py-1 text-left text-xs text-muted-foreground"
      >
        All workspaces · {groups.active.length} active
      </button>
    </div>
  );
}
