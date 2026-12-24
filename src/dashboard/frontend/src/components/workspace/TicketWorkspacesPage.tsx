/**
 * PAN-6979 · the All workspaces page (`/workspaces`), from the approved design
 * (https://github.com/eltmon/overdeck/issues/6979#issuecomment-7931554125).
 *
 * A workspace here is one ticket's work across registered projects, or a
 * ticket whose PRs were gathered; an ordinary one-project issue is in Issues
 * (PAN-7144). The page lists them in two tabs, Active and Finished, with a filter over the key, title and project keys. From 720px of
 * page width it is a table (Ticket, Title, Projects, PRs merged, Needs, Updated); narrower
 * it is a list of cards. Selecting a row opens the workspace page. Rows and
 * their rules are the left column's (`frame/ticketWorkspaces.ts`).
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';

import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { usePageStatusPolling } from '../../lib/pageStatusPush';
import { cn } from '../../lib/utils';
import { useTicketTitle } from '../frame/TicketWorkspacesList';
import { fetchWorkspaceRegistry } from '../frame/useWorkspacesSectionRows';
import { groupTicketWorkspaces, SIGNAL_DOT_CLASSES, ticketProjects, ticketWorkspaceSummary } from '../frame/ticketWorkspaces';
import type { WorkspaceRegistryRow } from '../frame/workspaceRows';

type ListTab = 'active' | 'finished';

export interface TicketWorkspacesPageProps {
  onSelectWorkspace: (workspaceId: string) => void;
  onNewWorkspace: () => void;
}

/** True when the row's key, title or a project key contains the filter text, case ignored. */
export function ticketMatchesFilter(row: WorkspaceRegistryRow, title: string | null, filter: string): boolean {
  const wanted = filter.trim().toLowerCase();
  if (!wanted) return true;
  return [row.issueId ?? '', title ?? '', ...ticketProjects(row)].some((text) => text.toLowerCase().includes(wanted));
}

function useRowFacts(row: WorkspaceRegistryRow) {
  const title = useTicketTitle(row);
  const summary = ticketWorkspaceSummary(row);
  return { title, summary, projects: ticketProjects(row), updated: formatRelativeTime(new Date(row.lastAccessedAt), new Date()) };
}

function Signal({ row }: { row: WorkspaceRegistryRow }) {
  const { signal } = ticketWorkspaceSummary(row);
  return (
    <span className="inline-flex items-center gap-[6px]">
      <span aria-hidden className={cn('inline-block h-[6px] w-[6px] rounded-full', SIGNAL_DOT_CLASSES[signal.tone])} />
      {signal.text}
    </span>
  );
}

function TableRow({ row, filter, onSelect }: { row: WorkspaceRegistryRow; filter: string; onSelect: (id: string) => void }) {
  const { title, summary, projects, updated } = useRowFacts(row);
  if (!ticketMatchesFilter(row, title, filter)) return null;
  return (
    <tr
      data-testid={`ticket-workspaces-row-${row.id}`}
      tabIndex={0}
      onClick={() => onSelect(row.id)}
      onKeyDown={(event) => { if (event.key === 'Enter') onSelect(row.id); }}
      className="list-row cursor-pointer border-t border-border"
    >
      <td className="px-3 py-2 font-mono-ui text-[12px] text-foreground">{row.issueId}</td>
      <td className="max-w-[320px] truncate px-3 py-2 font-medium text-foreground">{title ?? ''}</td>
      <td className="max-w-[260px] truncate px-3 py-2 font-mono-ui text-[11px] text-muted-foreground" title={projects.join(', ')}>{projects.join(', ')}</td>
      <td className="px-3 py-2 font-mono-ui text-[12px] text-muted-foreground">{summary.mergedCount} of {summary.repoCount}</td>
      <td className="px-3 py-2 text-[12px] text-foreground"><Signal row={row} /></td>
      <td className="px-3 py-2 font-mono-ui text-[11px] text-muted-foreground">{updated}</td>
    </tr>
  );
}

function CardRow({ row, filter, onSelect }: { row: WorkspaceRegistryRow; filter: string; onSelect: (id: string) => void }) {
  const { title, summary } = useRowFacts(row);
  if (!ticketMatchesFilter(row, title, filter)) return null;
  return (
    <li>
      <button
        type="button"
        data-testid={`ticket-workspaces-card-${row.id}`}
        onClick={() => onSelect(row.id)}
        className="list-row flex w-full flex-col gap-[4px] border-t border-border px-3 py-2.5 text-left first:border-t-0"
      >
        <span className="flex w-full items-baseline">
          <span className="font-mono-ui text-[12px] text-foreground">{row.issueId}</span>
          <span className="ml-auto font-mono-ui text-[12px] text-muted-foreground">{summary.mergedCount} of {summary.repoCount}</span>
        </span>
        <span className="text-[12px] text-foreground"><Signal row={row} /></span>
        {title ? <span className="text-[13px] font-medium text-foreground">{title}</span> : null}
      </button>
    </li>
  );
}

export function TicketWorkspacesPage({ onSelectWorkspace, onNewWorkspace }: TicketWorkspacesPageProps) {
  const [tab, setTab] = useState<ListTab>('active');
  const [filter, setFilter] = useState('');
  const { data, isPending, isError, error } = useQuery({ queryKey: ['workspace-registry'], queryFn: fetchWorkspaceRegistry, ...usePageStatusPolling('workspaceRegistry', 10_000) });
  const groups = groupTicketWorkspaces(Array.isArray(data) ? data : []);
  const rows = tab === 'active' ? groups.active : groups.finished;

  return (
    <div data-testid="ticket-workspaces-page" className="@container h-full w-full overflow-y-auto">
      <div className="mx-auto max-w-[1200px] px-4 py-6 @[720px]:px-8">
        <div className="flex flex-wrap items-start gap-4">
          <div className="min-w-0 flex-1 basis-[420px]">
            <h1 className="text-[26px] font-medium leading-tight tracking-tight text-foreground">Workspaces</h1>
            <p className="mt-2 max-w-[640px] text-muted-foreground">
              A workspace is one ticket's work across several projects, or a ticket whose pull requests you gathered. Each project gets its own branch and PR, and each PR merges on its own. Other issues are in Issues.
            </p>
          </div>
          <button
            type="button"
            data-testid="ticket-workspaces-new"
            onClick={onNewWorkspace}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:brightness-110"
          >
            <Plus aria-hidden className="h-4 w-4" />New workspace
          </button>
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-3">
          <div role="tablist" aria-label="Workspace state" className="inline-flex rounded-md border border-border p-[2px]">
            {(['active', 'finished'] as const).map((value) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={tab === value}
                data-testid={`ticket-workspaces-tab-${value}`}
                onClick={() => setTab(value)}
                className={cn('rounded-[var(--radius-sm)] px-2.5 py-1 text-[12px]', tab === value ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground')}
              >
                {value === 'active' ? 'Active' : 'Finished'} · {value === 'active' ? groups.active.length : groups.finished.length}
              </button>
            ))}
          </div>
          <input
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Filter by key, title or project"
            aria-label="Filter workspaces"
            data-testid="ticket-workspaces-filter"
            className="h-8 w-full max-w-[240px] rounded-md border border-input bg-background px-2.5 text-[13px] text-foreground placeholder:text-muted-foreground"
          />
        </div>

        <div className="mt-3 overflow-hidden rounded-md border border-border bg-card">
          {isPending ? <p className="px-3 py-3 text-[13px] text-muted-foreground">Loading workspaces…</p> : null}
          {isError && data === undefined ? (
            <p data-testid="ticket-workspaces-error" role="alert" className="px-3 py-3 text-[13px] text-destructive-foreground">{error.message}</p>
          ) : null}
          {!isPending && !(isError && data === undefined) && rows.length === 0 ? (
            <p data-testid="ticket-workspaces-empty" className="px-3 py-3 text-[13px] text-muted-foreground">
              {tab === 'active' ? 'No active workspaces. A ticket shows here when it spans several projects or you gather its pull requests: open the issue, then press Gather PRs from other projects.' : 'No finished workspaces yet.'}
            </p>
          ) : null}
          {rows.length > 0 ? (
            <>
              <table className="hidden w-full table-fixed text-left text-[13px] @[720px]:table">
                <thead>
                  <tr className="text-[12px] text-muted-foreground">
                    <th scope="col" className="w-[110px] px-3 py-2 font-normal">Ticket</th>
                    <th scope="col" className="px-3 py-2 font-normal">Title</th>
                    <th scope="col" className="w-[24%] px-3 py-2 font-normal">Projects</th>
                    <th scope="col" className="w-[100px] px-3 py-2 font-normal">PRs merged</th>
                    <th scope="col" className="w-[170px] px-3 py-2 font-normal">Needs</th>
                    <th scope="col" className="w-[90px] px-3 py-2 font-normal">Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => <TableRow key={row.id} row={row} filter={filter} onSelect={onSelectWorkspace} />)}
                </tbody>
              </table>
              <ul className="@[720px]:hidden">
                {rows.map((row) => <CardRow key={row.id} row={row} filter={filter} onSelect={onSelectWorkspace} />)}
              </ul>
            </>
          ) : null}
        </div>
        <p className="mt-2 text-[12px] text-muted-foreground">
          Projects are the repositories you registered. Workspaces are the tickets that span them. Pick a project in the switcher to see only the workspaces that include it.
        </p>
      </div>
    </div>
  );
}
