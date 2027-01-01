/**
 * PAN-2908 · C-DETAIL — the ONE issue-detail component.
 *
 * Proves the density contract: drawer density (PAN-5244) is the pipeline
 * strip + tab strip + a full-width tab body and switches tabs under host
 * control; page density (PAN-5246) is the same composition; rail density is the
 * compact anatomy (shell + active conversation + one action strip, no tab
 * strip). End-to-end strip conversation switching is covered through the
 * drawer in IssueDrawer.test.tsx.
 */
import { useState } from 'react';
import { act, cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConnectionState } from '../../lib/connectionState';
import { DialogProvider } from '../DialogProvider';
import type { SessionNode } from '@overdeck/contracts';
import type { Agent, DerivedIssueState } from '../../types';
import { IssueDetail } from './IssueDetail';

// Heavy children mocked: the transcript chain (xterm/ConversationPanel),
// the activity rail, and the action menu (store-coupled actions).
vi.mock('../drawer/DrawerAgentSession', () => ({
  DrawerAgentSession: (props: {
    agents: readonly { id: string; role?: string | null; status: string }[];
    agentId: string | null;
    view: 'conversation' | 'terminal';
    onSelectAgent: (agentId: string) => void;
    onChangeView?: (view: 'conversation' | 'terminal') => void;
    layout?: 'toolbar' | 'conversation-header';
    belowHeader?: React.ReactNode;
  }) => (
    <div data-testid={`mock-agent-session-${props.view}`} data-agent-id={props.agentId ?? ''} data-agents={props.agents.map((a) => `${a.id}:${a.role}:${a.status}`).join(' ')} data-layout={props.layout ?? 'toolbar'}>
      {props.belowHeader}
      <button type="button" onClick={() => props.onSelectAgent('agent-review-1')}>Select specialist</button>
      {props.onChangeView && (
        <>
          <button type="button" onClick={() => props.onChangeView?.('conversation')}>Conversation mode</button>
          <button type="button" onClick={() => props.onChangeView?.('terminal')}>Terminal mode</button>
        </>
      )}
    </div>
  ),
  pickDefaultSessionId: (agents: readonly Agent[], conversations: readonly { name: string }[]) =>
    (agents.find((a) => a.role === 'work' && a.status === 'running') ?? agents[0])?.id ?? conversations[0]?.name ?? null,
}));
vi.mock('../drawer/DrawerActivityRail', () => ({ default: () => <div data-testid="mock-activity-rail" /> }));
vi.mock('../IssueActionMenu', () => ({
  IssueActionMenu: () => <div data-testid="mock-action-menu" />,
}));
vi.mock('./IssueDetailShell', () => ({
  IssueDetailShell: (props: { onOpenAgentConversation: (agentId: string) => void }) => (
    <div data-testid="mock-detail-shell">
      <button data-testid="shell-open-review-conversation" onClick={() => props.onOpenAgentConversation('agent-review-1')} />
    </div>
  ),
}));
vi.mock('../issue-view/IssuePipelineStrip', () => ({
  IssuePipelineStrip: (props: { agents: readonly { id: string }[]; activeAgentId?: string | null; onOpenAgentConversation: (agentId: string) => void; children?: React.ReactNode }) => (
    <div data-testid="mock-pipeline-strip" data-agents={props.agents.map((a) => a.id).join(' ')} data-active-agent={props.activeAgentId ?? ''}>
      <button data-testid="open-review-conversation" onClick={() => props.onOpenAgentConversation('agent-review-1')} />
      {props.children}
    </div>
  ),
}));
vi.mock('../issue-view/IssueChecksChip', () => ({ IssueChecksChip: () => null }));
// The Overview's own reader of the repositories stays real: it mounts and unmounts with the tab (PAN-8029).
vi.mock('./IssueDrawerDetails', async () => {
  const { AddMemberRepository } = await import('./AddMemberRepository');
  return {
    IssueDrawerDetails: (props: { issueId: string; footer?: React.ReactNode }) => (
      <div data-testid="drawer-tab-panel-overview"><AddMemberRepository issueId={props.issueId} />{props.footer}</div>
    ),
  };
});
vi.mock('../skills/SkillOverridesSections', () => ({
  IssueSkillsSection: () => <div data-testid="mock-issue-skills-section" />,
  IssueSkillsTabPanel: (props: { onUnavailable: () => void }) => (
    <div data-testid="drawer-tab-panel-skills"><button onClick={props.onUnavailable}>report unavailable</button></div>
  ),
}));
vi.mock('../TasksPanel', () => ({ TasksPanel: () => <div data-testid="tasks-panel" /> }));
const useDeftIssueSummaryMock = vi.hoisted(() => vi.fn(() => ({ isDeft: false, summary: null, isLoading: false })));
// The current review run's sessions, as the server filters them (PAN-5939).
const useReviewSessionsMock = vi.hoisted(() => vi.fn((): SessionNode[] => []));
vi.mock('./useReviewSessions', () => ({
  useReviewSessions: (...args: unknown[]) => useReviewSessionsMock(...args),
}));
vi.mock('../deft/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../deft/queries')>()),
  useDeftIssueSummary: (...args: unknown[]) => useDeftIssueSummaryMock(...args),
}));
vi.mock('../deft/DeftDecisionsTab', () => ({ DeftDecisionsTab: () => <div data-testid="deft-decisions" /> }));
vi.mock('../issue-view/IssueTopBand', () => ({ IssueTopBand: () => <div data-testid="mock-top-band" /> }));
// PAN-8083: what it does is in showTabStart.test.ts; here, only who calls it.
const showTabStartMock = vi.hoisted(() => vi.fn());
vi.mock('./showTabStart', () => ({ showTabStart: showTabStartMock }));

beforeEach(() => {
  showTabStartMock.mockClear();
  useDeftIssueSummaryMock.mockReturnValue({ isDeft: false, summary: null, isLoading: false });
  useReviewSessionsMock.mockReturnValue([]);
  // Overview-tab panels query their domains; answer everything benignly.
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
});

function agent(overrides: Partial<Agent> & { id: string }): Agent {
  return {
    runtime: 'claude-code',
    model: 'claude-sonnet-4-6',
    status: 'running',
    startedAt: '2026-05-22T00:00:00.000Z',
    consecutiveFailures: 0,
    killCount: 0,
    ...overrides,
  };
}

const AGENTS: Agent[] = [
  agent({ id: 'agent-work-1', role: 'work', issueId: 'PAN-1' }),
  agent({ id: 'agent-review-1', role: 'review', issueId: 'PAN-1' }),
];
/** A convoy (full-mode) review run: the review parent plus one per-role lane. */
const CONVOY_AGENTS: Agent[] = [
  ...AGENTS,
  agent({ id: 'agent-pan-1-review-security', role: 'review', issueId: 'PAN-1', status: 'running' }),
];

/** What the server reports for that convoy run: the live review agent and its security lane. */
const CONVOY_SESSIONS = [
  { type: 'review', sessionId: 'agent-pan-1-review', model: 'sonnet', status: 'running', presence: 'active', startedAt: '2026-05-22T00:00:00.000Z' },
  { type: 'reviewer', role: 'security', sessionId: 'agent-pan-1-review-security', model: 'sonnet', status: 'running', presence: 'active', startedAt: '2026-05-22T00:00:00.000Z' },
] as SessionNode[];

function renderDetail(ui: React.ReactElement, qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return render(<QueryClientProvider client={qc}><DialogProvider>{ui}</DialogProvider></QueryClientProvider>);
}

function ControlledTabDetail({ initialTab, onTab, agents = AGENTS }: { initialTab: string; onTab?: (tab: string) => void; agents?: Agent[] }) {
  const [tab, setTab] = useState(initialTab);
  return (
    <IssueDetail
      issueId="PAN-1"
      density="drawer"
      agents={agents}
      tab={tab}
      onSelectTab={(next) => {
        setTab(next);
        onTab?.(next);
      }}
    />
  );
}

function ControlledSessionDetail() {
  const [tab, setTab] = useState<'conversation' | 'terminal'>('conversation');
  return (
    <IssueDetail
      issueId="PAN-1"
      density="drawer"
      agents={AGENTS}
      tab={tab}
      onSelectTab={(next) => {
        if (next === 'conversation' || next === 'terminal') setTab(next);
      }}
    />
  );
}

describe('IssueDetail (C-DETAIL one component)', () => {
  it('drawer density renders the pipeline strip, the tabs and a full-width conversation', () => {
    const { container } = renderDetail(
      <IssueDetail issueId="PAN-1" density="drawer" agents={AGENTS} tab="conversation" onSelectTab={() => {}} tasksBadge="3/13" />,
    );
    expect(screen.getByTestId('mock-pipeline-strip')).toBeInTheDocument();
    expect(screen.queryByTestId('mock-detail-shell')).not.toBeInTheDocument();
    expect(screen.queryByTestId('mock-activity-rail')).not.toBeInTheDocument();
    expect(screen.getByTestId('drawer-tabs')).toBeInTheDocument();
    expect(screen.getByTestId('drawer-tab-session')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('drawer-tab-conversation')).not.toBeInTheDocument();
    expect(screen.queryByTestId('drawer-tab-terminal')).not.toBeInTheDocument();
    expect(screen.getByTestId('drawer-tab-tasks-count')).toHaveTextContent('3/13');
    // The conversation pane shows the default (running work) agent.
    const session = screen.getByTestId('mock-agent-session-conversation');
    expect(session).toHaveAttribute('data-agent-id', 'agent-work-1');
    expect(session).toHaveAttribute('data-layout', 'conversation-header');
    expect(container.querySelector('.grid-cols-\\[minmax\\(0\\,1fr\\)_320px\\]')).toBeNull();
  });

  it('rail density renders no band (PAN-8026)', () => {
    renderDetail(<IssueDetail issueId="PAN-1" density="rail" agents={AGENTS} tab="conversation" onSelectTab={() => {}} />);
    expect(screen.queryByTestId('mock-top-band')).not.toBeInTheDocument();
  });

  it('the Session tab is host-controlled and preserves terminal mode', () => {
    const onSelectTab = vi.fn();
    const { rerender } = renderDetail(
      <IssueDetail issueId="PAN-1" density="drawer" agents={AGENTS} tab="overview" onSelectTab={onSelectTab} />,
    );
    fireEvent.click(screen.getByTestId('drawer-tab-session'));
    expect(onSelectTab).toHaveBeenCalledWith('conversation');

    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <DialogProvider>
          <IssueDetail issueId="PAN-1" density="drawer" agents={AGENTS} tab="terminal" onSelectTab={onSelectTab} />
        </DialogProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByTestId('drawer-tab-session'));
    expect(onSelectTab).toHaveBeenLastCalledWith('terminal');
  });

  it('the shell conversation switcher selects the agent and asks for the conversation tab', () => {
    const onSelectTab = vi.fn();
    renderDetail(
      <IssueDetail issueId="PAN-1" density="drawer" agents={AGENTS} tab="conversation" onSelectTab={onSelectTab} />,
    );
    fireEvent.click(screen.getByTestId('open-review-conversation'));
    expect(onSelectTab).toHaveBeenCalledWith('conversation');
    expect(screen.getByTestId('mock-agent-session-conversation')).toHaveAttribute('data-agent-id', 'agent-review-1');
  });

  it('legacy terminal and conversation tab values open the matching session mode', () => {
    const onSelectTab = vi.fn();
    const { rerender } = renderDetail(
      <IssueDetail issueId="PAN-1" density="drawer" agents={AGENTS} tab="terminal" onSelectTab={onSelectTab} />,
    );

    expect(screen.getByTestId('drawer-tab-session')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('mock-agent-session-terminal')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Conversation mode' }));
    expect(onSelectTab).toHaveBeenCalledWith('conversation');

    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <DialogProvider>
          <IssueDetail issueId="PAN-1" density="drawer" agents={AGENTS} tab="session" onSelectTab={onSelectTab} />
        </DialogProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId('mock-agent-session-conversation')).toBeInTheDocument();
  });

  it('focusAgentId opens the terminal of a non-default agent (blocked-agent deep link)', () => {
    renderDetail(
      <IssueDetail issueId="PAN-1" density="drawer" agents={AGENTS} tab="terminal" focusAgentId="agent-review-1" onSelectTab={vi.fn()} />,
    );
    expect(screen.getByTestId('mock-agent-session-terminal')).toHaveAttribute('data-agent-id', 'agent-review-1');
  });

  describe('focusAgentId of an agent that no list has (PAN-7871)', () => {
    beforeEach(() => {
      useConnectionState.setState({ liveSnapshot: true });
      vi.stubGlobal('fetch', vi.fn(async (url: string) =>
        Response.json(String(url).endsWith('/conversations') ? { conversations: [] } : {})));
    });
    afterEach(() => useConnectionState.setState({ liveSnapshot: false }));

    const openAt = (issueId: string, focusAgentId: string) => renderDetail(
      <IssueDetail issueId={issueId} density="drawer" agents={AGENTS} tab="conversation" focusAgentId={focusAgentId} onSelectTab={vi.fn()} />,
    );
    const session = () => screen.getByTestId('mock-agent-session-conversation');

    it('focusAgentId opens an ended planning agent that no list has', async () => {
      openAt('PAN-1', 'planning-pan-1');
      await waitFor(() => expect(session()).toHaveAttribute('data-agent-id', 'planning-pan-1'));
      expect(session()).toHaveAttribute('data-agents', 'agent-work-1:work:running agent-review-1:review:running planning-pan-1:plan:stopped');
      expect(screen.getByTestId('issue-session-planning-pan-1')).toHaveAttribute('aria-current', 'true');
      // The phase strip describes the issue's current agents.
      expect(screen.getByTestId('mock-pipeline-strip')).toHaveAttribute('data-agents', 'agent-work-1 agent-review-1');
    });

    it('focusAgentId of another issue falls back to the default session', async () => {
      const fetched = () => vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/conversations'));
      for (const [issueId, agentId] of [['PAN-1', 'planning-pan-2'], ['PAN-7', 'planning-pan-78'], ['PAN-7', 'agent-pan-78-review']] as const) {
        const { unmount } = openAt(issueId, agentId);
        await waitFor(() => expect(fetched()).toBe(true));
        await act(async () => { await Promise.resolve(); });
        expect(session(), agentId).toHaveAttribute('data-agent-id', 'agent-work-1');
        expect(screen.queryByTestId(`issue-session-${agentId}`)).not.toBeInTheDocument();
        unmount();
      }
    });
  });

  it('preserves a selected specialist across both selector switch directions', () => {
    renderDetail(<ControlledSessionDetail />);

    fireEvent.click(screen.getByRole('button', { name: 'Select specialist' }));
    expect(screen.getByTestId('mock-agent-session-conversation')).toHaveAttribute('data-agent-id', 'agent-review-1');

    fireEvent.click(screen.getByRole('button', { name: 'Terminal mode' }));
    expect(screen.getByTestId('mock-agent-session-terminal')).toHaveAttribute('data-agent-id', 'agent-review-1');

    fireEvent.click(screen.getByRole('button', { name: 'Conversation mode' }));
    expect(screen.getByTestId('mock-agent-session-conversation')).toHaveAttribute('data-agent-id', 'agent-review-1');
  });

  it('rail density is the compact anatomy: shell + conversation + action strip, no tab strip', () => {
    renderDetail(
      <IssueDetail issueId="PAN-1" density="rail" agents={AGENTS} tab="conversation" onSelectTab={() => {}} />,
    );
    expect(screen.queryByTestId('drawer-tabs')).not.toBeInTheDocument();
    expect(screen.getByTestId('mock-detail-shell')).toBeInTheDocument();
    expect(screen.getByTestId('mock-agent-session-conversation')).toHaveAttribute('data-agent-id', 'agent-work-1');
    expect(screen.getByTestId('mock-action-menu')).toBeInTheDocument();
    expect(screen.queryByTestId('mock-activity-rail')).not.toBeInTheDocument();
    expect(screen.queryByTestId('mock-pipeline-strip')).not.toBeInTheDocument();
    expect(screen.getByTestId('mock-agent-session-conversation')).toHaveAttribute('data-layout', 'toolbar');
  });

  it('page density renders the same composition as drawer density', () => {
    const { container } = renderDetail(
      <IssueDetail issueId="PAN-1" density="page" agents={AGENTS} tab="conversation" onSelectTab={() => {}} />,
    );
    expect(container.querySelector('[data-component="issue-detail"]')).toHaveAttribute('data-density', 'page');
    expect(screen.getByTestId('mock-pipeline-strip')).toBeInTheDocument();
    expect(screen.getByTestId('mock-top-band')).toBeInTheDocument();
    expect(screen.queryByTestId('mock-detail-shell')).not.toBeInTheDocument();
    expect(screen.queryByTestId('mock-activity-rail')).not.toBeInTheDocument();
    expect(screen.getByTestId('drawer-tabs')).toBeInTheDocument();
    expect(screen.getByTestId('drawer-tab-skills')).toBeInTheDocument();
    expect(screen.getByTestId('drawer-tab-discussion')).toBeInTheDocument();
    expect(screen.getByTestId('mock-agent-session-conversation')).toHaveAttribute('data-layout', 'conversation-header');
    expect(container.querySelector('.grid-cols-\\[minmax\\(0\\,1fr\\)_360px\\]')).toBeNull();
  });

  it('page density renders the Details body', () => {
    renderDetail(
      <IssueDetail issueId="PAN-1" density="page" agents={AGENTS} tab="overview" onSelectTab={() => {}} />,
    );
    expect(screen.getByTestId('drawer-tab-panel-overview')).toBeInTheDocument();
    expect(screen.queryByTestId('mock-issue-skills-section')).not.toBeInTheDocument();
  });

  it.each([
    ['conversation', 'Session tab'],
    ['tasks', 'TasksRail / TasksTab'],
    ['files', 'Changes tab'],
    ['plan', 'Plan / Activity / Discussion tabs'],
    ['activity', 'Plan / Activity / Discussion tabs'],
    ['discussion', 'Plan / Activity / Discussion tabs'],
  ])('carries the cockpit tab markers (tab=%s)', (tab, marker) => {
    renderDetail(
      <IssueDetail issueId="PAN-1" density="page" agents={AGENTS} tab={tab} onSelectTab={() => {}} />,
    );
    for (const name of ['Pipeline Band', 'Detail Tabs', marker]) {
      const el = document.querySelector(`[data-section="${name}"]`);
      expect(el, name).not.toBeNull();
      expect(el, name).toHaveClass('contents');
    }
  });

  it('passes detailsFooter to the Details body', () => {
    renderDetail(
      <IssueDetail issueId="PAN-1" density="page" agents={AGENTS} tab="overview" detailsFooter={<span data-testid="x-footer" />} onSelectTab={() => {}} />,
    );
    expect(screen.getByTestId('drawer-tab-panel-overview')).toContainElement(screen.getByTestId('x-footer'));
  });

  it.each(['page', 'drawer'] as const)('exposes the entry and view on the root (%s density)', (density) => {
    const { container } = renderDetail(
      <IssueDetail issueId="PAN-1" density={density} agents={AGENTS} tab="checks" onSelectTab={() => {}} />,
    );
    const root = container.querySelector('[data-component="issue-detail"]');
    expect(root).toHaveAttribute('data-tab', 'changes');
    expect(root).toHaveAttribute('data-view', 'checks');
  });

  it('the tabs wrap instead of scrolling (PAN-7060)', () => {
    renderDetail(
      <IssueDetail issueId="PAN-1" density="page" agents={AGENTS} tab="conversation" onSelectTab={() => {}} />,
    );
    expect(screen.getByTestId('drawer-tabs').firstElementChild).toHaveClass('flex-wrap');
    expect(screen.getByTestId('drawer-tabs').firstElementChild).not.toHaveClass('overflow-x-auto');
  });

  it('the Tasks chip reads the count itself when no tasksBadge is passed', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => (
      String(input).endsWith('/api/issues/PAN-1/tasks')
        ? Response.json({ tasks: [{ id: 't1', title: 'a', status: 'closed' }, { id: 't2', title: 'b', status: 'open' }] })
        : Response.json({})
    ));
    vi.stubGlobal('fetch', fetchMock);

    const own = renderDetail(
      <IssueDetail issueId="PAN-1" density="page" agents={AGENTS} tab="conversation" onSelectTab={() => {}} />,
    );
    expect(await screen.findByText('1/2')).toHaveAttribute('data-testid', 'drawer-tab-tasks-count');
    own.unmount();
    fetchMock.mockClear();

    renderDetail(
      <IssueDetail issueId="PAN-1" density="page" agents={AGENTS} tab="conversation" tasksBadge="3/13" onSelectTab={() => {}} />,
    );
    expect(screen.getByTestId('drawer-tab-tasks-count')).toHaveTextContent('3/13');
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith('/api/issues/PAN-1/tasks'))).toBe(false);
  });

  it('the strip marks the selected agent only on a session tab', () => {
    const { rerender } = renderDetail(
      <IssueDetail issueId="PAN-1" density="drawer" agents={AGENTS} tab="conversation" onSelectTab={() => {}} />,
    );
    expect(screen.getByTestId('mock-pipeline-strip')).toHaveAttribute('data-active-agent', 'agent-work-1');

    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <DialogProvider>
          <IssueDetail issueId="PAN-1" density="drawer" agents={AGENTS} tab="tasks" onSelectTab={() => {}} />
        </DialogProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId('mock-pipeline-strip')).toHaveAttribute('data-active-agent', '');
  });

  it('the Skills tab hides itself and falls back to Conversation when the panel reports the issue has no project', () => {
    const onTab = vi.fn();
    renderDetail(<ControlledTabDetail initialTab="conversation" onTab={onTab} />);
    fireEvent.click(screen.getByTestId('drawer-tab-skills'));
    expect(screen.getByTestId('drawer-tab-panel-skills')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'report unavailable' }));

    expect(onTab).toHaveBeenLastCalledWith('conversation');
    expect(screen.queryByTestId('drawer-tab-skills')).not.toBeInTheDocument();
    expect(screen.getByTestId('drawer-tab-session')).toHaveAttribute('aria-selected', 'true');
  });

  it('the Skills tab badge shows the cached count and issues no skills request', () => {
    const fetchMock = vi.fn(async () => Response.json({}));
    vi.stubGlobal('fetch', fetchMock);
    const seeded = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    seeded.setQueryData(['skill-overrides', 'issue', null, 'PAN-1'], {
      project: null,
      issue: 'PAN-1',
      skills: [{ core: false, issue: true }, { core: false, issue: null }],
    });
    const { unmount } = renderDetail(
      <IssueDetail issueId="PAN-1" density="drawer" agents={AGENTS} tab="conversation" onSelectTab={() => {}} />,
      seeded,
    );
    expect(screen.getByTestId('drawer-tab-skills-count')).toHaveTextContent('1');
    unmount();

    renderDetail(
      <IssueDetail issueId="PAN-1" density="drawer" agents={AGENTS} tab="conversation" onSelectTab={() => {}} />,
    );
    expect(screen.queryByTestId('drawer-tab-skills-count')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/api/skills/overrides'))).toBe(false);
  });

  it('the reviewers row renders only while a review agent is selected', () => {
    useReviewSessionsMock.mockReturnValue(CONVOY_SESSIONS);
    renderDetail(<ControlledTabDetail initialTab="conversation" agents={CONVOY_AGENTS} />);
    expect(document.querySelector('[data-section="SpecialistStrip"]')).toBeNull();

    fireEvent.click(screen.getByTestId('open-review-conversation'));

    expect(screen.getByTestId('mock-agent-session-conversation')).toHaveAttribute('data-agent-id', 'agent-review-1');
    expect(document.querySelectorAll('[data-section="SpecialistStrip"]')).toHaveLength(1);
  });

  it('a quick-mode review (no convoy lanes) shows no reviewers row, never four phantom queued cards', () => {
    renderDetail(<ControlledTabDetail initialTab="conversation" />);

    fireEvent.click(screen.getByTestId('open-review-conversation'));

    expect(screen.getByTestId('mock-agent-session-conversation')).toHaveAttribute('data-agent-id', 'agent-review-1');
    expect(document.querySelector('[data-section="SpecialistStrip"]')).toBeNull();
    expect(screen.queryByText('starts when the convoy slot frees')).toBeNull();
  });

  it('a reviewer agent left over from an earlier convoy run does not bring the reviewers row back', () => {
    // The agent list still holds `agent-pan-1-review-security` from an earlier
    // full run; the server reports no lanes for the current (quick) run.
    renderDetail(<ControlledTabDetail initialTab="conversation" agents={CONVOY_AGENTS} />);

    fireEvent.click(screen.getByTestId('open-review-conversation'));

    expect(screen.getByTestId('mock-agent-session-conversation')).toHaveAttribute('data-agent-id', 'agent-review-1');
    expect(document.querySelector('[data-section="SpecialistStrip"]')).toBeNull();
    expect(useReviewSessionsMock).toHaveBeenCalledWith('PAN-1');
  });

  it('page density shows the reviewers row while a review agent is selected, as the drawer does', () => {
    useReviewSessionsMock.mockReturnValue(CONVOY_SESSIONS);
    function PageDetail() {
      const [tab, setTab] = useState('conversation');
      return <IssueDetail issueId="PAN-1" density="page" agents={CONVOY_AGENTS} tab={tab} onSelectTab={setTab} />;
    }
    renderDetail(<PageDetail />);
    expect(document.querySelector('[data-section="SpecialistStrip"]')).toBeNull();

    fireEvent.click(screen.getByTestId('open-review-conversation'));

    expect(screen.getByTestId('mock-agent-session-conversation')).toHaveAttribute('data-agent-id', 'agent-review-1');
    expect(document.querySelectorAll('[data-section="SpecialistStrip"]')).toHaveLength(1);
  });

  it('adds a Decisions tab before Discussion for a Deft issue', () => {
    useDeftIssueSummaryMock.mockReturnValue({ isDeft: true, summary: null, isLoading: false });
    renderDetail(
      <IssueDetail issueId="PAN-1" density="drawer" agents={AGENTS} tab="conversation" onSelectTab={() => {}} />,
    );
    const ids = screen.getAllByRole('tab').map((button) => button.getAttribute('data-testid'));
    expect(ids.indexOf('drawer-tab-decisions')).toBe(ids.indexOf('drawer-tab-discussion') - 1);
  });

  it.each((['drawer', 'page'] as const).flatMap((density) => ['conversation', 'overview', 'plan', 'tasks'].map((tab) => [density, tab] as const)))('%s: shows the band between the pipeline strip and the tabs on the %s tab', (density, tab) => {
    renderDetail(
      <IssueDetail issueId="PAN-1" density={density} agents={AGENTS} tab={tab} onSelectTab={() => {}} />,
    );
    const band = screen.getByTestId('mock-top-band');
    expect(screen.getByTestId('mock-pipeline-strip').compareDocumentPosition(band) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(band.compareDocumentPosition(screen.getByTestId('drawer-tabs')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows the start of a tab after a press, in the next frame, with the body of the tab (PAN-8083)', async () => {
    renderDetail(<ControlledTabDetail initialTab="overview" />);
    fireEvent.click(screen.getByTestId('drawer-tab-tasks'));
    // A frame that an earlier test asked for can still arrive, so the call is found by its body.
    await waitFor(() => expect(showTabStartMock.mock.calls.some(([body]) => (body as HTMLElement | null)?.contains(screen.queryByTestId('tasks-panel')))).toBe(true));
    // A press at the top of the issue, which opens the Conversation tab.
    showTabStartMock.mockClear();
    fireEvent.click(screen.getByTestId('open-review-conversation'));
    await waitFor(() => expect(showTabStartMock).toHaveBeenCalled());
  });

  it('shows no start when the issue opens, or when an effect leaves a tab (PAN-8083)', async () => {
    const nextFrame = () => act(() => new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()); }));
    // A frame that an earlier test asked for.
    await nextFrame();
    showTabStartMock.mockClear();
    const onTab = vi.fn();
    renderDetail(<ControlledTabDetail initialTab="skills" onTab={onTab} />);
    fireEvent.click(screen.getByRole('button', { name: 'report unavailable' }));
    expect(onTab).toHaveBeenCalledWith('conversation');
    await nextFrame();
    expect(showTabStartMock).not.toHaveBeenCalled();
  });

  it('puts Overview first in the tab row', () => {
    useDeftIssueSummaryMock.mockReturnValue({ isDeft: false, summary: null, isLoading: false });
    renderDetail(
      <IssueDetail issueId="PAN-1" density="drawer" agents={AGENTS} tab="conversation" onSelectTab={() => {}} />,
    );
    const tabs = screen.getAllByRole('tab');
    expect(tabs[0]).toHaveAttribute('data-testid', 'drawer-tab-overview');
    expect(tabs[0]).toHaveTextContent('Overview');
    expect(tabs.map((button) => button.getAttribute('data-testid'))).toEqual([
      'drawer-tab-overview', 'drawer-tab-session', 'drawer-tab-tasks', 'drawer-tab-plan', 'drawer-tab-changes',
      'drawer-tab-activity', 'drawer-tab-discussion', 'drawer-tab-skills',
    ]);
  });

  it('hides the Decisions tab for a non-Deft issue', () => {
    useDeftIssueSummaryMock.mockReturnValue({ isDeft: false, summary: null, isLoading: false });
    renderDetail(
      <IssueDetail issueId="PAN-1" density="drawer" agents={AGENTS} tab="conversation" onSelectTab={() => {}} />,
    );
    expect(screen.queryByTestId('drawer-tab-decisions')).not.toBeInTheDocument();
  });

  it('opens Decisions from tab="decisions"', () => {
    useDeftIssueSummaryMock.mockReturnValue({ isDeft: true, summary: null, isLoading: false });
    renderDetail(
      <IssueDetail issueId="PAN-1" density="drawer" agents={AGENTS} tab="decisions" onSelectTab={() => {}} />,
    );
    expect(screen.getByTestId('deft-decisions')).toBeInTheDocument();
  });

  it('an unknown tab value renders the placeholder', () => {
    renderDetail(
      <IssueDetail issueId="PAN-1" density="drawer" agents={AGENTS} tab="no-such-tab" onSelectTab={() => {}} />,
    );
    expect(screen.getByTestId('drawer-tab-panel-no-such-tab')).toHaveTextContent('This drawer section will appear here as data streams in.');
    expect(screen.getAllByRole('tab').every((button) => button.getAttribute('aria-selected') === 'false')).toBe(true);
  });
});

describe('IssueDetail Team tab (PAN-6521)', () => {
  const NOTES_BODY = {
    projectKey: 'alpha',
    issueId: 'PAN-12',
    title: 'Migrate the schema',
    principal: { kind: 'operator', login: 'octo-host' },
    canPost: true,
    notes: [],
    subscription: { following: false, pinned: false, snoozedUntil: null },
    viewers: [],
    presenceOptIn: false,
  };

  function teamClient(shared: string[]) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['registered-projects'], [{ key: 'alpha', name: 'Alpha', linearTeam: 'PAN' }]);
    qc.setQueryData(['team-social', 'me'], shared);
    return qc;
  }

  function TeamDetail({ initialTab }: { initialTab: string }) {
    const [tab, setTab] = useState(initialTab);
    return <IssueDetail issueId="PAN-12" density="drawer" agents={[]} tab={tab} onSelectTab={setTab} />;
  }

  // AC drawer-team-tab.ac1
  it('shows a Team tab after Discussion for a shared project and renders the notes panel', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
      String(input) === '/api/team/projects/alpha/issues/PAN-12/notes' ? Response.json(NOTES_BODY) : Response.json({})
    )));
    renderDetail(<TeamDetail initialTab="overview" />, teamClient(['alpha']));
    const ids = screen.getAllByTestId(/^drawer-tab-[a-z]+$/).map((tab) => tab.getAttribute('data-testid'));
    expect(ids.indexOf('drawer-tab-team')).toBe(ids.indexOf('drawer-tab-discussion') + 1);
    expect(screen.getByTestId('drawer-tab-team')).toHaveTextContent('Team');
    fireEvent.click(screen.getByTestId('drawer-tab-team'));
    expect(await screen.findByText('No notes yet.')).toBeInTheDocument();
  });

  // AC drawer-team-tab.ac2
  it('renders no Team tab for a project that is not shared, leaving the tab list of main', () => {
    renderDetail(<TeamDetail initialTab="overview" />, teamClient([]));
    expect(screen.queryByTestId('drawer-tab-team')).not.toBeInTheDocument();
    // main's list, with Decisions hidden as on main for an issue that is not a Deft issue.
    expect(screen.getAllByTestId(/^drawer-tab-[a-z]+$/).map((tab) => tab.getAttribute('data-testid'))).toEqual(
      ['overview', 'session', 'tasks', 'plan', 'changes', 'activity', 'discussion', 'skills'].map((id) => `drawer-tab-${id}`),
    );
  });

  // AC drawer-team-tab.ac3
  it.each(['team', 'notes'])('a direct %s link on a project that is not shared shows the not-shared text', (value) => {
    renderDetail(<TeamDetail initialTab={value} />, teamClient([]));
    expect(screen.getByText('This project is not shared with a team.')).toBeInTheDocument();
  });

  it('a direct team link shows Loading notes… while the shared projects load, never the not-shared text', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['registered-projects'], [{ key: 'alpha', name: 'Alpha', linearTeam: 'PAN' }]);
    renderDetail(<TeamDetail initialTab="team" />, qc);
    expect(screen.getByText('Loading notes…')).toBeInTheDocument();
    expect(screen.queryByText('This project is not shared with a team.')).not.toBeInTheDocument();
  });
});

describe('linked conversations (PAN-6824)', () => {
  it('selects the conversation linked to an issue that has no agent', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    qc.setQueryData(['conversations'], [
      { name: '20261219-aaaa', issueId: 'PAN-99', createdAt: '2026-12-19T12:00:00.000Z', sessionAlive: true },
      { name: '20261219-6193', issueId: 'PAN-12', createdAt: '2026-12-19T10:00:00.000Z', sessionAlive: true },
    ]);
    renderDetail(<IssueDetail issueId="PAN-12" density="drawer" agents={[]} tab="conversation" onSelectTab={vi.fn()} />, qc);
    expect(screen.getByTestId('mock-agent-session-conversation')).toHaveAttribute('data-agent-id', '20261219-6193');
  });
});

describe('the tab Repositories (PAN-8029)', () => {
  const member = (key: string, isHome = false) => ({ key, isHome, branch: `feature/${key}`, defaultBranch: 'main', targetBranch: 'main', state: 'ready' });
  const ONE = [member('api', true)];
  const TWO = [member('api', true), member('web')];
  let members: () => Response;
  const answerMembers = (list: unknown[]) => () => Response.json({ issueId: 'PAN-1', home: 'api', members: list });

  beforeEach(() => {
    members = answerMembers(TWO);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/issues/PAN-1/members' && !init?.method) return members();
      if (url === '/api/issues/PAN-1/members') return Response.json({ error: 'web has uncommitted changes' }, { status: 409 });
      if (url === '/api/registered-projects') return Response.json([{ key: 'api', path: '/p/api', issuePrefixes: ['PAN'] }, { key: 'web', path: '/p/web' }]);
      if (url === '/api/tickets/PAN-1/work') {
        const pr = { number: 7, url: 'https://github.com/acme/web/pull/7', title: 'Pay', state: 'open', headRef: 'pan-1', baseRef: 'main', matchedBy: ['branch'] };
        return Response.json({ key: 'PAN-1', home: { projectKey: 'api' }, projects: [{ projectKey: 'web', repoKey: 'web', forge: 'github', repository: 'acme/web', prs: [pr], branchesWithoutPr: [], truncated: false }] });
      }
      return Response.json({});
    }));
  });

  const open = (tab: string, density: 'drawer' | 'page' = 'drawer') => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onSelectTab = vi.fn();
    renderDetail(<IssueDetail issueId="PAN-1" density={density} agents={AGENTS} tab={tab} onSelectTab={onSelectTab} />, client);
    return { client, onSelectTab };
  };
  const membersRead = (client: QueryClient) => waitFor(() => expect(client.getQueryState(['issue-members', 'PAN-1'])?.fetchStatus).toBe('idle'));

  it.each(['drawer', 'page'] as const)('stands after Changes, under the top band, for an issue in two repositories (%s)', async (density) => {
    const { onSelectTab } = open('overview', density);
    const tab = await screen.findByTestId('drawer-tab-repositories');
    expect(tab.previousElementSibling).toBe(screen.getByTestId('drawer-tab-changes'));
    expect(screen.getByTestId('mock-top-band').compareDocumentPosition(tab) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(tab);
    expect(onSelectTab).toHaveBeenCalledExactlyOnceWith('repositories');
  });

  it('shows the repositories under tab=repositories', async () => {
    open('repositories');
    expect(await screen.findByTestId('ticket-repo-row-web')).toBeInTheDocument();
    expect(screen.getByTestId('drawer-tab-repositories')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('gather-ticket-work')).not.toBeInTheDocument();
  });

  it.each([['no record', []], ['a gathered record', ONE]])('an issue in one repository (%s) has no such tab, and its address shows Overview', async (_name, list) => {
    members = answerMembers(list);
    open('repositories');
    expect(await screen.findByTestId('drawer-tab-panel-overview')).toBeInTheDocument();
    expect(screen.queryByTestId('drawer-tab-repositories')).not.toBeInTheDocument();
    expect(screen.getByTestId('drawer-tab-overview')).toHaveAttribute('aria-selected', 'true');
  });

  it('tab=gather with one repository opens the panel over Overview, and closing it writes tab=repositories', async () => {
    members = answerMembers(ONE);
    const { onSelectTab } = open('gather');
    const overview = await screen.findByTestId('drawer-tab-panel-overview');
    const panel = screen.getByTestId('gather-ticket-work');
    expect(panel.compareDocumentPosition(overview) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: 'Close' }));
    expect(onSelectTab).toHaveBeenCalledExactlyOnceWith('repositories');
  });

  it('keeps the open panel and its error when one repository becomes two', async () => {
    members = answerMembers(ONE);
    const { client } = open('gather');
    await screen.findByTestId('drawer-tab-panel-overview');
    fireEvent.click(await screen.findByTestId('gather-pick-web-7'));
    fireEvent.click(screen.getByTestId('gather-attach'));
    expect(await screen.findByTestId('gather-error')).toHaveTextContent('web has uncommitted changes');
    const panel = screen.getByTestId('gather-ticket-work');

    members = answerMembers(TWO);
    await act(() => client.invalidateQueries({ queryKey: ['issue-members', 'PAN-1'] }));

    expect(await screen.findByTestId('ticket-repo-row-web')).toBeInTheDocument();
    expect(screen.getByTestId('gather-ticket-work')).toBe(panel);
    expect(screen.getByTestId('gather-error')).toHaveTextContent('web has uncommitted changes');
  });

  it('a record that cannot be read (409) keeps the tab, which says so after one request', async () => {
    let reads = 0;
    members = () => { reads += 1; return Response.json({ error: 'corrupt' }, { status: 409 }); };
    open('repositories');
    expect(await screen.findByTestId('ticket-members-error')).toHaveTextContent("could not read PAN-1's repositories");
    expect(screen.queryByTestId('ticket-members-retry')).not.toBeInTheDocument();
    expect(reads).toBe(1);
    expect(screen.getByTestId('drawer-tab-repositories')).toHaveAttribute('aria-selected', 'true');
  });

  it('another failure after a good read keeps the repositories read before', async () => {
    const { client } = open('repositories');
    await screen.findByTestId('ticket-repo-row-web');
    members = () => Response.json({ error: 'restarting' }, { status: 500 });
    await act(() => client.invalidateQueries({ queryKey: ['issue-members', 'PAN-1'] }));
    await waitFor(() => expect(client.getQueryState(['issue-members', 'PAN-1'])?.status).toBe('error'));
    expect(screen.getByTestId('ticket-repo-row-web')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-members-error')).not.toBeInTheDocument();
  });

  it.each(['repositories', 'gather', 'overview'])('a first read that fails is asked once under tab=%s', async (tab) => {
    let reads = 0;
    // A page that asks without a pause never lets the test go on, so the server stops answering after 20 reads.
    members = () => { reads += 1; return reads > 20 ? new Promise<Response>(() => {}) as never : Response.json({}, { status: 500 }); };
    vi.useFakeTimers();
    try {
      open(tab);
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(reads).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['repositories', 'gather'])('says that the read failed, and asks again only after a pause or a press (tab=%s)', async (tab) => {
    let reads = 0;
    let answers = false;
    members = () => { reads += 1; return answers ? answerMembers(TWO)() : Response.json({}, { status: 502 }); };
    vi.useFakeTimers();
    try {
      open(tab);
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(screen.getByTestId('ticket-members-error')).toHaveTextContent("Overdeck could not read PAN-1's repositories, so its PRs and merge status are not shown.");
      expect(screen.getByTestId('drawer-tab-repositories')).toHaveAttribute('aria-selected', 'true');
      await act(() => vi.advanceTimersByTimeAsync(28_000));
      expect(reads).toBe(1);
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(reads).toBe(2);
      expect(screen.getByTestId('ticket-members-error')).toBeInTheDocument();
      answers = true;
      fireEvent.click(screen.getByTestId('ticket-members-retry'));
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(reads).toBe(3);
      expect(screen.getByTestId('ticket-repo-row-web')).toBeInTheDocument();
      expect(screen.queryByTestId('ticket-members-error')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a first read that fails does not show the tab on an ordinary issue', async () => {
    members = () => Response.json({}, { status: 500 });
    const { client } = open('overview');
    await membersRead(client);
    expect(screen.queryByTestId('drawer-tab-repositories')).not.toBeInTheDocument();
  });
});

describe('the tab Folder (PAN-8030)', () => {
  const ROW = { id: 'ws-1', projectId: 'api', kind: 'issue', origin: 'pipeline', name: 'feature-pan-1', issueId: 'PAN-1', isFavorite: false, isArchived: false, title: null, lastAccessedAt: 1 };
  let list: () => Response;
  let prefix: string;

  beforeEach(() => {
    prefix = 'PAN';
    list = () => Response.json({ workspaces: [ROW] });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/workspace-registry') return list();
      if (url === '/api/workspace-registry/ws-1') return Response.json({ ...ROW, path: '/w', layoutConfig: null });
      if (url === '/api/registered-projects') return Response.json([{ key: 'api', path: '/p/api', issuePrefixes: [prefix] }]);
      if (url.endsWith('/conversations')) return Response.json(url === '/api/conversations' ? [] : { conversations: [] });
      return Response.json({});
    }));
  });

  const open = (tab: string, density: 'drawer' | 'page', agents: Agent[] = AGENTS) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onSelectTab = vi.fn();
    const view = renderDetail(<IssueDetail issueId="PAN-1" density={density} agents={agents} tab={tab} onSelectTab={onSelectTab} />, client);
    return { client, onSelectTab, ...view };
  };
  const projectsRead = (client: QueryClient) => waitFor(() => {
    for (const key of ['registered-projects', 'workspace-registry']) expect(client.getQueryState([key])?.status).toBe('success');
  });

  it('stands last on the full page of an issue with a folder', async () => {
    const { onSelectTab } = open('overview', 'page');
    const tab = await screen.findByTestId('drawer-tab-folder');
    expect(tab).toHaveTextContent('Folder');
    expect(tab.nextElementSibling).toBeNull();
    fireEvent.click(tab);
    expect(onSelectTab).toHaveBeenCalledExactlyOnceWith('folder');
  });

  it('shows the folder with the terminal of the shown session', async () => {
    const { container } = open('folder', 'page');
    expect(await screen.findByTestId('folder-tab')).toBeInTheDocument();
    expect(screen.getByTestId('drawer-tab-folder')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('mock-agent-session-terminal')).toHaveAttribute('data-agent-id', 'agent-work-1');
    expect(container.querySelector('[data-section="Folder tab"]')).not.toBeNull();
    // The live terminal is the input of the session.
    expect(screen.queryByTestId('issue-message-dock')).not.toBeInTheDocument();
  });

  it('has a message box for the live session while the folder list failed, and none beside the terminal (PAN-8079)', async () => {
    let answer: () => Response | Promise<Response> = () => new Promise<Response>(() => {});
    list = () => answer() as Response;
    vi.useFakeTimers();
    try {
      open('folder', 'page');
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      // While the list loads there is no box: it would move the page.
      expect(screen.queryByTestId('issue-message-dock')).not.toBeInTheDocument();
      cleanup();

      answer = () => Response.json({}, { status: 500 });
      open('folder', 'page');
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(screen.getByTestId('folder-list-failed')).toBeInTheDocument();
      expect(screen.getByTestId('issue-message-dock')).toHaveTextContent(/^To /);

      answer = () => Response.json({ workspaces: [ROW] });
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      expect(screen.getByTestId('mock-agent-session-terminal')).toHaveAttribute('data-agent-id', 'agent-work-1');
      expect(screen.queryByTestId('issue-message-dock')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('without a session it says so, and a message starts a conversation', async () => {
    useConnectionState.setState({ liveSnapshot: true });
    try {
      open('folder', 'page', []);
      expect(await screen.findByTestId('folder-no-agent')).toBeInTheDocument();
      expect(await screen.findByTestId('issue-message-dock')).toBeInTheDocument();
    } finally {
      useConnectionState.setState({ liveSnapshot: false });
    }
  });

  it('is absent in the drawer of an issue with a project, where its value shows Overview', async () => {
    const { client } = open('folder', 'drawer');
    await projectsRead(client);
    expect(screen.getByTestId('drawer-tab-panel-overview')).toBeInTheDocument();
    expect(screen.queryByTestId('drawer-tab-folder')).not.toBeInTheDocument();
  });

  it('is in the drawer of an issue without a registered project, which has no full page', async () => {
    prefix = 'OTHER';
    open('folder', 'drawer');
    expect(await screen.findByTestId('folder-tab')).toBeInTheDocument();
    expect(screen.getByTestId('drawer-tab-folder')).toHaveAttribute('aria-selected', 'true');
  });

  it('is absent for an issue without a folder, where its value shows Overview', async () => {
    list = () => Response.json({ workspaces: [{ ...ROW, issueId: 'PAN-2' }] });
    open('folder', 'page');
    expect(await screen.findByTestId('drawer-tab-panel-overview')).toBeInTheDocument();
    expect(screen.queryByTestId('drawer-tab-folder')).not.toBeInTheDocument();
  });

  it.each([['folder', 1], ['overview', 0]])('a list that fails is asked once in each interval, and only tab=folder says so (%s)', async (tab, messages) => {
    let reads = 0;
    // A page that asks without a pause never lets the test go on, so the server stops answering after 20 reads.
    list = () => { reads += 1; return reads > 20 ? new Promise<Response>(() => {}) as never : Response.json({}, { status: 500 }); };
    vi.useFakeTimers();
    try {
      open(tab, 'page');
      await act(() => vi.advanceTimersByTimeAsync(9_000));
      expect(reads).toBe(1);
      expect(screen.queryAllByTestId('folder-list-failed')).toHaveLength(messages);
      expect(screen.queryAllByTestId('drawer-tab-folder')).toHaveLength(messages);
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(reads).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
