import { useEffect, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import type { ResourceActionRequestItem } from '@overdeck/contracts';
import { useNow } from '../../hooks/useNow';
import type { HeldAgent, HeldResources, UnmanagedPane } from '../../types';
import { navigateToIssue, relativeTime } from '../AgentPillPopoverRow';
import { openConversationRoute } from '../chat/ConversationMachineBanner';
import { IssueOpener } from '../issue-link/IssueOpener';
import { REVEAL_ROW_EVENT, type RevealRowDetail } from './history/historyTargets';
import { agentStateText, formatDecimalBytes, shortenHome } from './resourceFormat';

/**
 * PAN-5840 WI-6: the groups under Held by issue — Conversations (open),
 * Finished and Terminal panes with no agent (collapsed). Conversation rows
 * lead with the conversation title or name, pane rows with the cwd; a pane
 * id is only ever secondary text (FR-10). An empty group is omitted.
 * Stop, Release session and Release all finished open the resource action
 * dialog (PAN-5845); closing panes is #5903.
 */
const TOP_ROWS = 10;

interface AgentGroupsSectionProps {
  held?: HeldResources;
  filter: string;
  onOpenTerminal?: (paneId: string) => void;
  /** PAN-5845: opens ResourceActionDialog for these items. */
  onAction?: (items: ResourceActionRequestItem[]) => void;
  now?: number;
}

type OnAction = AgentGroupsSectionProps['onAction'];

const ACTION_BUTTON = 'text-xs text-muted-foreground hover:text-foreground hover:underline';

/** The `data-row-id` of each group's rows; a history annotation reveals a row by it (PAN-5847). */
const conversationRowId = (agent: HeldAgent) => `conversation:${agent.paneId}`;
const finishedRowId = (agent: HeldAgent) => `finished:${agent.paneId}`;
const paneRowId = (pane: UnmanagedPane) => `pane:${pane.paneId}`;

export function AgentGroupsSection({ held, filter, onOpenTerminal, onAction, now: nowOverride }: AgentGroupsSectionProps) {
  const tick = useNow();
  if (!held) return null;
  const now = nowOverride ?? tick.getTime();

  const conversations = held.conversations.filter((agent) => heldAgentMatchesFilter(agent, filter));
  const finished = held.finished.filter((agent) => heldAgentMatchesFilter(agent, filter));
  const panes = held.unmanagedPanes.filter((pane) => unmanagedPaneMatchesFilter(pane, filter));
  if (conversations.length + finished.length + panes.length === 0) return null;
  const finishedBytes = finished.reduce((sum, agent) => sum + (agent.memoryBytes ?? 0), 0);

  return (
    <section className="mb-6" aria-label="Agent groups">
      {conversations.length > 0 && (
        <Group name="Conversations" summary="Live agents with no issue." defaultOpen rows={conversations} rowIdOf={conversationRowId}>
          {(agent) => <ConversationRow key={agent.paneId} agent={agent} now={now} onOpenTerminal={onOpenTerminal} onAction={onAction} />}
        </Group>
      )}
      {finished.length > 0 && (
        <Group
          name="Finished"
          summary={`${finished.length} finished ${finished.length === 1 ? 'session holds' : 'sessions hold'} ${formatDecimalBytes(finishedBytes)}.`}
          rows={finished}
          rowIdOf={finishedRowId}
          headerAction={(
            <button type="button" data-action="finished-release-all" className={ACTION_BUTTON} onClick={() => onAction?.([{ action: 'finished-release-all' }])}>
              Release all finished
            </button>
          )}
        >
          {(agent) => <FinishedRow key={agent.paneId} agent={agent} now={now} onAction={onAction} />}
        </Group>
      )}
      {panes.length > 0 && (
        <Group name="Terminal panes with no agent" summary="Shells and terminals with no Overdeck agent. They use memory but run no agent." rows={panes} rowIdOf={paneRowId}>
          {(pane) => <PaneRow key={pane.paneId} pane={pane} />}
        </Group>
      )}
    </section>
  );
}

function Group<T>({ name, summary, defaultOpen = false, rows, rowIdOf, headerAction, children }: {
  name: string;
  summary: string;
  defaultOpen?: boolean;
  rows: T[];
  /** The row's `data-row-id`, so a reveal event can find it. */
  rowIdOf: (row: T) => string;
  /** Rendered at the right end of the group bar, open or collapsed. */
  headerAction?: ReactNode;
  children: (row: T) => ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [showAll, setShowAll] = useState(false);

  // PAN-5847: a history annotation opens the group and shows its row when it is hidden.
  useEffect(() => {
    function onReveal(event: Event) {
      const rowId = (event as CustomEvent<RevealRowDetail>).detail?.rowId;
      if (!rowId) return;
      const index = rows.findIndex((row) => rowIdOf(row) === rowId);
      if (index < 0) return;
      const needsShowAll = index >= TOP_ROWS && !showAll;
      if (open && !needsShowAll) return;
      flushSync(() => {
        setOpen(true);
        if (needsShowAll) setShowAll(true);
      });
    }
    window.addEventListener(REVEAL_ROW_EVENT, onReveal);
    return () => window.removeEventListener(REVEAL_ROW_EVENT, onReveal);
  }, [rows, rowIdOf, open, showAll]);

  const visible = showAll ? rows : rows.slice(0, TOP_ROWS);
  return (
    <div className="mb-3 border border-border" aria-label={name} role="group">
      <div className="list-group-bar flex items-center gap-3 px-4 py-2">
        <button type="button" aria-expanded={open} className="flex items-center gap-2 text-sm text-foreground" onClick={() => setOpen((current) => !current)}>
          <span className="text-muted-foreground">{open ? '▾' : '▸'}</span>
          <span className="font-medium">{name}</span>
          <span className="font-mono-ui text-xs tabular-nums text-muted-foreground">{rows.length}</span>
        </button>
        <span className="truncate text-xs text-muted-foreground">{summary}</span>
        {headerAction && <span className="ml-auto shrink-0">{headerAction}</span>}
      </div>
      {open && (
        <div className="divide-y divide-border">
          {visible.map(children)}
          {rows.length > TOP_ROWS && (
            <div className="px-4 py-2">
              <button type="button" className="text-xs text-muted-foreground hover:text-foreground hover:underline" onClick={() => setShowAll((current) => !current)}>
                {showAll ? `Show the top ${TOP_ROWS}` : `Show all ${rows.length}`}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function AgentLabel({ agent }: { agent: HeldAgent }) {
  if (agent.conversation?.title) return <span className="text-foreground">{agent.conversation.title}</span>;
  return <span className="font-mono-ui text-xs text-foreground">{agent.conversation?.name ?? agent.agentId}</span>;
}

function Memory({ bytes }: { bytes: number | null }) {
  return <span className="font-mono-ui text-xs text-muted-foreground">{bytes === null ? 'not measured' : formatDecimalBytes(bytes)}</span>;
}

function LastActivity({ iso, now }: { iso: string | null; now: number }) {
  return <span className="font-mono-ui text-xs text-muted-foreground">{iso ? relativeTime(iso, now) : ''}</span>;
}

function ConversationRow({ agent, now, onOpenTerminal, onAction }: { agent: HeldAgent; now: number; onOpenTerminal?: (paneId: string) => void; onAction: OnAction }) {
  const conversation = agent.conversation;
  return (
    <div className="list-row grid grid-cols-[1fr_200px_90px_80px_auto] items-center gap-3 px-4 py-2 text-sm" data-row-id={conversationRowId(agent)}>
      <span className="min-w-0">
        <span className="block truncate"><AgentLabel agent={agent} /></span>
        {agent.workspace && <span className="block truncate font-mono-ui text-xs text-muted-foreground">{shortenHome(agent.workspace)}</span>}
      </span>
      <span className="truncate text-xs text-muted-foreground">{agentStateText(agent.state)} · <span className="font-mono-ui">{agent.model}</span></span>
      <Memory bytes={agent.memoryBytes} />
      <LastActivity iso={agent.lastActivity} now={now} />
      <span className="flex justify-end gap-3">
        {conversation && (
          <button type="button" className="text-xs text-muted-foreground hover:text-foreground hover:underline" onClick={() => openConversationRoute(conversation.name)}>
            Open conversation
          </button>
        )}
        <button type="button" className="text-xs text-muted-foreground hover:text-foreground hover:underline" onClick={() => onOpenTerminal?.(agent.paneId)}>
          Terminal
        </button>
        <button type="button" data-action="agent-stop" className={ACTION_BUTTON} onClick={() => onAction?.([{ action: 'agent-stop', target: agent.paneId }])}>
          Stop
        </button>
      </span>
    </div>
  );
}

function FinishedRow({ agent, now, onAction }: { agent: HeldAgent; now: number; onAction: OnAction }) {
  const conversation = agent.conversation;
  const issueId = agent.issueId;
  return (
    <div className="list-row grid grid-cols-[1fr_200px_90px_80px_auto] items-center gap-3 px-4 py-2 text-sm" data-row-id={finishedRowId(agent)}>
      <span className="min-w-0 truncate">
        {issueId
          ? <span className="text-foreground">{agent.role} <IssueOpener issueId={issueId} className="font-mono-ui text-xs" /></span>
          : <AgentLabel agent={agent} />}
      </span>
      <span className="truncate text-xs text-muted-foreground">finished · <span className="font-mono-ui">{agent.model}</span></span>
      <Memory bytes={agent.memoryBytes} />
      <LastActivity iso={agent.lastActivity} now={now} />
      <span className="flex justify-end gap-3">
        {issueId && (
          <button type="button" className="text-xs text-muted-foreground hover:text-foreground hover:underline" onClick={() => navigateToIssue(issueId)}>
            Open issue
          </button>
        )}
        {!issueId && conversation && (
          <button type="button" className="text-xs text-muted-foreground hover:text-foreground hover:underline" onClick={() => openConversationRoute(conversation.name)}>
            Open conversation
          </button>
        )}
        <button type="button" data-action="agent-release" className={ACTION_BUTTON} onClick={() => onAction?.([{ action: 'agent-release', target: agent.paneId }])}>
          Release session
        </button>
      </span>
    </div>
  );
}

function PaneRow({ pane }: { pane: UnmanagedPane }) {
  return (
    <div className="list-row grid grid-cols-[1fr_200px_90px] items-center gap-3 px-4 py-2 text-sm" data-row-id={paneRowId(pane)}>
      <span className="min-w-0">
        <span className="block truncate font-mono-ui text-xs text-foreground">{pane.cwd ? shortenHome(pane.cwd) : 'unknown directory'}</span>
        <span className="block font-mono-ui text-xs text-muted-foreground">{pane.paneId}</span>
      </span>
      <span className="text-xs text-muted-foreground">{pane.issueId ? <>attributed to <IssueOpener issueId={pane.issueId} /></> : ''}</span>
      <Memory bytes={null} />
    </div>
  );
}

export function heldAgentMatchesFilter(agent: HeldAgent, filter: string): boolean {
  const query = filter.trim().toLowerCase();
  if (!query) return true;
  return [agent.conversation?.title, agent.conversation?.name, agent.issueId, agent.role, agent.model, agent.workspace, agent.paneId]
    .filter((value): value is string => Boolean(value))
    .some((value) => value.toLowerCase().includes(query));
}

export function unmanagedPaneMatchesFilter(pane: UnmanagedPane, filter: string): boolean {
  const query = filter.trim().toLowerCase();
  if (!query) return true;
  return [pane.cwd, pane.paneId, pane.issueId]
    .filter((value): value is string => Boolean(value))
    .some((value) => value.toLowerCase().includes(query));
}
