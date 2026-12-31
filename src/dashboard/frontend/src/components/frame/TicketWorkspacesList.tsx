/**
 * PAN-6979 · the ticket rows of the left column's Workspaces section (approved
 * design, navigation option A: https://github.com/eltmon/overdeck/issues/6979#issuecomment-7931554125).
 *
 * Each row shows the ticket key and title, then one quiet line: the repo
 * count, "L of N merged" and one status signal (a dot beside its text). The
 * section lists the first {@link SECTION_ACTIVE_LIMIT} active rows and the
 * most recent finished one under a "Finished" caption; the "All workspaces ·
 * N active" link at the foot opens the All workspaces page. A click on a ticket
 * opens its drawer; the small button beside it opens its folder, the tab Folder
 * (PAN-8027, PAN-8030). Rows come from
 * `GET /api/workspace-registry` (see `ticketWorkspaces.ts` for the rules).
 *
 * A kept epic (PAN-7139) is one row with its active tickets under it. It is open
 * while its page or the page of one of its tickets is on screen; the chevron
 * overrules that until the operator goes there or leaves.
 */
import { useState } from 'react';
import type { EpicSummary } from '@overdeck/contracts';
import { ChevronDown, ChevronRight } from 'lucide-react';

import { issueByIdentifier } from '../../lib/selectors/issueIndex';
import { useDashboardStore } from '../../lib/store';
import { cn } from '../../lib/utils';
import { epicSignalView } from '../epics/epicText';
import { navigateToEpic } from '../epics/openEpic';
import { useEpicAsking } from '../epics/useEpicAsking';
import { IssuePeek } from '../issue-detail/IssuePeek';
import { IssueAnchor } from '../issue-link/IssueAnchor';
import css from './epicRows.module.css';
import {
  SECTION_ACTIVE_LIMIT,
  SECTION_FINISHED_LIMIT,
  isTicketOnScreen,
  shownEpicTickets,
  SIGNAL_DOT_CLASSES,
  ticketCountsText,
  ticketWorkspaceSummary,
  type SectionRow,
  type SectionRows,
  type TicketSignalTone,
} from './ticketWorkspaces';
import { useTicketWordOf, type TicketWordOf } from './useTicketWordOf';
import type { WorkspaceRegistryRow } from './workspaceRows';
import { WorkspacePageButton } from './WorkspacePageButton';

/** The ticket title: the registry row's title, else the tracker issue's title, else none. */
export function useTicketTitle(row: Pick<WorkspaceRegistryRow, 'title' | 'issueId'>): string | null {
  const trackerTitle = useDashboardStore((state) => (row.issueId ? issueByIdentifier(state.issuesRaw, row.issueId)?.title ?? null : null));
  return row.title ?? trackerTitle;
}

/** The two lines of a ticket's or an epic's row: key and title, then a quiet text and one signal. */
function RowLines({ issueKey, title, text, tone, word, signalTestId }: { issueKey: string | null; title: string | null; text: string; tone: TicketSignalTone; word: string; signalTestId: string }) {
  return (
    <>
      <span className="flex w-full min-w-0 items-baseline gap-[6px]">
        <span className="shrink-0 font-mono-ui text-[11px] text-muted-foreground">{issueKey}</span>
        {title ? <span className="min-w-0 truncate text-sm font-medium text-body-foreground">{title}</span> : null}
      </span>
      <span className="flex w-full min-w-0 items-center gap-[6px] text-[11px] text-muted-foreground">
        <span className="min-w-0 truncate">{text}</span>
        <span className="ml-auto flex shrink-0 items-center gap-[4px]" data-testid={signalTestId}>
          <span aria-hidden className={cn('inline-block h-[6px] w-[6px] rounded-full', SIGNAL_DOT_CLASSES[tone])} />
          {word}
        </span>
      </span>
    </>
  );
}

const ROW_BOX = 'flex w-full flex-col gap-[2px] rounded-md px-2 py-1.5 text-left';
const ROW = `list-row ${ROW_BOX}`;

function TicketRow({ row, word, selected, nested = false, onSelect }: { row: WorkspaceRegistryRow; word: string; selected: boolean; nested?: boolean; onSelect: (id: string) => void }) {
  const title = useTicketTitle(row);
  const summary = ticketWorkspaceSummary(row);
  const props = {
    'aria-current': selected ? 'page' as const : undefined,
    title: title ? `${row.issueId} ${title}` : row.issueId ?? undefined,
    'data-testid': `sidebar-ticket-workspace-${row.id}`,
    className: cn(ROW_BOX, 'min-w-0 flex-1 pr-1', nested && 'pl-[32px]'),
  };
  const lines = <RowLines issueKey={row.issueId} title={title} text={ticketCountsText(summary)} tone={summary.signal.tone} word={word} signalTestId={`sidebar-ticket-signal-${row.id}`} />;
  return (
    <IssuePeek issueId={row.issueId ?? ''} className={cn('list-row flex items-center rounded-md pr-1', selected && 'bg-accent')}>
      {row.issueId
        ? <IssueAnchor {...props} issueId={row.issueId}>{lines}</IssueAnchor>
        : <button {...props} type="button" onClick={() => onSelect(row.id)}>{lines}</button>}
      <WorkspacePageButton workspaceId={row.id} issueId={row.issueId} />
    </IssuePeek>
  );
}

/** "Epic · 1 of 5 finished"; just "Epic" before its first read and without a needed ticket. */
export function epicCountsText({ needed }: Pick<EpicSummary, 'needed'>): string {
  return needed && needed.total > 0 ? `Epic · ${needed.byState.finished} of ${needed.total} finished` : 'Epic';
}

function EpicRow({ epic, tickets, wordOf, selected, selectedWorkspaceId, onSelectWorkspace }: {
  epic: EpicSummary; tickets: readonly WorkspaceRegistryRow[]; wordOf: TicketWordOf; selected: boolean; selectedWorkspaceId: string | null; onSelectWorkspace: (id: string) => void;
}) {
  const onScreen = selected || tickets.some((row) => isTicketOnScreen(row, selectedWorkspaceId));
  const [toggled, setToggled] = useState<{ onScreen: boolean; open: boolean } | null>(null);
  // Coming or going forgets the chevron, also for the next time.
  if (toggled && toggled.onScreen !== onScreen) setToggled(null);
  const open = tickets.length > 0 && (toggled?.onScreen === onScreen ? toggled.open : onScreen);
  const title = useTicketTitle({ title: epic.title, issueId: epic.key });
  const signal = epicSignalView(epic.signal, useEpicAsking(epic));
  const { shown, more } = shownEpicTickets(tickets, selectedWorkspaceId);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div data-testid={`sidebar-epic-${epic.key}`}>
      <div className="relative">
        {tickets.length > 0 ? (
          <button
            type="button"
            aria-expanded={open}
            aria-label={`Show tickets of ${epic.key}`}
            onClick={() => setToggled({ onScreen, open: !open })}
            className="absolute left-[3px] top-[5px] z-[1] flex h-5 w-[18px] items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
          >
            <Chevron aria-hidden className="h-3 w-3" />
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => navigateToEpic(epic.key)}
          aria-current={selected ? 'page' : undefined}
          title={title ? `${epic.key} ${title}` : epic.key}
          data-testid={`sidebar-epic-row-${epic.key}`}
          className={cn(ROW, tickets.length > 0 && 'pl-[22px]', selected && 'bg-accent')}
        >
          <RowLines issueKey={epic.key} title={title} text={epicCountsText(epic)} tone={signal.tone} word={signal.text} signalTestId={`sidebar-epic-signal-${epic.key}`} />
        </button>
      </div>
      {open ? (
        <>
          {shown.map((row, index) => (
            <div key={row.id} className={cn(css.kid, more === 0 && index === shown.length - 1 && css.last)}>
              <TicketRow row={row} word={wordOf(row)} nested selected={isTicketOnScreen(row, selectedWorkspaceId)} onSelect={onSelectWorkspace} />
            </div>
          ))}
          {more > 0 ? (
            <div className={cn(css.kid, css.last)}>
              <button type="button" onClick={() => navigateToEpic(epic.key)} className="list-row w-full rounded-md py-1 pl-[32px] pr-2 text-left text-[11px] leading-[18px] text-muted-foreground">{more} more</button>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export interface TicketWorkspacesListProps {
  sections: SectionRows;
  selectedWorkspaceId?: string | null;
  /** The epic whose page is on screen. */
  selectedEpicKey?: string | null;
  onSelectWorkspace: (workspaceId: string) => void;
  onOpenAllWorkspaces: () => void;
}

export function TicketWorkspacesList({ sections, selectedWorkspaceId = null, selectedEpicKey = null, onSelectWorkspace, onOpenAllWorkspaces }: TicketWorkspacesListProps) {
  const wordOf = useTicketWordOf();
  const active = sections.active.slice(0, SECTION_ACTIVE_LIMIT);
  const finished = sections.finished.slice(0, SECTION_FINISHED_LIMIT);
  const rowOf = (entry: SectionRow) => (entry.type === 'epic' ? (
    <EpicRow
      key={`epic ${entry.epic.key}`}
      epic={entry.epic}
      tickets={entry.tickets}
      wordOf={wordOf}
      selected={entry.epic.key === selectedEpicKey}
      selectedWorkspaceId={selectedWorkspaceId}
      onSelectWorkspace={onSelectWorkspace}
    />
  ) : <TicketRow key={entry.row.id} row={entry.row} word={wordOf(entry.row)} selected={entry.row.id === selectedWorkspaceId} onSelect={onSelectWorkspace} />);
  return (
    <div data-testid="sidebar-ticket-workspaces">
      {active.map(rowOf)}
      {finished.length > 0 ? (
        <>
          <div className="px-2 pt-2 pb-[2px] text-[11px] text-muted-foreground">Finished</div>
          {finished.map(rowOf)}
        </>
      ) : null}
      <button
        type="button"
        data-testid="sidebar-all-workspaces"
        onClick={onOpenAllWorkspaces}
        className="list-row w-full rounded-md px-2 py-1 text-left text-xs text-muted-foreground"
      >
        All workspaces · {sections.activeTickets} active
      </button>
    </div>
  );
}
