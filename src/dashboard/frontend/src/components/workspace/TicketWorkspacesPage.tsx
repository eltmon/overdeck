/**
 * PAN-6979 · the All workspaces page (`/workspaces`), from the approved design
 * (https://github.com/eltmon/overdeck/issues/6979#issuecomment-7931554125).
 *
 * A workspace here is one ticket's work across registered projects, or a
 * ticket whose PRs were gathered; an ordinary one-project issue is in Issues
 * (PAN-7144). The page lists them in two tabs, Active and Finished, with a filter over the key, title and project keys. From 720px of
 * page width it is a table (Ticket, Title, Projects, PRs merged, Needs, Updated); narrower
 * it is a list of cards. A click on a row opens the drawer of the ticket; the small
 * button in it opens its folder, the tab Folder (PAN-8027, PAN-8030). Rows and
 * their rules are the left column's (`frame/ticketWorkspaces.ts`).
 *
 * Above the tickets stand all the epics that the operator keeps (PAN-7139),
 * because the left column shows four rows at most. A field opens any ticket key
 * as an epic.
 */
import { useState, type FormEvent } from 'react';
import type { EpicSummary } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';

import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { usePageStatusPolling } from '../../lib/pageStatusPush';
import { cn } from '../../lib/utils';
import { navigateToIssue } from '../AgentPillPopoverRow';
import { epicSignalView } from '../epics/epicText';
import { navigateToEpic } from '../epics/openEpic';
import { useEpicAsking } from '../epics/useEpicAsking';
import { useEpicList } from '../epics/useEpicList';
import { epicCountsText, useTicketTitle } from '../frame/TicketWorkspacesList';
import { fetchWorkspaceRegistry } from '../frame/useWorkspacesSectionRows';
import { groupTicketWorkspaces, SIGNAL_DOT_CLASSES, ticketProjects, ticketWorkspaceSummary } from '../frame/ticketWorkspaces';
import { useTicketWordOf } from '../frame/useTicketWordOf';
import { WorkspacePageButton } from '../frame/WorkspacePageButton';
import type { WorkspaceRegistryRow } from '../frame/workspaceRows';
import { IssuePeek } from '../issue-detail/IssuePeek';
import { IssueAnchor } from '../issue-link/IssueAnchor';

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

function Signal({ row, word }: { row: WorkspaceRegistryRow; word: string }) {
  const { signal } = ticketWorkspaceSummary(row);
  return (
    <span className="inline-flex items-center gap-[6px]">
      <span aria-hidden className={cn('inline-block h-[6px] w-[6px] rounded-full', SIGNAL_DOT_CLASSES[signal.tone])} />
      {word}
    </span>
  );
}

function TableRow({ row, word, filter, onSelect }: { row: WorkspaceRegistryRow; word: string; filter: string; onSelect: (id: string) => void }) {
  const { title, summary, projects, updated } = useRowFacts(row);
  if (!ticketMatchesFilter(row, title, filter)) return null;
  const { issueId } = row;
  const open = () => (issueId ? navigateToIssue(issueId) : onSelect(row.id));
  return (
    <tr
      data-testid={`ticket-workspaces-row-${row.id}`}
      tabIndex={0}
      onClick={open}
      // The row takes the focus, so its links are no tab stops; the Enter of the button in it is not the row's.
      onKeyDown={(event) => { if (event.key === 'Enter' && event.target === event.currentTarget) open(); }}
      className="list-row cursor-pointer border-t border-border"
    >
      <td className="px-3 py-2 font-mono-ui text-[12px] text-foreground">
        <IssuePeek issueId={issueId ?? ''} className="block">{issueId ? <IssueAnchor issueId={issueId} tabIndex={-1} /> : null}</IssuePeek>
      </td>
      <td className="max-w-[320px] px-3 py-2 font-medium text-foreground">
        <IssuePeek issueId={issueId ?? ''} className="block truncate">{issueId && title ? <IssueAnchor issueId={issueId} tabIndex={-1}>{title}</IssueAnchor> : title}</IssuePeek>
      </td>
      <td className="max-w-[260px] truncate px-3 py-2 font-mono-ui text-[11px] text-muted-foreground" title={projects.join(', ')}>{projects.join(', ')}</td>
      <td className="px-3 py-2 font-mono-ui text-[12px] text-muted-foreground">{summary.mergedCount} of {summary.repoCount}</td>
      <td className="px-3 py-2 text-[12px] text-foreground"><Signal row={row} word={word} /></td>
      <td className="px-3 py-2 font-mono-ui text-[11px] text-muted-foreground">{updated}</td>
      <td className="py-1 pr-2 text-right"><WorkspacePageButton workspaceId={row.id} issueId={issueId} /></td>
    </tr>
  );
}

function CardRow({ row, word, filter, onSelect }: { row: WorkspaceRegistryRow; word: string; filter: string; onSelect: (id: string) => void }) {
  const { title, summary } = useRowFacts(row);
  if (!ticketMatchesFilter(row, title, filter)) return null;
  const { issueId } = row;
  const props = { 'data-testid': `ticket-workspaces-card-${row.id}`, className: 'flex min-w-0 flex-1 flex-col gap-[4px] px-3 py-2.5 text-left' };
  const content = (
    <>
      <span className="flex w-full items-baseline">
        <span className="font-mono-ui text-[12px] text-foreground">{row.issueId}</span>
        <span className="ml-auto font-mono-ui text-[12px] text-muted-foreground">{summary.mergedCount} of {summary.repoCount}</span>
      </span>
      <span className="text-[12px] text-foreground"><Signal row={row} word={word} /></span>
      {title ? <span className="text-[13px] font-medium text-foreground">{title}</span> : null}
    </>
  );
  return (
    <li className="border-t border-border first:border-t-0">
      <IssuePeek issueId={issueId ?? ''} className="list-row flex items-center pr-2">
      {issueId
        ? <IssueAnchor {...props} issueId={issueId}>{content}</IssueAnchor>
        : <button {...props} type="button" onClick={() => onSelect(row.id)}>{content}</button>}
      <WorkspacePageButton workspaceId={row.id} issueId={issueId} />
      </IssuePeek>
    </li>
  );
}

function EpicRow({ epic, filter }: { epic: EpicSummary; filter: string }) {
  const title = useTicketTitle({ title: epic.title, issueId: epic.key });
  const signal = epicSignalView(epic.signal, useEpicAsking(epic));
  const wanted = filter.trim().toLowerCase();
  if (wanted && ![epic.key, title ?? ''].some((text) => text.toLowerCase().includes(wanted))) return null;
  return (
    <li className="border-t border-border first:border-t-0">
      <button type="button" data-testid={`ticket-workspaces-epic-${epic.key}`} onClick={() => navigateToEpic(epic.key)} className="list-row flex w-full flex-wrap items-baseline gap-x-3 gap-y-[2px] px-3 py-2 text-left text-[13px]">
        <span className="shrink-0 font-mono-ui text-[12px] text-foreground">{epic.key}</span>
        <span className="min-w-0 flex-[1_1_200px] font-medium text-foreground [overflow-wrap:anywhere]">{title ?? ''}</span>
        <span className="shrink-0 text-[12px] text-muted-foreground">{epicCountsText(epic)}</span>
        <span className="inline-flex shrink-0 items-center gap-[6px] text-[12px] text-foreground">
          <span aria-hidden className={cn('inline-block h-[6px] w-[6px] rounded-full', SIGNAL_DOT_CLASSES[signal.tone])} />
          {signal.text}
        </span>
      </button>
    </li>
  );
}

function OpenEpicForm() {
  const [key, setKey] = useState('');
  const open = (event: FormEvent) => {
    event.preventDefault();
    if (key.trim()) navigateToEpic(key);
  };
  return (
    <form onSubmit={open} data-testid="ticket-workspaces-open-epic" className="flex items-center gap-2 text-[12px] text-muted-foreground @[720px]:ml-auto">
      <label htmlFor="open-epic-key">Open a ticket as an epic</label>
      <input
        id="open-epic-key"
        value={key}
        onChange={(event) => setKey(event.target.value)}
        placeholder="ABC-123"
        autoCapitalize="characters"
        className="h-8 w-[120px] min-w-0 rounded-md border border-input bg-background px-2.5 font-mono-ui text-[12px] text-foreground placeholder:text-muted-foreground"
      />
      <button type="submit" className="h-8 shrink-0 rounded-md border border-border px-2.5 text-foreground hover:bg-accent">Open</button>
    </form>
  );
}

export function TicketWorkspacesPage({ onSelectWorkspace, onNewWorkspace }: TicketWorkspacesPageProps) {
  const [tab, setTab] = useState<ListTab>('active');
  const [filter, setFilter] = useState('');
  const { data, isPending, isError, error } = useQuery({ queryKey: ['workspace-registry'], queryFn: fetchWorkspaceRegistry, ...usePageStatusPolling('workspaceRegistry', 10_000) });
  const wordOf = useTicketWordOf();
  const groups = groupTicketWorkspaces(Array.isArray(data) ? data : []);
  const rows = tab === 'active' ? groups.active : groups.finished;
  const epics = useEpicList().filter((epic) => (epic.finished === true) === (tab === 'finished'));
  const failed = isError && data === undefined;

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
          <OpenEpicForm />
        </div>

        {epics.length > 0 ? (
          <section aria-label="Epics" className="mt-4">
            <h2 className="eyebrow mb-1.5">Epics</h2>
            <ul className="overflow-hidden rounded-md border border-border bg-card empty:hidden">
              {epics.map((epic) => <EpicRow key={epic.key} epic={epic} filter={filter} />)}
            </ul>
          </section>
        ) : null}

        <div className={cn('mt-3 overflow-hidden rounded-md border border-border bg-card', !isPending && !failed && rows.length === 0 && epics.length > 0 && 'hidden')}>
          {isPending ? <p className="px-3 py-3 text-[13px] text-muted-foreground">Loading workspaces…</p> : null}
          {failed ? (
            <p data-testid="ticket-workspaces-error" role="alert" className="px-3 py-3 text-[13px] text-destructive-foreground">{error.message}</p>
          ) : null}
          {!isPending && !failed && rows.length === 0 && epics.length === 0 ? (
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
                    <th scope="col" className="w-[170px] px-3 py-2 font-normal">State</th>
                    <th scope="col" className="w-[90px] px-3 py-2 font-normal">Updated</th>
                    <th scope="col" className="w-[40px]"><span className="sr-only">Folder</span></th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => <TableRow key={row.id} row={row} word={wordOf(row)} filter={filter} onSelect={onSelectWorkspace} />)}
                </tbody>
              </table>
              <ul className="@[720px]:hidden">
                {rows.map((row) => <CardRow key={row.id} row={row} word={wordOf(row)} filter={filter} onSelect={onSelectWorkspace} />)}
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
