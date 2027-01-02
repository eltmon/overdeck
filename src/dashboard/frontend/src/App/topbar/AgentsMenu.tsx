// The top bar's agents menu (PAN-5292 WI-E1, FR-E2, E-D17, E-D18).
//
// "N agents working ▾" opens a list of every working session from
// useAgentsWorking() — the one count every surface shares (PAN-5287 D-9) — plus
// "Open the Agents page", "Stop all agents…" and "Shut down Overdeck…"
// (PAN-5342 FR-8), each stop item with a sub-line saying what it does. It
// replaces the green RunningAgentsPill and the bar's red Stop-all button:
// running is blue, and the stops live one click deeper so they are never
// pressed by accident. Shut down is never disabled: it also stops idle
// sessions and the services.
//
// This is aggregate chrome (docs/DASHBOARD-ARCHITECTURE.md "Render discipline
// (PAN-4560)"): it subscribes to whole slices because it shows a cross-issue
// total, so it must stay a leaf and never move into AppChrome or App.
// PAN-6446: while closed it subscribes only to useAgentsWorking() and, since
// PAN-7208, to the token rate, which changes once a minute; the shared tick,
// the agent and issue slices, both queries and the row derivation live in
// AgentsMenuPopover, mounted only while the menu is open.

import { useEffect, useRef, useState, type RefObject } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown } from 'lucide-react';

import { selectIssues, useDashboardStore } from '../../lib/store';
import { CONVERSATIONS_SHARED_STALE_MS, useAgentsWorking, type WorkingRole, type WorkingRow } from '../../lib/selectors/agentsWorking';
import { formatIssueRef } from '../../lib/issueLabel';
import { navigateToDecisionSubject } from '../../lib/navigateToDecision';
import { navigateToIssue, relativeTime } from '../../components/AgentPillPopoverRow';
import type { Conversation } from '../../components/CommandDeck/ConversationList';
import { fetchConversations } from '../../lib/conversationListFetch';
import { fetchRegisteredProjects } from '../../components/CommandDeck/UnknownProjectState';
import { CONNECTION_TEXT, CONNECTION_WORDS, useShownConnection } from '../../components/ConnectionStatus';
import { triggerEmergencyStop } from '../../components/EmergencyStopOverlay';
import { triggerShutdownDialog } from '../../components/ShutdownDialog';
import { IssueAnchor } from '../../components/issue-link/IssueAnchor';
import { MenuItemButton, menuItemClass, MenuSeparator, MenuSurface } from '../../components/shared/ContextMenu';
import { formatTokenRate, rowRate, rowReporting, tokenRateView, useTokenRate, type TokenRateState, type TokenRateView } from '../../lib/tokenRate';
import { Tooltip, TooltipProvider } from '../../components/shared/Tooltip';
import { useSharedTick } from '../../lib/useSharedTick';
import { useUIPreferences } from '../../hooks/useUIPreferences';
import type { Agent, Issue } from '../../types';
import { TokenRateCard } from './TokenRateCard';
import { TokenRateGraph } from './TokenRateGraph';

const ROLE_WORDS: Record<WorkingRole, string> = {
  planning: 'planning',
  building: 'building',
  review: 'review',
  test: 'test',
  conversation: 'conversation',
  other: 'agent',
};

/** "No agents working" / "1 agent working" / "N agents working" (E-D18). */
export function agentsWorkingLabel(count: number): string {
  if (count === 0) return 'No agents working';
  return `${count} agent${count === 1 ? '' : 's'} working`;
}

/** "47k/min", "0/min", or a dash when the rate is unknown (PAN-7208). */
function rateText(view: TokenRateView): string {
  if (view.kind === 'missing') return '—';
  return `${formatTokenRate(view.kind === 'active' ? view.perMinute : 0)}/min`;
}

/**
 * PAN-7212: while the connection is not live, the rate says nothing about now. From 1280 to 1499 px,
 * where the bar has no room of its own for the connection words, they cover the rate; it keeps its size.
 */
const RATE_COVERED = 'xl:max-[1499px]:invisible';

interface MenuRow {
  row: WorkingRow;
  title: string;
  subLine: string;
  activityAt: string | undefined;
}

function navigateToAgentsPage(): void {
  if (window.location.pathname !== '/agents') window.history.pushState({}, '', '/agents');
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** The issue that a click on the row opens; null for a conversation and for an agent of the Agents page. */
function issueOfRow(row: WorkingRow): string | null {
  return row.kind !== 'conversation' && row.issueId && row.role !== 'other' ? row.issueId : null;
}

function openRow(row: WorkingRow): void {
  const issueId = issueOfRow(row);
  if (row.kind === 'conversation') navigateToDecisionSubject({ id: row.id, source: 'conversation' });
  else if (issueId) navigateToIssue(issueId);
  else navigateToAgentsPage();
}

function timestamp(iso: string | undefined): number {
  const parsed = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

export function AgentsMenu() {
  const working = useAgentsWorking();
  const [open, setOpen] = useState(false);
  const [cardOpen, setCardOpen] = useState(false);
  // A click holds the card closed until the next hover or focus: the closing menu
  // returns the focus to the button, and Radix then asks for the card to open.
  // Ending the hold drops that request too. Radix cannot withdraw it itself, since
  // it sees `open={false}` and has nothing to close.
  const [cardHeld, setCardHeld] = useState(false);
  const endCardHold = () => {
    if (open || !cardHeld) return;
    setCardHeld(false);
    setCardOpen(false);
  };
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const count = working.count;
  const { prefs } = useUIPreferences();
  const tokenRate = useTokenRate(prefs.tokenRate);
  const view = tokenRateView(tokenRate, working.rows.map(rowReporting));
  const label = agentsWorkingLabel(count);
  const name = !prefs.tokenRate || view.kind === 'missing' ? label : `${label}, ${rateText(view).replace('/min', '')} tokens per minute`;
  const connection = useShownConnection((s) => s.phase);

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      aria-haspopup="menu"
      aria-expanded={open}
      data-testid="agents-menu-trigger"
      onClick={() => {
        setOpen((value) => !value);
        setCardHeld(true);
      }}
      onPointerEnter={endCardHold}
      onPointerLeave={endCardHold}
      onBlur={endCardHold}
      className="chrome-control inline-flex h-7 items-center gap-[7px] whitespace-nowrap rounded-md border border-border bg-card px-2.5 text-[12.5px] text-foreground transition-colors hover:bg-accent group-data-[out~=padding]/topbar:gap-1 group-data-[out~=padding]/topbar:px-1.5"
    >
      {/* PAN-8428: the width decides which words show, so the whole name stands apart from them. */}
      <span className="sr-only">{name}</span>
      <span
        data-testid="agents-menu-dot"
        aria-hidden="true"
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${count > 0 ? 'bg-state-live' : 'bg-state-waiting'}`}
      />
      <span className="max-sm:hidden group-data-[out~=agents-words]/topbar:hidden" aria-hidden="true">{label}</span>
      <span className="sm:hidden group-data-[out~=agents-words]/topbar:inline" aria-hidden="true">{count}</span>
      {prefs.tokenRate && (
        // Not from 1024 px (lg): there the breadcrumb needs this room (pan-6977-responsive.spec.ts).
        <span aria-hidden="true" className="relative hidden items-center gap-[7px] min-[1100px]:inline-flex group-data-[out~=rate]/topbar:hidden">
          <span className={`inline-flex max-xl:hidden ${connection ? RATE_COVERED : ''}`}><TokenRateGraph view={view} width={48} height={16} /></span>
          {/* Room for the widest rate, "999k/min": a rate that changes or goes stale moves nothing. */}
          <span data-testid="token-rate-value" className={`min-w-[6.75ch] text-right tabular-nums text-muted-foreground ${connection ? RATE_COVERED : ''}`}>
            {rateText(view)}
          </span>
          {connection && (
            <span data-testid="token-rate-connection"
              className={`absolute inset-0 hidden items-center justify-center text-[11px] font-medium xl:max-[1499px]:flex ${CONNECTION_TEXT[connection]}`}>
              {CONNECTION_WORDS[connection]}
            </span>
          )}
        </span>
      )}
      <ChevronDown className="h-3.5 w-3.5 text-muted-foreground max-sm:hidden group-data-[out~=agents-words]/topbar:hidden" aria-hidden="true" />
    </button>
  );

  return (
    <div ref={wrapRef} className="relative">
      {prefs.tokenRate ? (
        <TooltipProvider delayDuration={300}>
          <Tooltip
            side="bottom"
            content={<TokenRateCard state={tokenRate} view={view} rows={working.rows} />}
            open={cardOpen && !open && !cardHeld}
            onOpenChange={setCardOpen}
          >
            {trigger}
          </Tooltip>
        </TooltipProvider>
      ) : trigger}
      {open && (
        <AgentsMenuPopover
          rows={working.rows}
          count={count}
          tokenRate={prefs.tokenRate ? { state: tokenRate, view } : null}
          onClose={() => setOpen(false)}
          triggerRef={triggerRef}
        />
      )}
    </div>
  );
}

function RowRate({ state, row }: { state: TokenRateState; row: WorkingRow }) {
  const { text, title } = rowRate(state, row);
  return <span data-testid="agents-menu-row-rate" title={title} className="block tabular-nums">{text}</span>;
}

function AgentsMenuPopover({ rows, count, tokenRate, onClose, triggerRef }: {
  rows: WorkingRow[];
  count: number;
  /** Null while the Appearance switch is off (PAN-7208). */
  tokenRate: { state: TokenRateState; view: TokenRateView } | null;
  onClose: () => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
}) {
  // PAN-6445: the row times advance on the shared 5 s tick, not on App re-renders.
  const tick = useSharedTick();
  const agentsById = useDashboardStore((s) => s.agentsById) as unknown as Record<string, Agent | undefined>;
  const issues = useDashboardStore(selectIssues) as unknown as Issue[];
  // PAN-6485: read the ['conversations'] cache useAgentsWorking keeps fresh; no
  // second 10 s poller, and no refetch on open while the data is fresh.
  const { data: conversations } = useQuery({
    queryKey: ['conversations'],
    queryFn: fetchConversations,
    staleTime: CONVERSATIONS_SHARED_STALE_MS,
  });
  const { data: projects } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects });

  // The React Compiler memoizes this derivation (PAN-6446: no manual memo).
  const projectName = new Map((Array.isArray(projects) ? projects : []).map((p) => [p.key, p.name || p.key]));
  const conversationByName = new Map(
    (Array.isArray(conversations) ? conversations : []).map((c: Conversation) => [c.name, c]),
  );
  const issueTitle = new Map(issues.map((issue) => [issue.identifier.toUpperCase(), issue.title]));
  const menuRows = rows
    .map((row): MenuRow => {
      let title: string;
      let model: string | null | undefined;
      let activityAt: string | undefined;
      if (row.kind === 'conversation') {
        const conv = conversationByName.get(row.id);
        title = row.label;
        model = conv?.model;
        activityAt = conv?.lastActivityAt ?? conv?.createdAt;
      } else {
        const agent = agentsById[row.id];
        title = formatIssueRef(row.issueId, row.issueId ? issueTitle.get(row.issueId.toUpperCase()) : undefined) ?? row.id;
        model = agent?.model;
        activityAt = agent?.lastActivity ?? agent?.startedAt;
      }
      const project = row.projectKey ? projectName.get(row.projectKey) ?? row.projectKey : undefined;
      const subLine = [project, ROLE_WORDS[row.role], model || undefined].filter(Boolean).join(' · ');
      return { row, title, subLine, activityAt };
    })
    .sort((a, b) => timestamp(b.activityAt) - timestamp(a.activityAt));

  const now = tick.getTime();

  return (
    <MenuSurface
      aria-label="Agents working"
      data-testid="agents-menu"
      onClose={onClose}
      returnFocusRef={triggerRef}
      className="absolute right-0 top-full z-50 mt-1.5 w-[340px]"
    >
      <div className="flex items-center justify-between gap-2 px-2 pb-1 pt-1.5">
        <span className="eyebrow">Working now</span>
        {tokenRate && (
          <span className="inline-flex items-center gap-2 text-[11.5px] tabular-nums text-muted-foreground">
            <TokenRateGraph view={tokenRate.view} width={96} height={24} />
            <span data-testid="agents-menu-rate">{rateText(tokenRate.view)}</span>
          </span>
        )}
      </div>
      {menuRows.length === 0 ? (
        <div className="px-3 py-1.5 text-xs text-muted-foreground">Nothing is running.</div>
      ) : (
        menuRows.map(({ row, title, subLine, activityAt }) => {
          const issueId = issueOfRow(row);
          const open = () => {
            onClose();
            openRow(row);
          };
          const content = (
            <>
              <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-state-live" />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{title}</span>
                {subLine && <span className="block truncate text-[11.5px] text-muted-foreground">{subLine}</span>}
              </span>
              <span className="ml-auto shrink-0 text-right text-[11px] text-muted-foreground">
                {tokenRate && <RowRate state={tokenRate.state} row={row} />}
                {activityAt ? relativeTime(activityAt, now) : ''}
              </span>
            </>
          );
          return issueId
            ? <IssueAnchor key={row.key} role="menuitem" data-testid="agents-menu-row" issueId={issueId} onOpen={open} className={menuItemClass()}>{content}</IssueAnchor>
            : <MenuItemButton key={row.key} data-testid="agents-menu-row" onClick={open}>{content}</MenuItemButton>;
        })
      )}
      <MenuSeparator />
      <MenuItemButton
        onClick={() => {
          onClose();
          navigateToAgentsPage();
        }}
      >
        Open the Agents page
      </MenuItemButton>
      <MenuItemButton
        destructive
        disabled={count === 0}
        title={count === 0 ? 'No agents are working' : undefined}
        onClick={() => {
          onClose();
          triggerEmergencyStop();
        }}
      >
        <span className="min-w-0 flex-1">
          <span className="block">Stop all agents…</span>
          <span className="block text-[11.5px] text-muted-foreground">Kills every agent now. Work in progress is cut off.</span>
        </span>
      </MenuItemButton>
      <MenuItemButton
        onClick={() => {
          onClose();
          triggerShutdownDialog();
        }}
      >
        <span className="min-w-0 flex-1">
          <span className="block">Shut down Overdeck…</span>
          <span className="block text-[11.5px] text-muted-foreground">
            Lets each agent finish its current step, then stops everything. Safe to reboot after.
          </span>
        </span>
      </MenuItemButton>
    </MenuSurface>
  );
}
