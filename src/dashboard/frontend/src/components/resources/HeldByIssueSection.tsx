import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import type { ResourceActionRequestItem } from '@overdeck/contracts';
import type { HeldIssue, HeldResources } from '../../types';
import { navigateToIssue } from '../AgentPillPopoverRow';
import { REVEAL_ROW_EVENT, type RevealRowDetail } from './history/historyTargets';
import { agentStateText, formatDecimalBytes } from './resourceFormat';
import { Money } from '../shared/Money';

/**
 * PAN-5840 WI-5: "Held by issue" — one row per issue that holds agents,
 * panes, a Docker stack or a Fly machine on this host, sorted by RAM, each
 * expandable to its live agents, stack and workspace. Finished agents show
 * only as a count; they are listed once, under Finished (D10). No row label
 * is a pane id. Each live agent line of an expanded row has Stop, which
 * opens the resource action dialog (PAN-5845); remote agents get no Stop
 * (Fly actions are #5905).
 */
const TOP_ROWS = 10;

interface HeldByIssueSectionProps {
  held?: HeldResources;
  filter: string;
  onOpenTerminal?: (paneId: string) => void;
  /** PAN-5845: opens ResourceActionDialog for these items. */
  onAction?: (items: ResourceActionRequestItem[]) => void;
}

type OnAction = HeldByIssueSectionProps['onAction'];

export function HeldByIssueSection({ held, filter, onOpenTerminal, onAction }: HeldByIssueSectionProps) {
  const [showAll, setShowAll] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());

  // PAN-5847: a history annotation reveals its issue row when it sits past the top rows.
  useEffect(() => {
    function onReveal(event: Event) {
      const rowId = (event as CustomEvent<RevealRowDetail>).detail?.rowId;
      if (!held || showAll || !rowId?.startsWith('issue:')) return;
      const issueId = rowId.slice('issue:'.length);
      const index = held.issues.filter((row) => heldIssueMatchesFilter(row, filter)).findIndex((row) => row.issueId === issueId);
      if (index >= TOP_ROWS) flushSync(() => setShowAll(true));
    }
    window.addEventListener(REVEAL_ROW_EVENT, onReveal);
    return () => window.removeEventListener(REVEAL_ROW_EVENT, onReveal);
  }, [held, filter, showAll]);

  if (!held) return null;

  const rows = held.issues.filter((row) => heldIssueMatchesFilter(row, filter));
  if (filter.trim() !== '' && rows.length === 0) return null;
  const visible = showAll ? rows : rows.slice(0, TOP_ROWS);
  const ramBytes = held.issues.reduce((sum, row) => sum + row.memoryBytes, 0);

  function toggle(issueId: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(issueId)) next.delete(issueId);
      else next.add(issueId);
      return next;
    });
  }

  return (
    <section className="mb-6" aria-label="Held by issue">
      <div className="mb-2">
        <div className="eyebrow">Held</div>
        <h2 className="text-[15px] font-semibold text-foreground">Held by issue</h2>
        <p className="text-xs text-muted-foreground">
          {held.issues.length} {held.issues.length === 1 ? 'issue holds' : 'issues hold'} {held.liveAgentCount} live {held.liveAgentCount === 1 ? 'agent' : 'agents'} using {formatDecimalBytes(ramBytes)} of RAM. Each agent is counted once.
        </p>
      </div>
      {held.issues.length === 0 ? (
        <p className="border border-border px-4 py-3 text-sm text-muted-foreground">No issue holds anything on this machine.</p>
      ) : (
        <>
          <table className="w-full border border-border text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs uppercase text-muted-foreground">
                <th className="px-3 py-2 font-medium">Issue</th>
                <th className="px-3 py-2 font-medium">Agents</th>
                <th className="px-3 py-2 font-medium">Panes</th>
                <th className="px-3 py-2 font-medium">Stack</th>
                <th className="px-3 py-2 font-medium">Fly</th>
                <th className="px-3 py-2 text-right font-medium">RAM</th>
                <th className="px-3 py-2 text-right font-medium">Per hour</th>
                <th className="px-3 py-2"><span className="sr-only">Details</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {visible.map((row) => (
                <IssueRows
                  key={row.issueId}
                  row={row}
                  open={expanded.has(row.issueId)}
                  onToggle={() => toggle(row.issueId)}
                  onOpenTerminal={onOpenTerminal}
                  onAction={onAction}
                />
              ))}
            </tbody>
          </table>
          {rows.length > TOP_ROWS && (
            <button type="button" className="mt-2 text-xs text-muted-foreground hover:text-foreground hover:underline" onClick={() => setShowAll((current) => !current)}>
              {showAll ? `Show the top ${TOP_ROWS}` : `Show all ${rows.length}`}
            </button>
          )}
        </>
      )}
    </section>
  );
}

function IssueRows({ row, open, onToggle, onOpenTerminal, onAction }: {
  row: HeldIssue;
  open: boolean;
  onToggle: () => void;
  onOpenTerminal?: (paneId: string) => void;
  onAction: OnAction;
}) {
  return (
    <>
      <tr className="list-row" data-row-id={`issue:${row.issueId}`}>
        <td className="px-3 py-2">
          <button type="button" className="block font-mono-ui text-xs text-foreground underline-offset-2 hover:underline" onClick={() => navigateToIssue(row.issueId)}>
            {row.issueId}
          </button>
          {row.title && <span className="block max-w-[28ch] truncate text-xs text-muted-foreground">{row.title}</span>}
        </td>
        <td className="px-3 py-2">
          <span className="block text-foreground">{agentsCellText(row)}</span>
          {row.finishedCount > 0 && (
            <span className="block text-xs text-muted-foreground">
              {row.finishedCount} finished · {formatDecimalBytes(row.finishedMemoryBytes)} under Finished
            </span>
          )}
        </td>
        <td className="px-3 py-2 tabular-nums text-foreground">{row.paneCount}</td>
        <td className="px-3 py-2">{row.stack ? <span className="text-foreground">{row.stack.running} of {row.stack.total}</span> : <span className="text-muted-foreground">none</span>}</td>
        <td className="px-3 py-2">
          {row.flyMachine
            ? <span className="font-mono-ui text-xs text-foreground">{row.flyMachine.region} · {row.flyMachine.state === 'started' ? 'running' : row.flyMachine.state}</span>
            : <span className="text-muted-foreground">none</span>}
        </td>
        <td className="px-3 py-2 text-right font-mono-ui text-xs tabular-nums text-foreground">{formatDecimalBytes(row.memoryBytes)}</td>
        <td className="px-3 py-2 text-right"><PerHourCell row={row} /></td>
        <td className="px-3 py-2 text-right">
          <button
            type="button"
            aria-expanded={open}
            aria-label={`Show what ${row.issueId} holds`}
            className="px-1 text-muted-foreground hover:text-foreground"
            onClick={onToggle}
          >
            {open ? '▾' : '▸'}
          </button>
        </td>
      </tr>
      {open && (
        <tr className="list-meta" data-row-id={`issue-detail:${row.issueId}`}>
          <td colSpan={8} className="px-6 py-3 text-sm">
            <IssueDetail row={row} onOpenTerminal={onOpenTerminal} onAction={onAction} />
          </td>
        </tr>
      )}
    </>
  );
}

function IssueDetail({ row, onOpenTerminal, onAction }: { row: HeldIssue; onOpenTerminal?: (paneId: string) => void; onAction: OnAction }) {
  return (
    <div className="grid gap-3">
      <div>
        <div className="eyebrow mb-1">Live agents</div>
        {row.liveAgents.length === 0 && row.remoteAgents.length === 0 && <p className="text-muted-foreground">No live agent.</p>}
        {row.liveAgents.map((agent) => (
          <div key={agent.paneId} className="flex items-center gap-3">
            <span className="text-foreground">{agent.role} · {agentStateText(agent.state)}</span>
            <span className="font-mono-ui text-xs text-muted-foreground">{agent.model}</span>
            <span className="font-mono-ui text-xs text-muted-foreground">{agent.memoryBytes === null ? 'not measured' : formatDecimalBytes(agent.memoryBytes)}</span>
            <button type="button" className="text-xs text-muted-foreground hover:text-foreground hover:underline" onClick={() => onOpenTerminal?.(agent.paneId)}>
              Terminal
            </button>
            <button type="button" data-action="agent-stop" className="text-xs text-muted-foreground hover:text-foreground hover:underline" onClick={() => onAction?.([{ action: 'agent-stop', target: agent.paneId }])}>
              Stop
            </button>
          </div>
        ))}
        {row.remoteAgents.map((agent) => (
          <div key={agent.agentId} className="flex items-center gap-3">
            <span className="text-foreground">work (remote) · {agent.status}</span>
            <span className="font-mono-ui text-xs text-muted-foreground">{agent.model}</span>
          </div>
        ))}
      </div>
      <div>
        <div className="eyebrow mb-1">Docker stack</div>
        {row.stack
          ? <p className="text-foreground"><span className="font-mono-ui text-xs">{row.stack.composeProject}</span> · {row.stack.running} of {row.stack.total} containers running</p>
          : <p className="text-muted-foreground">No stack.</p>}
      </div>
      <div>
        <div className="eyebrow mb-1">Workspace</div>
        {row.workspacePath
          ? <p className="font-mono-ui text-xs text-foreground">{row.workspacePath}</p>
          : <p className="text-muted-foreground">unknown</p>}
      </div>
    </div>
  );
}

function PerHourCell({ row }: { row: HeldIssue }) {
  if (!row.flyMachine || row.flyMachine.state !== 'started') return <Money usd={0} suffix="/h" className="text-xs text-muted-foreground" />;
  if (row.usdPerHour === null) return <span className="text-xs text-muted-foreground">not measured</span>;
  return <Money usd={row.usdPerHour} suffix="/h" className="font-mono-ui tabular-nums text-signal-cost-foreground" />;
}

/** "work, 2 review · working": live roles counted, then one state word. Never a pane id. */
export function agentsCellText(row: HeldIssue): string {
  const counts = new Map<string, number>();
  for (const agent of row.liveAgents) counts.set(agent.role, (counts.get(agent.role) ?? 0) + 1);
  if (row.remoteAgents.length > 0) counts.set('work (remote)', row.remoteAgents.length);
  if (counts.size === 0) return 'none live';

  const roles = [...counts.entries()].map(([role, count]) => (count > 1 ? `${count} ${role}` : role)).join(', ');
  const blocked = row.liveAgents.filter((agent) => agent.state === 'blocked').length;
  if (blocked > 0) return `${roles} · ${blocked} waiting on you`;
  if (row.liveAgents.some((agent) => agent.state === 'working')) return `${roles} · working`;
  if (row.liveAgents.length > 0) return `${roles} · idle`;
  return `${roles} · ${row.remoteAgents.some((agent) => agent.status === 'running') ? 'running' : 'starting'}`;
}

export function heldIssueMatchesFilter(row: HeldIssue, filter: string): boolean {
  const query = filter.trim().toLowerCase();
  if (!query) return true;
  return [
    row.issueId,
    row.title,
    row.stack?.composeProject,
    ...row.liveAgents.flatMap((agent) => [agent.role, agent.model]),
  ]
    .filter((value): value is string => Boolean(value))
    .some((value) => value.toLowerCase().includes(query));
}
