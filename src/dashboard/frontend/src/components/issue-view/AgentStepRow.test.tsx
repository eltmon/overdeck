import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { AgentRuntimeSnapshot, SessionNode as SessionNodeType } from '@overdeck/contracts';
import type { SessionOutcome } from '../../lib/sessionOutcome';
import { AgentStepRow } from './AgentStepRow';
import { publishUsageLimitHold } from '../../lib/useUsageLimitHoldEntry';
import { AGENT_ROW_SECTIONS } from './inventory';
import { useSkillsPanelStore } from '../skills/sessionSkills';

// PAN-4290: `../../lib/store` (below) is mocked to serve only agentRuntimeById,
// so a hook reading derivedIssueStateByIssueId through it would throw. Mock
// the outcome hook directly instead of widening the store mock.
let sessionOutcome: SessionOutcome | null = null;
vi.mock('../../lib/useSessionOutcome', () => ({
  useSessionNodeOutcome: () => sessionOutcome,
}));

vi.mock('lucide-react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('lucide-react')>();
  return {
    ...actual,
    ChevronRight: (props: Record<string, unknown>) => <svg data-testid="chevron-right" {...props} />,
    ChevronDown: (props: Record<string, unknown>) => <svg data-testid="chevron-down" {...props} />,
    CircleCheck: (props: Record<string, unknown>) => <svg data-testid="circle-check" {...props} />,
    CircleX: (props: Record<string, unknown>) => <svg data-testid="circle-x" {...props} />,
    ListChecks: (props: Record<string, unknown>) => <svg data-testid="list-checks" {...props} />,
  };
});

let runtimeById: Record<string, Partial<AgentRuntimeSnapshot>> = {};
/** PAN-7320: US dollars by `issueId/agentId`, as the by-issue answer has them. */
let agentCosts: Record<string, number> = {};

vi.mock('../../lib/store', () => ({
  useDashboardStore: (selector: (state: { agentRuntimeById: typeof runtimeById }) => unknown) => (
    selector({ agentRuntimeById: runtimeById })
  ),
  useDerivedIssueState: () => undefined,
}));

vi.mock('../../lib/useResolvedModels', () => ({
  useResolvedModels: () => ({
    work: 'claude-sonnet-4-6',
    planning: 'claude-haiku-4-5-20251001',
    review: 'claude-sonnet-4-6',
    reviewer: 'claude-opus-4-7',
    test: 'claude-sonnet-4-6',
    ship: 'claude-sonnet-4-6',
    merge: 'claude-sonnet-4-6',
    strike: 'claude-opus-4-8',
    legacy: null,
  }),
  resolveWorkTypeKey: (session: SessionNodeType) => session.type,
}));

vi.mock('../../lib/useLiveFlash', () => ({
  useLiveFlash: () => '',
}));

vi.mock('../../lib/useSharedTick', () => ({
  useSharedTick: () => new Date('2026-05-06T12:00:00.000Z'),
}));

vi.mock('../../lib/formatRelativeTime', () => ({
  formatRelativeTime: () => '5m ago',
}));

vi.mock('../shared/ModelPicker/ModelPicker', () => ({
  HARNESS_OPTIONS: [
    { id: 'claude-code', label: 'Claude Code', description: 'Default Claude Code CLI harness' },
    { id: 'ohmypi', label: 'oh-my-pi', description: 'Alternative harness for non-Anthropic models (omp binary)' },
  ],
  canUsePickerHarness: () => ({ allowed: true }),
  useAvailableModels: () => ({ groups: [] }),
}));

vi.mock('../CommandDeck/ZoneCOverviewTabs/queries', () => ({
  useWorkspaceQuery: () => ({ data: null }),
}));

vi.mock('../frame/deck/issueCostRows', () => ({
  useAgentCost: (issueId: string | undefined, agentId: string) => agentCosts[`${issueId}/${agentId}`],
}));

vi.mock('../shared/ContextMenu', () => ({
  ContextMenuRoot: ({ children }: { children: ReactNode }) => <>{children}</>,
  ContextMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  ContextMenuContent: ({ children, ...props }: { children: ReactNode; 'data-section'?: string }) => <div data-testid="context-menu" {...props}>{children}</div>,
  ContextMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => (
    <button type="button" onClick={onSelect}>{children}</button>
  ),
  ContextMenuDestructiveItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => (
    <button type="button" onClick={onSelect}>{children}</button>
  ),
  ContextMenuSeparator: () => <hr />,
  ContextMenuLabel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ContextMenuSub: ({ children }: { children: ReactNode }) => <>{children}</>,
  ContextMenuSubTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ContextMenuSubContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock('../CommandDeck/StatusDot', () => ({
  StatusDot: ({ status, title }: { status: string; title?: string }) => (
    <span data-testid="status-dot" data-status={status} title={title} />
  ),
}));

vi.mock('../CommandDeck/styles/command-deck.module.css', () => ({
  default: {
    sessionNode: 'sessionNode',
    sessionNodeSelected: 'sessionNodeSelected',
    sessionToggleSlot: 'sessionToggleSlot',
    sessionToggleButton: 'sessionToggleButton',
    sessionDotSlot: 'sessionDotSlot',
    sessionIconSlot: 'sessionIconSlot',
    sessionTypeIcon: 'sessionTypeIcon',
    sessionLabel: 'sessionLabel',
    sessionNodeTwoLine: 'sessionNodeTwoLine',
    sessionTrailing: 'sessionTrailing',
    sessionSecondLine: 'sessionSecondLine',
    sessionWords: 'sessionWords',
    sessionWordsLive: 'sessionWordsLive',
    sessionWordsWaiting: 'sessionWordsWaiting',
    sessionWordsAttention: 'sessionWordsAttention',
    sessionStatus: 'sessionStatus',
    sessionStatus_running: 'sessionStatus_running',
    sessionStatus_error: 'sessionStatus_error',
    sessionStatus_starting: 'sessionStatus_starting',
    sessionStatus_stopped: 'sessionStatus_stopped',
    sessionStatus_idle: 'sessionStatus_idle',
    sessionStatus_working: 'sessionStatus_working',
    sessionStatus_thinking: 'sessionStatus_thinking',
    sessionStatus_waiting: 'sessionStatus_waiting',
    sessionStatus_stopping: 'sessionStatus_stopping',
    sessionStatus_paused: 'sessionStatus_paused',
    sessionIconRunning: 'sessionIconRunning',
    sessionIconReview: 'sessionIconReview',
    sessionIconPaused: 'sessionIconPaused',
    sessionIconError: 'sessionIconError',
    sessionModel: 'sessionModel',
    sessionPausedReason: 'sessionPausedReason',
    unpauseBtn: 'unpauseBtn',
    sessionDuration: 'sessionDuration',
    sessionSubtitle: 'sessionSubtitle',
  },
}));

vi.mock('../Stage/cockpit/agentsLane.module.css', () => ({
  default: {
    row: 'row',
    sel: 'sel',
    caret: 'caret',
    caretBtn: 'caretBtn',
    dotSlot: 'dotSlot',
    rowWrap: 'rowWrap',
    tile: 'tile',
    work: 'work',
    review: 'review',
    ver: 'ver',
    ok: 'ok',
    bad: 'bad',
    body: 'body',
    l1: 'l1',
    name: 'name',
    verdict: 'verdict',
    cost: 'cost',
    status: 'status',
    info: 'info',
    muted: 'muted',
    model: 'model',
    sub: 'sub',
    pausedReason: 'pausedReason',
    spin: 'spin',
  },
}));

function makeSession(overrides?: Partial<SessionNodeType>): SessionNodeType {
  return {
    type: 'work',
    sessionId: 'agent-pan-821',
    model: 'claude-sonnet-4-6',
    startedAt: '2026-05-06T11:00:00.000Z',
    duration: 120,
    status: 'running',
    presence: 'active',
    ...overrides,
  };
}

describe('AgentStepRow', () => {
  beforeEach(() => {
    runtimeById = {};
    agentCosts = {};
    sessionOutcome = null;
  });

  it('renders a cockpit row with label, model, and duration', () => {
    render(
      <AgentStepRow
        session={makeSession()}
        issueId="PAN-821"
        density="cockpit"
        onAction={() => {}}
      />,
    );

    expect(screen.getByText('Work')).toBeInTheDocument();
    expect(screen.getByText('sonnet-4-6')).toBeInTheDocument();
    expect(screen.getByText('2m')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Work/ })).toHaveAttribute('title', 'Work — working');
  });

  it('renders a rail row with slot label for swarm slots', () => {
    render(
      <AgentStepRow
        session={makeSession({ sessionId: 'agent-pan-1-slot-2', tmuxSession: 'agent-pan-1-slot-2' })}
        issueId="PAN-1"
        density="rail"
        onAction={() => {}}
      />,
    );

    expect(screen.getByText('Slot 2')).toBeInTheDocument();
  });

  it('renders a lint rail row with its label, icon, and verification purpose', () => {
    render(
      <AgentStepRow
        session={makeSession({ type: 'lint', sessionId: 'lint-pan-2665' })}
        issueId="PAN-2665"
        density="rail"
        onAction={() => {}}
      />,
    );

    expect(screen.getByText('Lint')).toBeInTheDocument();
    expect(screen.getByTestId('list-checks')).toBeInTheDocument();
    expect(screen.getByTestId('list-checks').parentElement).toHaveAttribute(
      'title',
      expect.stringContaining('Quality-gate run (install/typecheck/lint/test) that gates review dispatch.'),
    );
  });

  it('shows a blue active dot for live work in cockpit', () => {
    render(
      <AgentStepRow
        session={makeSession({ presence: 'active', status: 'working' })}
        issueId="PAN-821"
        density="cockpit"
        onAction={() => {}}
      />,
    );

    expect(screen.getByTestId('status-dot')).toHaveAttribute('data-status', 'active');
  });

  it('shows an emerald done dot for ended sessions in cockpit', () => {
    render(
      <AgentStepRow
        session={makeSession({ presence: 'ended', status: 'stopped' })}
        issueId="PAN-821"
        density="cockpit"
        onAction={() => {}}
      />,
    );

    expect(screen.getByTestId('status-dot')).toHaveAttribute('data-status', 'done');
  });

  it('shows a purple specialist dot for a live reviewer', () => {
    render(
      <AgentStepRow
        session={makeSession({ type: 'reviewer', role: 'security', presence: 'active', status: 'working' })}
        issueId="PAN-821"
        density="cockpit"
        onAction={() => {}}
      />,
    );

    expect(screen.getByTestId('status-dot')).toHaveAttribute('data-status', 'reviewing');
  });

  it('preserves all ten agent-row sections in the cockpit row surface', () => {
    agentCosts = { 'PAN-821/agent-pan-821': 1.25 };
    const { container } = render(
      <AgentStepRow
        session={makeSession({
          type: 'reviewer',
          role: 'correctness',
          presence: 'suspended',
          status: 'stopped',
          roundMetadata: { latestReviewResult: 'APPROVED' },
        })}
        issueId="PAN-821"
        density="cockpit"
        onAction={() => {}}
      />,
    );

    for (const section of AGENT_ROW_SECTIONS) {
      expect(container.querySelector(`[data-section="${section}"]`), section).toBeInTheDocument();
    }
    expect(screen.getByText('$1.25')).toHaveClass('cost');
  });

  it('renders an approved verdict tick', () => {
    render(
      <AgentStepRow
        session={makeSession({
          type: 'reviewer',
          role: 'correctness',
          roundMetadata: { latestReviewResult: 'APPROVED' },
        })}
        issueId="PAN-821"
        density="cockpit"
        onAction={() => {}}
      />,
    );

    expect(screen.getByTestId('circle-check')).toBeInTheDocument();
  });

  it('renders a changes-requested verdict cross', () => {
    render(
      <AgentStepRow
        session={makeSession({
          type: 'reviewer',
          role: 'security',
          roundMetadata: { latestReviewResult: 'CHANGES_REQUESTED' },
        })}
        issueId="PAN-821"
        density="cockpit"
        onAction={() => {}}
      />,
    );

    expect(screen.getByTestId('circle-x')).toBeInTheDocument();
  });

  it('renders lifecycle context-menu actions for an active rail session', () => {
    render(
      <AgentStepRow
        session={makeSession({ presence: 'active', status: 'running', hasJsonl: true })}
        issueId="PAN-821"
        density="rail"
        onAction={() => {}}
      />,
    );

    expect(screen.getByText('Pause')).toBeInTheDocument();
    expect(screen.getByText('Stop')).toBeInTheDocument();
    expect(screen.getByText('Restart')).toBeInTheDocument();
    expect(screen.getByText('Deep Wipe')).toBeInTheDocument();
    expect(screen.getByText('Open State Dir')).toBeInTheDocument();
    expect(screen.getByText('View JSONL')).toBeInTheDocument();
    expect(screen.getByText('View Terminal')).toBeInTheDocument();
  });

  it('calls onAction with the correct kind when a menu item is selected', () => {
    const onAction = vi.fn();
    render(
      <AgentStepRow
        session={makeSession({ presence: 'active', status: 'running', hasJsonl: true })}
        issueId="PAN-821"
        density="rail"
        onAction={onAction}
      />,
    );

    screen.getByText('Stop').click();
    expect(onAction).toHaveBeenCalledWith('stop');

    screen.getByText('View Terminal').click();
    expect(onAction).toHaveBeenLastCalledWith('view-terminal');
  });

  // PAN-6239: the row menu opens the Skills panel; the row itself never fetches skills (NFR-4).
  it('opens the Skills panel for the agent from its menu, without fetching skills', () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    vi.stubGlobal('fetch', fetchSpy);
    try {
      render(
        <AgentStepRow
          session={makeSession({ presence: 'active', status: 'running', hasJsonl: true })}
          issueId="PAN-821"
          density="rail"
          onAction={() => {}}
        />,
      );
      expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('/skills'))).toBe(false);
      screen.getByText('Skills…').click();
      const target = useSkillsPanelStore.getState().target;
      expect(target).toMatchObject({ kind: 'agent', id: makeSession({}).sessionId });
    } finally {
      useSkillsPanelStore.getState().close();
      vi.unstubAllGlobals();
    }
  });

  it('offers no Skills… for a lint session, which has no agent state', () => {
    render(
      <AgentStepRow
        session={makeSession({ type: 'lint', presence: 'active', status: 'running' })}
        issueId="PAN-821"
        density="rail"
        onAction={() => {}}
      />,
    );
    expect(screen.queryByText('Skills…')).toBeNull();
  });

  it('hides the context menu when showMenu is false', () => {
    render(
      <AgentStepRow
        session={makeSession({ presence: 'active', status: 'running', hasJsonl: true })}
        issueId="PAN-821"
        density="cockpit"
        showMenu={false}
        onAction={() => {}}
      />,
    );

    expect(screen.queryByTestId('context-menu')).toBeNull();
  });

  // PAN-4290 — ended-session outcome labels (WI-4).
  it('shows Merged with the muted class for an ended work row whose PR merged', () => {
    sessionOutcome = { kind: 'merged', label: 'Merged', detail: "The work agent's PR merged.", tone: 'quiet' };
    render(
      <AgentStepRow
        session={makeSession({ presence: 'ended', status: 'stopped' })}
        issueId="PAN-821"
        density="cockpit"
        onAction={() => {}}
      />,
    );

    const status = screen.getByText('ended · merged');
    expect(status).toHaveClass('muted');
    expect(status).not.toHaveClass('bad');
  });

  it('shows Changes requested for an ended review row without the bad class', () => {
    sessionOutcome = { kind: 'changes-requested', label: 'Changes requested', detail: 'The reviewer exited after requesting changes.', tone: 'quiet' };
    render(
      <AgentStepRow
        session={makeSession({ type: 'review', presence: 'ended', status: 'error' })}
        issueId="PAN-821"
        density="cockpit"
        onAction={() => {}}
      />,
    );

    const status = screen.getByText('ended · changes requested');
    expect(status).toHaveClass('muted');
    expect(status).not.toHaveClass('bad');
    expect(screen.getByTestId('status-dot')).toHaveAttribute('data-status', 'done');
  });

  it('shows Ended unexpectedly with the bad class for an ended work row that errored', () => {
    sessionOutcome = { kind: 'ended-unexpectedly', label: 'Ended unexpectedly', detail: 'The session recorded an error before it ended.', tone: 'attention' };
    render(
      <AgentStepRow
        session={makeSession({ presence: 'ended', status: 'error' })}
        issueId="PAN-821"
        density="cockpit"
        onAction={() => {}}
      />,
    );

    const status = screen.getByText('ended unexpectedly');
    expect(status).toHaveClass('bad');
    expect(screen.getByTestId('status-dot')).toHaveAttribute('data-status', 'error');
  });

  it('shows the outcome text in a rail row for an ended session', () => {
    sessionOutcome = { kind: 'stopped-by-close-out', label: 'Stopped by close-out', detail: 'Close-out stopped this session after the issue closed.', tone: 'quiet' };
    render(
      <AgentStepRow
        session={makeSession({ presence: 'ended', status: 'stopped' })}
        issueId="PAN-821"
        density="rail"
        onAction={() => {}}
      />,
    );

    expect(screen.getByText('ended · stopped by close-out')).toBeInTheDocument();
  });

  it('the status tooltip no longer contains "Session ended cleanly"', () => {
    sessionOutcome = { kind: 'stopped-by-close-out', label: 'Stopped by close-out', detail: 'Close-out stopped this session after the issue closed.', tone: 'quiet' };
    render(
      <AgentStepRow
        session={makeSession({ presence: 'ended', status: 'stopped' })}
        issueId="PAN-821"
        density="cockpit"
        onAction={() => {}}
      />,
    );

    expect(screen.getByTestId('status-dot')).not.toHaveAttribute('title', expect.stringContaining('Session ended cleanly'));
    expect(screen.getByTestId('status-dot')).toHaveAttribute('title', expect.stringContaining('Stopped by close-out: Close-out stopped this session after the issue closed.'));
  });
});

// PAN-6057 limited-marks.ac3
describe('AgentStepRow controls (PAN-8429)', () => {
  beforeEach(() => {
    runtimeById = {};
    agentCosts = {};
    sessionOutcome = null;
  });

  function renderControls(density: 'rail' | 'cockpit', over: Partial<SessionNodeType> = {}) {
    const onClick = vi.fn();
    const onToggleExpand = vi.fn();
    const { container } = render(
      <AgentStepRow session={makeSession(over)} issueId="PAN-821" density={density} expandable onClick={onClick} onToggleExpand={onToggleExpand} onAction={() => {}} />,
    );
    return { container, onClick, onToggleExpand };
  }

  it.each(['rail', 'cockpit'] as const)('%s: a row that unfolds and waits for an answer holds no button in a button', (density) => {
    const { container } = renderControls(density, { awaitingInput: true, pendingInputKinds: ['askUserQuestion'] });
    expect(container.querySelectorAll('button button, button [role="button"], [role="button"] button, [role="button"] [role="button"]')).toHaveLength(0);
  });

  it.each(['rail', 'cockpit'] as const)('%s: the caret is a button that unfolds and does not open', (density) => {
    const { onClick, onToggleExpand } = renderControls(density);
    const caret = screen.getByRole('button', { name: 'Details of Work' });
    expect(caret).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(caret);
    expect(onToggleExpand).toHaveBeenCalledTimes(1);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('a press on the label, which the second line describes, or on a free part of the row opens once', () => {
    const { container, onClick } = renderControls('rail');
    const label = screen.getByRole('button', { name: 'Work' });
    expect(label.getAttribute('aria-describedby')).toBe(container.querySelector('.sessionSecondLine')!.id);
    fireEvent.click(label);
    expect(onClick).toHaveBeenCalledTimes(1);
    fireEvent.click(container.querySelector('.sessionNode')!);
    expect(onClick).toHaveBeenCalledTimes(2);
  });
});

describe('AgentStepRow usage-limit mark', () => {
  it('marks a held agent in its rail row and leaves an unheld one alone', () => {
    publishUsageLimitHold({
      entries: [{
        id: 'agent-pan-821', kind: 'agent', session: 'agent-pan-821', label: 'PAN-821 work', issueId: 'PAN-821', role: 'work',
        resumeMode: 'auto', window: 'weekly', headline: 'Codex usage limit reached', resetsAt: null, resetsAtText: null,
        resetSource: null, since: '2026-12-05T11:00:00.000Z', state: 'blocked', detection: 'transcript',
      }],
      run: null,
      autoResumeEnabled: true,
    });
    try {
      const { unmount } = render(<AgentStepRow session={makeSession()} issueId="PAN-821" density="rail" onAction={() => {}} />);
      expect(screen.getByTestId('usage-limit-mark')).toHaveAttribute('title', 'Usage limit reached · reset time unknown');
      unmount();
      render(<AgentStepRow session={makeSession({ sessionId: 'agent-pan-822' })} issueId="PAN-822" density="rail" onAction={() => {}} />);
      expect(screen.queryByTestId('usage-limit-mark')).toBeNull();
    } finally {
      publishUsageLimitHold({ entries: [], run: null, autoResumeEnabled: true });
    }
  });
});

describe('AgentStepRow agent cost (PAN-7320)', () => {
  beforeEach(() => {
    runtimeById = {};
    agentCosts = {};
    sessionOutcome = null;
  });

  const renderRail = (overrides?: Partial<SessionNodeType>) =>
    render(<AgentStepRow session={makeSession(overrides)} issueId="PAN-821" density="rail" />);

  it('shows the cost of a live agent in place of its running time, with the time in the tooltip', () => {
    agentCosts = { 'PAN-821/agent-pan-821': 1.25 };
    const { container } = renderRail();

    expect(screen.getByText('$1.25')).toHaveAttribute('title', 'Cost of this agent so far. Running for 2m.');
    expect(container.querySelector('[data-section="agent-row-duration"]')).toBeNull();
  });

  it('says only whose cost it is for an ended session', () => {
    agentCosts = { 'PAN-821/agent-pan-821': 1.25 };
    renderRail({ presence: 'ended', status: 'stopped' });

    expect(screen.getByText('$1.25')).toHaveAttribute('title', 'Cost of this agent.');
  });

  it('shows the running time while the agent has no cost', () => {
    const { container } = renderRail();

    expect(container.querySelector('[data-section="agent-row-duration"]')).toHaveTextContent('2m');
    expect(container.querySelector('[data-section="agent-row-cost"]')).toBeNull();
  });
});

describe('AgentStepRow words (PAN-7454)', () => {
  beforeEach(() => {
    runtimeById = {};
    agentCosts = {};
    sessionOutcome = null;
  });

  const row = (overrides?: Partial<SessionNodeType>) => {
    const { container } = render(<AgentStepRow session={makeSession(overrides)} issueId="PAN-821" density="rail" onAction={() => {}} />);
    return container.querySelector<HTMLElement>('.sessionNode')!;
  };

  it('puts the name and the cost on the first line, the words, the time and the model on the second', () => {
    agentCosts = { 'PAN-821/agent-pan-821': 1.25 };
    runtimeById = { 'agent-pan-821': { activity: 'working', lastActivity: '2026-05-06T11:55:00.000Z' } as AgentRuntimeSnapshot };
    const node = row();
    expect(node).toHaveClass('sessionNodeTwoLine');
    const second = node.querySelector<HTMLElement>('.sessionSecondLine')!;
    expect([...second.children].map((child) => child.textContent)).toEqual(['working', '5m ago', 'sonnet-4-6']);
    expect(second).not.toHaveTextContent('$1.25');
    expect(node.querySelector('.sessionLabel')).toHaveTextContent('Work');
    expect(node.querySelector('.sessionTrailing')).toHaveTextContent('$1.25');
  });

  it('says that an idle Review with a running command waits for its tests, as live work', () => {
    const node = row({ type: 'review', presence: 'idle', runningBackgroundTaskCount: 1 });
    expect(screen.getByText('waiting for its tests')).toHaveClass('sessionWordsLive');
    expect(node.querySelector('.sessionIconReview')).toBeTruthy();
  });

  it('colours an unexpected end, and never the age of an ended session', () => {
    sessionOutcome = { kind: 'ended-unexpectedly', label: 'Ended unexpectedly', detail: '', tone: 'attention' };
    runtimeById = { 'agent-pan-821': { lastActivity: '2026-05-06T10:00:00.000Z' } as AgentRuntimeSnapshot };
    row({ presence: 'ended', status: 'stopped' });
    expect(screen.getByText('ended unexpectedly')).toHaveClass('sessionWordsAttention');
    expect(screen.getByTitle('Last heard: 5m ago').style.color).toBe('var(--muted-foreground)');
  });
});
