/**
 * DrawerAgentSession — renders one issue-scoped agent session as a transcript
 * or live terminal.
 *
 * The toolbar can expose the shared Conversation | Short | Terminal selector through
 * `onChangeView`; its parent owns the active view mode. The component picks the
 * requested issue agent (defaulting to the active work agent) and renders its
 * JSONL transcript (`<ConversationPanel>`) or tmux terminal (`<XTerminal>`).
 * A conversation linked to the issue (PAN-6824) is a session here too: it is in
 * the same picker, and `LinkedConversationSession` renders its real row.
 * When an issue has multiple agents — e.g. a swarm — the compact picker changes
 * sessions independently, so the parent-owned selection survives view switches.
 *
 * A work agent's `id` is both its tmux session name and its session-file key,
 * so a `Conversation` can be synthesized from the `Agent` alone — the same
 * shape `SessionPanel` synthesizes from a `SessionNode`.
 *
 * Layouts: `toolbar` (default, the dock and page/rail density) shows the view
 * toggle, a `<select>` picker, the branch chip and the Tools button in one
 * row. `conversation-header` (PAN-5244) is the per-agent conversation
 * surface of both shells (the drawer and the Stage issue tab, PAN-5246): a
 * header row (agent name with a menu of every agent, view toggle, Tools) and
 * a meta row (status, last activity of a live agent, branch chip, model · harness, cost, agent id, start
 * time) above the transcript.
 */

import { useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { GitFork, TriangleAlert, AlertCircle, Wrench, ChevronDown, Copy } from 'lucide-react';

import type { Conversation } from '../CommandDeck/ConversationList';
import { ConversationPanel } from '../chat/ConversationPanel';
import { PendingAgentRequestCards } from '../chat/PendingAgentRequestCard';
import { StartAgentCta } from '../issue-view/StartAgentCta';
import { useIssueRecord } from '../issue-view/useIssueRecord';
import { WorkStory } from '../issue-view/WorkStory';
import type { SessionView } from '../issue-detail/issueTabs';
import { XTerminal } from '../XTerminal';
import { OpenConversationButton } from '../XTerminalStatusBanner';
import { SESSION_TONE_TEXT } from '../../lib/sessionActivityWords';
import { useKeptTerminal } from '../../lib/useKeptTerminal';
import { useLastActive } from '../../lib/useLastActive';
import { useSessionActivityWords } from '../../lib/useSessionActivityWords';
import type { ActivitySection } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { toSessionNode } from '../issue-view/useIssueView';
import { useConversationUiState } from '../../hooks/useConversationUiState';
import { agentDisplayName, agentToConversation, isEndedAgent, sortIssueAgents, type SessionAgent } from '../../lib/agentConversation';
import { getFriendlyModelName } from '../../lib/dashboard-utils';
import { Money } from '../shared/Money';
import { selectAgentById, useDashboardStore, useDerivedIssueState } from '../../lib/store';
import { useConnectionState } from '../../lib/connectionState';
import { useAgentSessionOutcome } from '../../lib/useSessionOutcome';
import { SESSION_ENDED_FALLBACK } from '../../lib/sessionOutcome';
import { ViewToggle } from '../shared/ViewToggle';
import { MenuItemButton, MenuOverlay, MenuSurface } from '../shared/ContextMenu';
import { LinkedMachineNotice } from '../issue-detail/LinkedMachineNotice';
import { issueConversationName, wroteIssue, type IssueConversation, type IssueConversationsState } from '../issue-detail/useIssueConversations';
import { NoAgentPrNotice } from './NoAgentPrNotice';
import { noAgentPrNotice } from './deriveNoAgentPrNotice';
import styles from '../CommandDeck/styles/command-deck.module.css';

// Re-exported so existing importers (IssueDrawer, dock, tests) keep working —
// the definitions live in lib/agentConversation.ts (PAN-3090).
export { sortIssueAgents, type SessionAgent } from '../../lib/agentConversation';

interface AgentGitInfo {
  actualBranch: string | null;
  branchDrifted: boolean;
  workspaceMissing: boolean;
  expectedBranch: string | null;
  workspacePath?: string | null;
}

async function fetchAgentGitInfo(agentId: string): Promise<AgentGitInfo | null> {
  const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}/git-info`);
  if (!res.ok) return null;
  return res.json();
}

/**
 * Pick the agent the drawer should show by default: the active work agent,
 * then any work agent, then any active agent, then whatever exists.
 */
export function pickDefaultDrawerAgent(agents: readonly SessionAgent[]): SessionAgent | null {
  const live = agents.filter((agent) => !isEndedAgent(agent));
  return (
    live.find((agent) => agent.role === 'work')
    ?? agents.find((agent) => agent.role === 'work')
    ?? live[0]
    ?? agents[0]
    ?? null
  );
}

/**
 * Pick the session to show by default: a live work agent, then a live linked
 * conversation, then the agent rules above, then the latest conversation.
 * `conversations` is ordered by `linkedIssueConversations` (PAN-6824). One that
 * neither is linked to this issue nor wrote its commits only visited it, so it
 * never displaces an agent. One that wrote them goes before an agent that did
 * not work on the issue, such as its reviewer (PAN-7324). One that only ran in a
 * checkout of the issue is never chosen: the message box would write to a
 * conversation that has nothing to do with the issue (PAN-8029).
 */
export function pickDefaultSessionId(agents: readonly SessionAgent[], listed: readonly IssueConversation[], issueId: string): string | null {
  const conversations = listed.filter((conversation) => conversation.checkout === undefined);
  const agent = pickDefaultDrawerAgent(agents);
  if (agent?.role === 'work' && !isEndedAgent(agent)) return agent.id;
  const live = conversations.find((conversation) => conversation.sessionAlive && (ownsWork(conversation, issueId) || !agent));
  const author = agent?.role === 'work' ? undefined : conversations.find(wroteIssue);
  return live?.name ?? author?.name ?? agent?.id ?? conversations[0]?.name ?? null;
}

/** Whether the issue's work is this conversation's: it is linked to the issue, or it wrote the commits. */
function ownsWork(conversation: IssueConversation, issueId: string | null | undefined): boolean {
  return isLinkedTo(conversation, issueId) || wroteIssue(conversation);
}

function isLinkedTo(conversation: Conversation, issueId: string | null | undefined): boolean {
  return Boolean(issueId) && conversation.issueId?.toUpperCase() === issueId?.toUpperCase();
}

/** `open`: the row does not say whether it works (the issue's own conversation rows leave it out), so neither do we. */
function conversationStatus(conversation: Conversation): 'working' | 'idle' | 'open' | 'ended' {
  if (!conversation.sessionAlive) return 'ended';
  return conversation.isWorking ? 'working' : conversation.isWorking === false ? 'idle' : 'open';
}

/** The header's status: the same words as the session's row in the list and in the left column (PAN-7454). */
function SectionStatus({ section, issueId }: { section: ActivitySection; issueId: string | null | undefined }) {
  const words = useSessionActivityWords(toSessionNode(section), issueId);
  return <span data-testid="drawer-agent-status" className={SESSION_TONE_TEXT[words.tone]}>{words.text}</span>;
}

/** PAN-8031: when a live agent last did something. Its own component, so that the minute does not render the panel. */
function LastActive({ agent }: { agent: SessionAgent }) {
  const text = useLastActive(agent.id, agent.lastActivity);
  return text ? <><span aria-hidden>·</span><span data-testid="drawer-agent-active">{text}</span></> : null;
}

function agentOptionLabel(agent: SessionAgent): string {
  const slotMatch = /^agent-[a-z]+-\d+-slot-(\d+)$/i.exec(agent.id);
  if (slotMatch) return `Slot ${slotMatch[1]} · ${agent.id}`;

  const role = agent.role ? `${agent.role[0]!.toUpperCase()}${agent.role.slice(1)}` : 'Agent';
  return `${role} · ${agent.id}`;
}

/** The pulse beside the agent's name, only while the words say that the machine works. */
function SectionDot({ section, issueId }: { section: ActivitySection; issueId: string | null | undefined }) {
  return useSessionActivityWords(toSessionNode(section), issueId).tone === 'live'
    ? <span aria-hidden data-testid="drawer-agent-pulse" className="h-2 w-2 animate-pulse rounded-full bg-info motion-reduce:animate-none" />
    : null;
}

interface DrawerAgentSessionProps {
  view: SessionView;
  agents: readonly SessionAgent[];
  /** Conversations that worked on the issue, best default first (PAN-6824, PAN-7324). */
  conversations?: readonly IssueConversation[];
  /** Whether `conversations` is complete. "No agent has run" shows only then. */
  conversationsState?: IssueConversationsState;
  /** The agent id or linked-conversation name to display, resolved by the parent. */
  agentId: string | null;
  onSelectAgent: (agentId: string) => void;
  /** Switch the shared session surface between transcript and terminal modes. */
  onChangeView?: (view: SessionView) => void;
  /** What `useActivityQuery(issueId)` holds: the header's status comes from here when it knows the session. */
  sections?: readonly ActivitySection[] | undefined;
  /** Needed for the no-agent start surface (StartAgentCta). */
  issueId?: string | null;
  /** Hide ConversationPanel's composer — the parent provides its own (simple mode). */
  hideComposer?: boolean;
  /** 'conversation-header' (PAN-5244, drawer density): header row, meta row and an agent menu instead of the toolbar and <select>. */
  layout?: 'toolbar' | 'conversation-header';
  /** conversation-header layout only: rendered between the meta row and the transcript (the reviewers row). */
  belowHeader?: ReactNode;
}

function AgentMenuRow({ agent, selected, onSelect }: { agent: SessionAgent; selected: boolean; onSelect: () => void }) {
  const outcome = useAgentSessionOutcome(agent);
  const status = isEndedAgent(agent) ? (outcome ?? SESSION_ENDED_FALLBACK).label : 'active';
  return (
    <MenuItemButton active={selected} data-testid={`drawer-agent-option-${agent.id}`} onClick={onSelect}>
      <span className="min-w-0 flex-1 truncate">{agentOptionLabel(agent)}</span>
      <span className="shrink-0 font-mono-ui text-[11.5px] text-muted-foreground">{status}</span>
    </MenuItemButton>
  );
}

interface SessionPickerProps {
  agents: readonly SessionAgent[];
  conversations: readonly Conversation[];
  selectedId: string;
  onSelect: (id: string) => void;
}

/** conversation-header layout: the session's name, and a menu when the issue has more than one. */
function SessionPicker({ name, agents, conversations, selectedId, onSelect }: SessionPickerProps & { name: ReactNode }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  if (agents.length + conversations.length <= 1) {
    return <span data-testid="drawer-agent-name" className="inline-flex min-w-0 items-center gap-[8px] whitespace-nowrap text-[13.5px] font-semibold text-foreground">{name}</span>;
  }
  const select = (id: string) => { setOpen(false); onSelect(id); };
  const menuLabel = [
    agents.length > 0 ? `${agents.length} agents` : null,
    conversations.length > 0 ? `${conversations.length} conversations` : null,
  ].filter(Boolean).join(' and ');
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="drawer-agent-picker"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Every agent and conversation on this issue, workers included"
        onClick={() => setOpen((value) => !value)}
        className="-ml-[6px] inline-flex min-w-0 items-center gap-[8px] whitespace-nowrap rounded-[var(--radius)] px-[6px] py-[2px] text-[13.5px] font-semibold text-foreground transition-colors hover:bg-accent"
      >
        {name}<ChevronDown aria-hidden className="h-[14px] w-[14px] shrink-0 text-muted-foreground" />
      </button>
      {open && (
        <>
          <MenuOverlay onClick={() => setOpen(false)} />
          <MenuSurface
            aria-label={`${menuLabel} on this issue`}
            data-testid="drawer-agent-menu"
            onClose={() => setOpen(false)}
            returnFocusRef={triggerRef}
            className="absolute left-[14px] top-full z-[1000] mt-1 w-[340px]"
          >
            {agents.map((candidate) => (
              <AgentMenuRow key={candidate.id} agent={candidate} selected={candidate.id === selectedId} onSelect={() => select(candidate.id)} />
            ))}
            {conversations.map((candidate) => (
              <MenuItemButton
                key={candidate.name}
                active={candidate.name === selectedId}
                data-testid={`drawer-conversation-option-${candidate.name}`}
                onClick={() => select(candidate.name)}
              >
                <span className="min-w-0 flex-1 truncate">{issueConversationName(candidate)}</span>
                <span className="shrink-0 font-mono-ui text-[11.5px] text-muted-foreground">{conversationStatus(candidate)}</span>
              </MenuItemButton>
            ))}
          </MenuSurface>
        </>
      )}
    </>
  );
}

/** toolbar layout: the compact session picker, shown when the issue has more than one session. */
function SessionSelect({ agents, conversations, selectedId, onSelect }: SessionPickerProps) {
  if (agents.length + conversations.length <= 1) return null;
  return (
    <>
      <span className="text-[10px] font-medium uppercase tracking-[0.08em] text-muted-foreground">Agent</span>
      <select
        value={selectedId}
        onChange={(event) => onSelect(event.target.value)}
        aria-label="Select agent session"
        className="min-w-0 rounded-[var(--radius-sm)] border border-border bg-card px-[8px] py-[4px] text-[12px] text-foreground"
      >
        {agents.map((candidate) => <option key={candidate.id} value={candidate.id}>{agentOptionLabel(candidate)}</option>)}
        {conversations.map((candidate) => <option key={candidate.name} value={candidate.name}>{issueConversationName(candidate)}</option>)}
      </select>
    </>
  );
}

interface LinkedConversationSessionProps {
  conversation: Conversation;
  /** What the server reports for this session when it is one of the issue's agents. */
  section: ActivitySection | undefined;
  issueId: string | null | undefined;
  view: SessionView;
  layout: 'toolbar' | 'conversation-header';
  viewToggle: ReactNode;
  toolsButton: ReactNode;
  picker: ReactNode;
  hideToolCalls: boolean;
  onToggleHideToolCalls: () => void;
  hideComposer: boolean;
  onChangeView?: ((view: SessionView) => void) | undefined;
  /** What the operator can do next, above the transcript: the pick-up fix and the start controls (PAN-6829). */
  notice: ReactNode;
}

/** PAN-7060: the facts under the agent's name. They wrap between facts; a separator stays with the fact before it. */
function AgentMetaRow({ items }: { items: readonly ReactNode[] }) {
  return (
    <div data-testid="drawer-agent-meta" className="flex shrink-0 flex-wrap items-center gap-x-[8px] gap-y-[2px] whitespace-nowrap border-b border-border px-[20px] pb-[9px] pt-[7px] text-[12px] text-muted-foreground">
      {items.map((item, index) => (
        <span key={index} className="flex min-w-0 max-w-full items-center gap-[8px]">
          {item}
          {index < items.length - 1 && <span aria-hidden>·</span>}
        </span>
      ))}
    </div>
  );
}

/**
 * PAN-6824: a conversation linked to the issue. It renders the listed row, not
 * a synthesized one: its terminal session and transcript are not its name.
 */
function LinkedConversationSession({ conversation, section, issueId, view, layout, viewToggle, toolsButton, picker, hideToolCalls, onToggleHideToolCalls, hideComposer, onChangeView, notice }: LinkedConversationSessionProps) {
  const status = conversationStatus(conversation);
  const started = new Date(conversation.createdAt);
  const panel = view === 'short' ? (
    <ShortView issueId={issueId} conversation={conversation} />
  ) : (
    <ConversationPanel
      key={conversation.name}
      conversation={conversation}
      viewMode={view}
      onViewModeChange={onChangeView}
      embedded
      hideToolCalls={hideToolCalls}
      onToggleHideToolCalls={onToggleHideToolCalls}
      hideComposer={hideComposer}
    />
  );
  if (layout === 'toolbar') {
    return (
      <div data-testid={`drawer-tab-panel-${view}`} className="flex min-h-0 flex-1 flex-col gap-[10px]">
        <div className="flex shrink-0 items-center gap-[8px]">{viewToggle}{picker}{toolsButton}</div>
        <LinkedMachineNotice conversation={conversation} />
        {notice}
        <div className="min-h-0 flex-1 overflow-hidden rounded-[var(--radius)] border border-border">{panel}</div>
      </div>
    );
  }
  const metaItems: ReactNode[] = [
    section
      ? <SectionStatus section={section} issueId={issueId} />
      : <span data-testid="drawer-agent-status" className={status === 'working' ? 'text-info-foreground' : 'text-body-foreground'}>{status}</span>,
    conversation.branch ? <span className="truncate font-mono-ui">{conversation.branch}</span> : null,
    conversation.model ? <span>{getFriendlyModelName(conversation.model)}{conversation.harness ? ` · ${conversation.harness}` : ''}</span> : null,
    conversation.totalCost ? (
      <span data-testid="drawer-agent-cost" className="font-mono-ui tabular-nums text-signal-cost-foreground"><Money usd={conversation.totalCost} /></span>
    ) : null,
    <span className="font-mono-ui">{conversation.name}</span>,
    Number.isNaN(started.getTime()) ? null : (
      <span data-testid="drawer-agent-started" title={conversation.createdAt}>
        started {started.toLocaleString([], { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
      </span>
    ),
  ].filter((item) => item !== null);
  return (
    <div data-testid={`drawer-tab-panel-${view}`} className="flex min-h-0 flex-1 flex-col">
      <div data-section="AgentsLane" data-testid="drawer-agent-header" className="relative flex shrink-0 flex-wrap items-center gap-x-[8px] gap-y-[6px] px-[20px] pt-[9px]">
        {picker}
        {viewToggle}
        <span className="flex-1" />
        {toolsButton}
      </div>
      <AgentMetaRow items={metaItems} />
      <LinkedMachineNotice conversation={conversation} />
      {notice && <div className="shrink-0 border-b border-border px-[20px] py-[10px] empty:hidden">{notice}</div>}
      <div data-section="SessionPanel" className="contents">
        <div className="min-h-0 flex-1 overflow-hidden">{panel}</div>
      </div>
    </div>
  );
}

/** PAN-8026: what the session did, in sentences, in the place of its transcript. */
function ShortView({ issueId, conversation, agentId }: { issueId: string | null | undefined; conversation: Conversation; agentId?: string }) {
  const title = useIssueRecord(issueId ?? null).issue?.title ?? issueId ?? 'this issue';
  return <WorkStory key={conversation.name} conversation={conversation} agentId={agentId} issueTitle={title} />;
}

const NO_CONVERSATIONS: readonly IssueConversation[] = [];

export function DrawerAgentSession({ view, agents, conversations = NO_CONVERSATIONS, conversationsState = 'ready', agentId, onSelectAgent, onChangeView, issueId, sections, hideComposer = false, layout = 'toolbar', belowHeader }: DrawerAgentSessionProps) {
  const testId = `drawer-tab-panel-${view}`;
  const orderedAgents = useMemo(() => sortIssueAgents(agents), [agents]);

  const agent = useMemo(
    () => orderedAgents.find((candidate) => candidate.id === agentId) ?? null,
    [agentId, orderedAgents],
  );
  const linked = agent ? null : conversations.find((candidate) => candidate.name === agentId) ?? null;
  const conversation = useMemo(() => (agent ? agentToConversation(agent) : null), [agent]);
  const outcome = useAgentSessionOutcome(agent);
  const terminal = useKeptTerminal(agent?.id ?? '', view === 'terminal', agent && !isEndedAgent(agent) ? agent.id : null);
  const section = sections?.find((candidate) => candidate.sessionId === (agent?.id ?? linked?.tmuxSession));
  // PAN-6397 FR-16: until a snapshot from the server has applied, the store's
  // agent list may be empty or stale (the localStorage cache can predate an
  // agent), so "no agent has run" would be a guess.
  const liveSnapshot = useConnectionState((s) => s.liveSnapshot);

  // Tool-call visibility toggle for the embedded ConversationPanel. Keyed by
  // agent.id (== session name) so it matches SessionPanel's key for the same
  // agent and the standalone conversation view. (PAN-XXXX)
  const { hideToolCalls, toggleHideToolCalls } = useConversationUiState(agent?.id ?? linked?.name ?? '');

  // PAN-1523: surface the agent's actual branch + drift/missing-workspace
  // state. ConversationPanel is embedded here so its own header is hidden;
  // the chip lives in the drawer toolbar instead.
  const { data: gitInfo } = useQuery({
    queryKey: ['agent-git-info', agent?.id],
    queryFn: () => (agent ? fetchAgentGitInfo(agent.id) : Promise.resolve(null)),
    enabled: !!agent,
    staleTime: 30_000,
    refetchInterval: 30_000,
  });

  // conversation-header layout: the read-model snapshot carries `paused` and
  // `costSoFar`, which SessionAgent does not.
  const snapshot = useDashboardStore(selectAgentById(agent?.id ?? ''));

  // PAN-5934: what the empty Conversation state says about an open PR, or
  // null — computed before the early return below, since both empty-state
  // layouts need it.
  const derived = useDerivedIssueState(issueId ? issueId.toUpperCase() : null);
  const prNotice = issueId ? noAgentPrNotice(derived, issueId) : null;

  const terminalDisabledReason = linked
    ? (linked.sessionAlive ? undefined : `${SESSION_ENDED_FALLBACK.label} — no live terminal to attach`)
    : !agent
    ? 'No agent selected — start work to attach a terminal'
    : isEndedAgent(agent)
      ? `${(outcome ?? SESSION_ENDED_FALLBACK).label} — no live terminal to attach`
      : undefined;
  const viewToggle = onChangeView ? (
    <ViewToggle
      ariaLabel="Agent session view"
      value={view}
      onChange={onChangeView}
      options={[
        { id: 'conversation', label: 'Conversation' },
        { id: 'short', label: 'Short' },
        {
          id: 'terminal',
          label: 'Terminal',
          disabled: Boolean(terminalDisabledReason),
          disabledReason: terminalDisabledReason,
        },
      ]}
    />
  ) : null;

  // Short has no tool calls to hide.
  const toolsButton = (extraClass: string) => view === 'short' ? null : (
    <button
      type="button"
      className={`${extraClass}${styles.conversationAboutToggle} ${hideToolCalls ? styles.conversationAboutToggleActive : ''}`}
      onClick={toggleHideToolCalls}
      title={hideToolCalls ? 'Show tool calls' : 'Hide tool calls'}
      aria-label={hideToolCalls ? 'Tools: show tool calls' : 'Tools: hide tool calls'}
      aria-pressed={hideToolCalls}
    >
      <Wrench size={14} />
      <span>Tools</span>
    </button>
  );

  if (linked) {
    const pickerProps = { agents: orderedAgents, conversations, selectedId: linked.name, onSelect: onSelectAgent };
    const header = layout === 'conversation-header';
    // Never next to a working conversation: the fix can tell the operator to detach its worktree.
    const working = (linked.sessionAlive && linked.isWorking === true) || Boolean(derived?.prOutsidePipeline?.workingConversation);
    // A chat that only visited the issue does not own it, so the no-agent surface stays available.
    const onlyVisited = agents.length === 0 && !ownsWork(linked, issueId);
    const showPrNotice = prNotice !== null && (onlyVisited || Boolean(derived?.prOutsidePipeline) || derived?.pr?.isDraft === true);
    return (
      <LinkedConversationSession
        conversation={linked}
        section={section}
        issueId={issueId}
        view={view}
        layout={layout}
        viewToggle={viewToggle}
        toolsButton={toolsButton(header ? '' : 'ml-auto ')}
        picker={header ? (
          <SessionPicker
            {...pickerProps}
            name={(
              <>
                {linked.isWorking && linked.sessionAlive && <span aria-hidden className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-info motion-reduce:animate-none" />}
                <span className="truncate">{issueConversationName(linked)}</span>
              </>
            )}
          />
        ) : <SessionSelect {...pickerProps} />}
        hideToolCalls={hideToolCalls}
        onToggleHideToolCalls={toggleHideToolCalls}
        hideComposer={hideComposer}
        onChangeView={onChangeView}
        // PAN-6397 FR-16: before a live snapshot, the agent list is a guess, so no "no agent" notice or Start CTA.
        notice={liveSnapshot && !working && (showPrNotice || onlyVisited) ? (
          <>
            {showPrNotice && <NoAgentPrNotice notice={prNotice} density="card" />}
            {onlyVisited && issueId && <StartAgentCta issueId={issueId} density="console" />}
          </>
        ) : null}
      />
    );
  }

  if (!agent && !linked && (!liveSnapshot || conversationsState !== 'ready')) {
    return (
      <div
        data-testid={testId}
        className={layout === 'conversation-header' ? 'flex min-h-0 flex-1 flex-col' : 'rounded-[var(--radius)] border border-dashed border-border bg-card/60 p-[18px]'}
      >
        <p data-section="AgentsLoading" className={`text-[12px] text-muted-foreground${layout === 'conversation-header' ? ' m-auto px-[20px] py-[32px]' : ''}`}>
          {liveSnapshot && conversationsState === 'failed' ? 'Overdeck could not read which conversations worked on this issue.' : 'Loading agents…'}
        </p>
      </div>
    );
  }

  if (!agent || !conversation) {
    if (layout === 'conversation-header') {
      return (
        <div data-testid={testId} className="flex min-h-0 flex-1 flex-col">
          <div data-section="StartAgentCta" data-testid="drawer-start-surface" className="m-auto w-full max-w-[440px] px-[20px] py-[32px]">
            {prNotice ? (
              <NoAgentPrNotice notice={prNotice} density="console" />
            ) : (
              <>
                <div className="mb-[4px] text-[15px] font-semibold text-foreground">No agent has run on this issue yet</div>
                <p className="mb-[16px] text-[13px] leading-[1.6] text-body-foreground">
                  {view === 'terminal'
                    ? "Plan it first, or start work directly. Overdeck creates the workspace, and the agent's live terminal appears here while it works."
                    : "Plan it first, or start work directly. Overdeck creates the workspace, and each agent's conversation appears here while it works."}
                </p>
              </>
            )}
            {issueId && <StartAgentCta issueId={issueId} density="console" />}
          </div>
        </div>
      );
    }
    return (
      <div
        data-testid={testId}
        className="rounded-[var(--radius)] border border-dashed border-border bg-card/60 p-[18px]"
      >
        {viewToggle && <div className="mb-[12px] flex items-center">{viewToggle}</div>}
        <div className="mb-[8px] text-[10px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
          {view === 'terminal' ? 'Terminal' : 'Conversation'}
        </div>
        {prNotice ? (
          <NoAgentPrNotice notice={prNotice} density="card" />
        ) : (
          <>
            <p className="text-[12px] font-medium text-foreground">
              Nothing here yet — no agent has started on this issue.
            </p>
            <p className="mt-[4px] text-[12px] leading-5 text-muted-foreground">
              Start work and the live {view === 'terminal' ? 'terminal' : 'conversation'} appears here. Everything else about the issue is one tab away (Overview).
            </p>
          </>
        )}
        {issueId && (
          <div className="mt-[12px]">
            <StartAgentCta issueId={issueId} density="console" />
          </div>
        )}
      </div>
    );
  }

  const showBranchChip = Boolean(gitInfo?.actualBranch || gitInfo?.workspaceMissing);
  const drifted = Boolean(gitInfo?.branchDrifted);
  const missing = Boolean(gitInfo?.workspaceMissing);

  const branchChip = showBranchChip ? (
    <span
      className={`${styles.terminalBranchBar} ${
        missing
          ? styles.terminalBranchBarMissing
          : drifted
            ? styles.terminalBranchBarDrift
            : ''
      }`}
      title={
        missing
          ? `Workspace missing on disk: ${gitInfo?.workspacePath ?? '(unknown path)'}`
          : drifted
            ? `Expected ${gitInfo?.expectedBranch ?? '(none)'}, on ${gitInfo?.actualBranch ?? '(none)'}`
            : `${gitInfo?.workspacePath ?? ''}`
      }
      data-testid="drawer-agent-branch-chip"
    >
      {missing ? (
        <>
          <AlertCircle size={12} />
          <span className={styles.terminalBranchBarMode}>Worktree missing</span>
        </>
      ) : (
        <>
          {drifted ? <TriangleAlert size={12} /> : <GitFork size={12} />}
          <span className={styles.terminalBranchBarMode}>
            {drifted ? 'Drifted' : 'Worktree'}
          </span>
          <span className={styles.terminalBranchBarText}>{gitInfo?.actualBranch}</span>
          {layout === 'conversation-header' && gitInfo?.actualBranch && !missing ? (
            <button
              type="button"
              data-testid="drawer-agent-branch-copy"
              aria-label="Copy branch name"
              title="Copy branch name"
              onClick={() => void navigator.clipboard?.writeText(gitInfo?.actualBranch ?? '')}
              className="grid h-[18px] w-[18px] place-items-center rounded-[var(--radius-sm)] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Copy aria-hidden className="h-[11px] w-[11px]" />
            </button>
          ) : null}
        </>
      )}
    </span>
  ) : null;
  const sessionBody = view === 'short' ? (
    <ShortView issueId={issueId} conversation={conversation} agentId={agent.id} />
  ) : view === 'conversation' ? (
    <ConversationPanel
      key={agent.id}
      conversation={conversation}
      viewMode="conversation"
      embedded
      agentId={agent.id}
      hideToolCalls={hideToolCalls}
      onToggleHideToolCalls={toggleHideToolCalls}
      hideComposer={hideComposer}
    />
  ) : !terminal ? (
    <div className={`flex h-full items-center justify-center p-[18px] text-[13px] ${outcome?.tone === 'attention' ? 'text-destructive' : 'text-muted-foreground'}`}>
      {(outcome ?? SESSION_ENDED_FALLBACK).label} — no live terminal to attach.
    </div>
  ) : (
    <XTerminal
      key={`${agent.id}:${terminal.run}`}
      sessionName={terminal.name}
      focusKey={agent.id}
      wayOut={onChangeView && <OpenConversationButton onClick={() => onChangeView('conversation')} />}
    />
  );

  if (layout === 'conversation-header') {
    const ended = isEndedAgent(agent);
    const paused = snapshot?.paused === true;
    const cost = snapshot?.costSoFar;
    const started = agent.startedAt ? new Date(agent.startedAt) : null;
    const startedValid = started !== null && !Number.isNaN(started.getTime());
    const harness = agent.harness ?? agent.runtime;
    const status = paused ? (
      <span data-testid="drawer-agent-status" className="text-warning-foreground">paused</span>
    ) : section ? (
      <SectionStatus section={section} issueId={issueId} />
    ) : !ended ? (
      <span data-testid="drawer-agent-status" className="text-info-foreground">active</span>
    ) : (
      <span data-testid="drawer-agent-status" className={outcome?.tone === 'attention' ? 'text-destructive' : 'text-body-foreground'}>
        {(outcome ?? SESSION_ENDED_FALLBACK).label}
      </span>
    );
    const metaItems: ReactNode[] = [
      ended || section?.presence === 'ended' ? status : <>{status}<LastActive agent={agent} /></>,
      branchChip,
      agent.model ? <span>{getFriendlyModelName(agent.model)}{harness ? ` · ${harness}` : ''}</span> : null,
      typeof cost === 'number' && cost > 0 ? (
        <span data-testid="drawer-agent-cost" className="font-mono-ui tabular-nums text-signal-cost-foreground"><Money usd={cost} /></span>
      ) : null,
      <span className="font-mono-ui">{agent.id}</span>,
      startedValid ? (
        <span data-testid="drawer-agent-started" title={agent.startedAt ?? undefined}>
          started {started.toLocaleString([], { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
        </span>
      ) : null,
    ].filter((item) => item !== null);
    const name = (
      <>
        {!ended && !section && <span aria-hidden className="h-2 w-2 animate-pulse rounded-full bg-info motion-reduce:animate-none" />}
        {section && !paused && <SectionDot section={section} issueId={issueId} />}
        {agentDisplayName(agent)}
      </>
    );
    return (
      <div data-testid={testId} className="flex min-h-0 flex-1 flex-col">
        <div data-section="AgentsLane" data-testid="drawer-agent-header" className="relative flex shrink-0 flex-wrap items-center gap-x-[8px] gap-y-[6px] px-[20px] pt-[9px]">
          <SessionPicker name={name} agents={orderedAgents} conversations={conversations} selectedId={agent.id} onSelect={onSelectAgent} />
          {viewToggle}
          <span className="flex-1" />
          {toolsButton('')}
        </div>
        <AgentMetaRow items={metaItems} />
        {ended && issueId ? (
          // D-13: the Conversation tab's resume path (Resume, Start with
          // overrides, or nothing, by StartAgentCta's own rules).
          <div data-testid="drawer-agent-restart-row" className="shrink-0 border-b border-border px-[20px] py-[8px] empty:hidden">
            <StartAgentCta issueId={issueId} density="console" />
          </div>
        ) : null}
        {belowHeader}
        <PendingAgentRequestCards owner={{ kind: 'agent', id: agent.id }} />
        <div data-section="SessionPanel" className="contents">
          <div className="min-h-0 flex-1 overflow-hidden">
            {sessionBody}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div data-testid={testId} className="flex min-h-0 flex-1 flex-col gap-[10px]">
      <div className="flex shrink-0 items-center gap-[8px]">
        {viewToggle}
        <SessionSelect agents={orderedAgents} conversations={conversations} selectedId={agent.id} onSelect={onSelectAgent} />
        {branchChip}
        {toolsButton('ml-auto ')}
      </div>
      <PendingAgentRequestCards owner={{ kind: 'agent', id: agent.id }} />
      <div className="min-h-0 flex-1 overflow-hidden rounded-[var(--radius)] border border-border">
        {sessionBody}
      </div>
    </div>
  );
}
