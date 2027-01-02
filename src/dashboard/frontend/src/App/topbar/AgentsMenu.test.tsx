import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { Profiler } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../lib/store';
import type { AgentsWorking, WorkingRow } from '../../lib/selectors/agentsWorking';
import type { Agent, Issue } from '../../types';
import type { TokenRateSnapshot } from '@overdeck/contracts';

const mocks = vi.hoisted(() => ({
  working: { count: 0, byRole: {}, rows: [] } as unknown as AgentsWorking,
  triggerEmergencyStop: vi.fn(),
  subscribe: vi.fn(() => () => undefined),
}));

vi.mock('../../lib/selectors/agentsWorking', () => ({
  CONVERSATIONS_SHARED_STALE_MS: 10_000,
  useAgentsWorking: () => mocks.working,
}));

vi.mock('../../components/EmergencyStopOverlay', () => ({
  triggerEmergencyStop: mocks.triggerEmergencyStop,
}));

vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wsTransport')>()),
  getTransport: () => ({ subscribe: mocks.subscribe }),
}));

import { isRunningAgentStatus } from '../../components/AgentPillPopoverRow';
import { useShownConnection } from '../../components/ConnectionStatus';
import { useTokenRateStore } from '../../lib/tokenRate';
import { AgentsMenu } from './AgentsMenu';

const CONVERSATIONS = [
  { name: 'fort-fixes', title: 'Fort 3D pop-in fixes', model: 'claude-fable-5-2', createdAt: '2026-07-18T11:00:00.000Z', lastActivityAt: '2026-07-18T11:54:00.000Z' },
];
const PROJECTS = [{ key: 'od-registry', name: 'overdeck', path: '/p/overdeck' }];

function agent(overrides: Partial<Agent>): Agent {
  return {
    id: 'agent-pan-1',
    issueId: 'PAN-1',
    role: 'work',
    runtime: 'claude-code',
    model: 'claude-opus-5-5',
    status: 'running',
    startedAt: '2026-07-18T11:00:00.000Z',
    lastActivity: '2026-07-18T11:48:00.000Z',
    consecutiveFailures: 0,
    killCount: 0,
    ...overrides,
  };
}

function issue(identifier: string, title: string): Issue {
  return {
    id: identifier,
    identifier,
    title,
    status: 'In Progress',
    priority: 2,
    labels: [],
    url: `https://github.com/eltmon/overdeck/issues/${identifier}`,
    createdAt: '2026-07-18T10:00:00.000Z',
    updatedAt: '2026-07-18T11:00:00.000Z',
  };
}

function agentRow(id: string, issueId: string): WorkingRow {
  return { key: `agent:${id}`, kind: 'agent', id, label: issueId, role: 'building', projectKey: 'od-registry', issueId };
}

const CONVERSATION_ROW: WorkingRow = {
  key: 'conversation:fort-fixes',
  kind: 'conversation',
  id: 'fort-fixes',
  label: 'Fort 3D pop-in fixes',
  role: 'conversation',
};

function setWorking(rows: WorkingRow[]) {
  mocks.working = { count: rows.length, byRole: {} as AgentsWorking['byRole'], rows };
}

/** What the stream sends; call it after rendering, as a snapshot from before it opened counts as old. */
function setTokenRate(output: number, extra: Partial<TokenRateSnapshot> = {}) {
  useTokenRateStore.setState({
    stale: false,
    snapshot: {
      lastMinute: '2026-07-18T11:59:00.000Z',
      outputByMinute: Array.from({ length: 30 }, () => output),
      average: { output, input: 0, cacheWrite: 0, cacheRead: 0, requests: 1 },
      sessions: [],
      providers: [],
      costUsdLastHour: 0,
      ...extra,
    },
  });
}

function renderMenu() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  queryClient.setQueryData(['conversations'], CONVERSATIONS);
  queryClient.setQueryData(['registered-projects'], PROJECTS);
  return render(
    <QueryClientProvider client={queryClient}>
      <AgentsMenu />
    </QueryClientProvider>,
  );
}

describe('AgentsMenu', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-18T12:00:00.000Z'));
    window.history.replaceState(null, '', '/');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.includes('/api/conversations') ? CONVERSATIONS : url.includes('/api/registered-projects') ? PROJECTS : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-1': agent({ id: 'agent-pan-1', issueId: 'PAN-1' }),
        'agent-pan-2': agent({ id: 'agent-pan-2', issueId: 'PAN-2', model: 'gpt-6.1', lastActivity: '2026-07-18T11:19:00.000Z' }),
      },
      issuesRaw: [issue('PAN-1', 'First issue'), issue('PAN-2', 'Second issue')],
    } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  afterEach(() => {
    useDashboardStore.setState({ agentsById: {}, issuesRaw: [] } as Parameters<typeof useDashboardStore.setState>[0]);
    useTokenRateStore.setState({ snapshot: null, stale: false });
    localStorage.removeItem('overdeck.ui.preferences');
    mocks.triggerEmergencyStop.mockReset();
    mocks.subscribe.mockClear();
    setWorking([]);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('counts the complete running-status family as working (re-expressed from RunningAgentsPill)', () => {
    expect(['running', 'active', 'starting', 'thinking', 'working'].every(
      (status) => isRunningAgentStatus(status as Agent['status']),
    )).toBe(true);
    expect(isRunningAgentStatus('stopped')).toBe(false);
    expect(isRunningAgentStatus('failed')).toBe(false);
  });

  it.each([
    [[], 'No agents working'],
    [[agentRow('agent-pan-1', 'PAN-1')], '1 agent working'],
    [[agentRow('agent-pan-1', 'PAN-1'), agentRow('agent-pan-2', 'PAN-2'), CONVERSATION_ROW], '3 agents working'],
  ] as const)('labels %# rows as "%s" and opens a menu with exactly that many rows', (rows, label) => {
    setWorking([...rows]);
    renderMenu();

    const trigger = screen.getByTestId('agents-menu-trigger');
    expect(trigger).toHaveTextContent(label);
    fireEvent.click(trigger);

    const menu = screen.getByTestId('agents-menu');
    expect(within(menu).queryAllByTestId('agents-menu-row')).toHaveLength(rows.length);
    if (rows.length === 0) expect(menu).toHaveTextContent('Nothing is running.');
  });

  it('shows title, project · role · model, rate and age, newest first', () => {
    setWorking([agentRow('agent-pan-2', 'PAN-2'), CONVERSATION_ROW, agentRow('agent-pan-1', 'PAN-1')]);
    renderMenu();
    fireEvent.click(screen.getByTestId('agents-menu-trigger'));

    const rows = screen.getAllByTestId('agents-menu-row');
    expect(rows.map((row) => row.textContent)).toEqual([
      'Fort 3D pop-in fixesconversation · claude-fable-5-2—6m ago',
      'PAN-1 — First issueoverdeck · building · claude-opus-5-5—12m ago',
      'PAN-2 — Second issueoverdeck · building · gpt-6.1—41m ago',
    ]);
  });

  it('sends a conversation row to /conv/<name> and an issue agent row to /issues/<ID>, closing the menu', () => {
    setWorking([CONVERSATION_ROW, agentRow('agent-pan-1', 'PAN-1')]);
    renderMenu();

    fireEvent.click(screen.getByTestId('agents-menu-trigger'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Fort 3D pop-in fixes/ }));
    expect(window.location.pathname).toBe('/conv/fort-fixes');
    expect(screen.queryByTestId('agents-menu')).toBeNull();

    fireEvent.click(screen.getByTestId('agents-menu-trigger'));
    expect(screen.getByRole('menuitem', { name: /PAN-1 — First issue/ })).toHaveAttribute('href', '/issues/PAN-1');
    fireEvent.click(screen.getByRole('menuitem', { name: /PAN-1 — First issue/ }));
    expect(window.location.pathname).toBe('/issues/PAN-1');
    expect(screen.queryByTestId('agents-menu')).toBeNull();
  });

  it('opens the Agents page from its footer row', () => {
    setWorking([agentRow('agent-pan-1', 'PAN-1')]);
    renderMenu();
    fireEvent.click(screen.getByTestId('agents-menu-trigger'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open the Agents page' }));
    expect(window.location.pathname).toBe('/agents');
    expect(screen.queryByTestId('agents-menu')).toBeNull();
  });

  it('calls triggerEmergencyStop once from "Stop all agents…" when agents are working', () => {
    setWorking([agentRow('agent-pan-1', 'PAN-1')]);
    renderMenu();
    fireEvent.click(screen.getByTestId('agents-menu-trigger'));
    fireEvent.click(screen.getByRole('menuitem', { name: /^Stop all agents…/ }));
    expect(mocks.triggerEmergencyStop).toHaveBeenCalledTimes(1);
  });

  it('disables "Stop all agents…" with a reason when nothing is working', () => {
    setWorking([]);
    renderMenu();
    fireEvent.click(screen.getByTestId('agents-menu-trigger'));
    const stop = screen.getByRole('menuitem', { name: /^Stop all agents…/ });
    expect(stop).toBeDisabled();
    expect(stop).toHaveAttribute('title', 'No agents are working');
    fireEvent.click(stop);
    expect(mocks.triggerEmergencyStop).not.toHaveBeenCalled();
  });

  it('gives both stop items a sub-line saying what they do (PAN-5342 FR-8)', () => {
    setWorking([agentRow('agent-pan-1', 'PAN-1')]);
    renderMenu();
    fireEvent.click(screen.getByTestId('agents-menu-trigger'));
    expect(screen.getByRole('menuitem', { name: /^Stop all agents…/ })).toHaveTextContent(
      'Kills every agent now. Work in progress is cut off.',
    );
    expect(screen.getByRole('menuitem', { name: /^Shut down Overdeck…/ })).toHaveTextContent(
      'Lets each agent finish its current step, then stops everything. Safe to reboot after.',
    );
  });

  it('keeps "Shut down Overdeck…" enabled with no agents and opens the shutdown dialog through its event', () => {
    const opened = vi.fn();
    window.addEventListener('pan:shutdown-open', opened);
    setWorking([]);
    renderMenu();
    fireEvent.click(screen.getByTestId('agents-menu-trigger'));
    const shutdown = screen.getByRole('menuitem', { name: /^Shut down Overdeck…/ });
    expect(shutdown).toBeEnabled();
    fireEvent.click(shutdown);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('agents-menu')).toBeNull();
    window.removeEventListener('pan:shutdown-open', opened);
  });

  it('closes on Escape and on a pointer-down outside', () => {
    setWorking([agentRow('agent-pan-1', 'PAN-1')]);
    renderMenu();
    fireEvent.click(screen.getByTestId('agents-menu-trigger'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('agents-menu')).toBeNull();

    fireEvent.click(screen.getByTestId('agents-menu-trigger'));
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('agents-menu')).toBeNull();
  });

  it('paints the trigger dot running-blue when agents work, never emerald', () => {
    setWorking([agentRow('agent-pan-1', 'PAN-1')]);
    const { unmount } = renderMenu();
    const dot = screen.getByTestId('agents-menu-dot');
    expect(dot).toHaveClass('bg-state-live');
    expect(dot.className).not.toMatch(/emerald/);
    unmount();

    setWorking([]);
    renderMenu();
    expect(screen.getByTestId('agents-menu-dot')).toHaveClass('bg-state-waiting');
    expect(screen.getByTestId('agents-menu-dot').className).not.toMatch(/emerald/);
  });

  it('names the trigger with the full label and renders a compact count for narrow bars (PAN-5585)', () => {
    setWorking([agentRow('agent-pan-1', 'PAN-1'), agentRow('agent-pan-2', 'PAN-2')]);
    renderMenu();

    const trigger = screen.getByRole('button', { name: '2 agents working' });
    const countSpan = trigger.querySelector('.sm\\:hidden');
    expect(countSpan).toHaveTextContent('2');
    expect(countSpan).toHaveAttribute('aria-hidden', 'true');
    // The name is hidden text, because the shown words come and go with the width (PAN-8428).
    expect(trigger).not.toHaveAttribute('aria-label');
    expect(within(trigger).getByText('2 agents working', { selector: '[aria-hidden]' })).toHaveClass('max-sm:hidden');
  });

  it('does no work while closed: an issue title change and 15 s of ticks cause no render (PAN-6446)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-18T11:49:00.000Z'));
    setWorking([agentRow('agent-pan-1', 'PAN-1')]);
    let commits = 0;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    queryClient.setQueryData(['conversations'], CONVERSATIONS);
    queryClient.setQueryData(['registered-projects'], PROJECTS);
    render(
      <QueryClientProvider client={queryClient}>
        <Profiler id="agents-menu" onRender={() => { commits += 1; }}>
          <AgentsMenu />
        </Profiler>
      </QueryClientProvider>,
    );
    const afterMount = commits;

    act(() => {
      useDashboardStore.setState({
        issuesRaw: [issue('PAN-1', 'Renamed first issue'), issue('PAN-2', 'Second issue')],
      } as Parameters<typeof useDashboardStore.setState>[0]);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(commits).toBe(afterMount);

    fireEvent.click(screen.getByTestId('agents-menu-trigger'));
    const row = screen.getByTestId('agents-menu-row');
    expect(row).toHaveTextContent('PAN-1');
    expect(row).toHaveTextContent('Renamed first issue');
    expect(row).toHaveTextContent('overdeck · building · claude-opus-5-5');
    expect(row).toHaveTextContent('1m ago');
  });

  it('advances the row ages on the shared tick with no store event (PAN-6445)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-18T11:49:00.000Z'));
    setWorking([agentRow('agent-pan-1', 'PAN-1')]);
    renderMenu();
    fireEvent.click(screen.getByTestId('agents-menu-trigger'));
    expect(screen.getByTestId('agents-menu-row')).toHaveTextContent('1m ago');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });

    expect(screen.getByTestId('agents-menu-row')).toHaveTextContent('3m ago');
  });

  describe('token rate in the button (PAN-7208)', () => {
    const graph = () => within(screen.getByTestId('agents-menu-trigger')).getByTestId('token-rate-graph');

    it('shows the graph and the rate, and still opens the menu', () => {
      setWorking([agentRow('agent-pan-1', 'PAN-1')]);
      renderMenu();
      act(() => setTokenRate(47_000));

      const trigger = screen.getByRole('button', { name: '1 agent working, 47k tokens per minute' });
      expect(within(trigger).getByTestId('token-rate-value')).toHaveTextContent('47k/min');
      expect(graph()).toHaveAttribute('data-state', 'active');
      expect(graph()).toHaveAttribute('width', '48');
      expect(graph()).toHaveAttribute('height', '16');

      fireEvent.click(trigger);
      expect(screen.getByTestId('agents-menu')).toBeInTheDocument();
    });

    it('shows the connection words over the rate, which keeps its place (PAN-7212)', () => {
      setWorking([agentRow('agent-pan-1', 'PAN-1')]);
      renderMenu();
      act(() => setTokenRate(47_000));
      expect(screen.queryByTestId('token-rate-connection')).toBeNull();

      act(() => useShownConnection.setState({ phase: 'unreachable' }));
      expect(screen.getByTestId('token-rate-connection')).toHaveTextContent('Offline');
      expect(screen.getByTestId('token-rate-value')).toHaveTextContent('47k/min');
      expect(screen.getByTestId('agents-menu-trigger')).toHaveAccessibleName('1 agent working, 47k tokens per minute');

      act(() => useShownConnection.setState({ phase: null }));
      expect(screen.queryByTestId('token-rate-connection')).toBeNull();
    });

    it('shows 0/min and a flat grey line when only Claude Code works and writes nothing', () => {
      setWorking([{ ...agentRow('agent-pan-1', 'PAN-1'), harness: 'claude-code' }]);
      renderMenu();
      act(() => setTokenRate(0));
      expect(screen.getByRole('button', { name: '1 agent working, 0 tokens per minute' })).toHaveTextContent('0/min');
      expect(graph()).toHaveAttribute('data-state', 'idle');
      expect(graph()).toHaveClass('text-state-waiting');
    });

    it('shows a dash, never zero, when a harness that reports late works', () => {
      setWorking([{ ...agentRow('agent-pan-1', 'PAN-1'), harness: 'codex' }]);
      renderMenu();
      act(() => setTokenRate(0));
      expect(screen.getByTestId('token-rate-value')).toHaveTextContent('—');
      expect(graph()).toHaveAttribute('data-state', 'missing');
    });

    it('shows a dash and the plain label without a snapshot and with a stale one', () => {
      setWorking([agentRow('agent-pan-1', 'PAN-1')]);
      renderMenu();
      const expectMissing = () => {
        expect(screen.getByRole('button', { name: '1 agent working' })).toBeInTheDocument();
        expect(screen.getByTestId('token-rate-value')).toHaveTextContent('—');
        expect(graph()).toHaveAttribute('stroke-dasharray', '2 2');
      };
      expectMissing();

      act(() => setTokenRate(47_000));
      expect(screen.getByTestId('token-rate-value')).toHaveTextContent('47k/min');
      act(() => useTokenRateStore.setState({ stale: true }));
      expectMissing();
    });
  });

  describe('token rate card (PAN-7208)', () => {
    const trigger = () => screen.getByTestId('agents-menu-trigger');
    const card = () => screen.queryByTestId('token-rate-card');

    it('opens on focus and closes on blur', () => {
      renderMenu();
      act(() => setTokenRate(47_000));
      expect(card()).toBeNull();

      act(() => trigger().focus());
      expect(card()).toHaveTextContent('Output47k');
      act(() => trigger().blur());
      expect(card()).toBeNull();
    });

    it('gives way to the menu, and stays closed when Escape returns the focus until the next focus', () => {
      renderMenu();
      act(() => trigger().focus());
      expect(card()).not.toBeNull();

      fireEvent.click(trigger());
      expect(screen.getByTestId('agents-menu')).toBeInTheDocument();
      expect(card()).toBeNull();

      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByTestId('agents-menu')).toBeNull();
      expect(trigger()).toHaveFocus();
      expect(card()).toBeNull();

      act(() => trigger().blur());
      expect(card()).toBeNull();
      act(() => trigger().focus());
      expect(card()).not.toBeNull();
    });

    /** Opens the menu with a click and closes it with Escape, which returns the focus to the button. */
    function openAndEscape() {
      fireEvent.click(trigger());
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(trigger()).toHaveFocus();
    }

    it('stays closed when the pointer leaves the button after Escape', () => {
      renderMenu();
      openAndEscape();
      fireEvent.pointerLeave(trigger(), { pointerType: 'mouse' });
      expect(card()).toBeNull();
    });

    it('stays closed after a click elsewhere closes the menu', () => {
      renderMenu();
      fireEvent.click(trigger());
      fireEvent.mouseDown(document.body);
      act(() => trigger().blur());
      expect(screen.queryByTestId('agents-menu')).toBeNull();
      expect(card()).toBeNull();
    });

    it('opens on the next hover after Escape', async () => {
      vi.useFakeTimers();
      renderMenu();
      openAndEscape();
      fireEvent.pointerLeave(trigger(), { pointerType: 'mouse' });

      fireEvent.pointerEnter(trigger(), { pointerType: 'mouse' });
      fireEvent.pointerMove(trigger(), { pointerType: 'mouse' });
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(card()).not.toBeNull();
    });

    it('does not exist when the Appearance switch is off', () => {
      localStorage.setItem('overdeck.ui.preferences', JSON.stringify({ tokenRate: false }));
      renderMenu();
      act(() => trigger().focus());
      expect(card()).toBeNull();
    });
  });

  it('shows the larger graph, the rate, and a rate for each row in the menu (PAN-7208)', () => {
    setWorking([
      { ...CONVERSATION_ROW, sessionId: 'conv-20260718-aa01', harness: 'codex' },
      { ...agentRow('agent-pan-1', 'PAN-1'), sessionId: 'agent-pan-1', harness: 'claude-code' },
      { ...agentRow('agent-pan-2', 'PAN-2'), sessionId: 'agent-pan-2', harness: 'kimi-code' },
    ]);
    renderMenu();
    act(() => setTokenRate(47_000, { sessions: [{ sessionId: 'conv-20260718-aa01', output: 4_720 }] }));
    fireEvent.click(screen.getByTestId('agents-menu-trigger'));

    const menu = within(screen.getByTestId('agents-menu'));
    expect(menu.getByTestId('token-rate-graph')).toHaveAttribute('width', '96');
    expect(menu.getByTestId('token-rate-graph')).toHaveAttribute('height', '24');
    expect(menu.getByTestId('agents-menu-rate')).toHaveTextContent('47k/min');
    // No breakpoint hides them in the menu.
    expect(menu.getByTestId('agents-menu-rate').parentElement!.outerHTML).not.toMatch(/(max-(sm|md|lg|xl)|min-\[\d+px\]):/);

    const rates = menu.getAllByTestId('agents-menu-row-rate');
    expect(rates.map((rate) => rate.textContent)).toEqual(['4.7k/min', '0/min', '—']);
    expect(rates[1]).not.toHaveAttribute('title');
    expect(rates[2]).toHaveAttribute('title', 'Kimi Code does not report its tokens while it runs.');
  });

  it('shows no graph and no rates in the menu when the Appearance switch is off (PAN-7208)', () => {
    localStorage.setItem('overdeck.ui.preferences', JSON.stringify({ tokenRate: false }));
    setWorking([agentRow('agent-pan-1', 'PAN-1')]);
    renderMenu();
    fireEvent.click(screen.getByTestId('agents-menu-trigger'));
    const menu = within(screen.getByTestId('agents-menu'));
    expect(menu.queryByTestId('token-rate-graph')).toBeNull();
    expect(menu.queryByTestId('agents-menu-rate')).toBeNull();
    expect(menu.queryByTestId('agents-menu-row-rate')).toBeNull();
  });

  it('shows no token rate and opens no stream when the Appearance switch is off (PAN-7208)', () => {
    localStorage.setItem('overdeck.ui.preferences', JSON.stringify({ tokenRate: false }));
    setWorking([agentRow('agent-pan-1', 'PAN-1')]);
    renderMenu();
    act(() => setTokenRate(47_000));

    const trigger = screen.getByRole('button', { name: '1 agent working' });
    expect(within(trigger).queryByTestId('token-rate-graph')).toBeNull();
    expect(within(trigger).queryByTestId('token-rate-value')).toBeNull();
    expect(mocks.subscribe).not.toHaveBeenCalled();
  });

  describe('passive conversations read (PAN-6485)', () => {
    // The default staleTime (0) here, so only the popover's own staleTime keeps it from refetching.
    function renderMenuWithFreshCache() {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      queryClient.setQueryData(['conversations'], CONVERSATIONS);
      queryClient.setQueryData(['registered-projects'], PROJECTS);
      return render(
        <QueryClientProvider client={queryClient}>
          <AgentsMenu />
        </QueryClientProvider>,
      );
    }

    function conversationFetches(): number {
      const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
      return fetchMock.mock.calls.filter(([input]) => String(input).includes('/api/conversations')).length;
    }

    it('opening the popover issues no extra /api/conversations fetch while the cache is fresh', async () => {
      setWorking([CONVERSATION_ROW]);
      renderMenuWithFreshCache();
      await act(async () => { await Promise.resolve(); });
      const before = conversationFetches();

      fireEvent.click(screen.getByTestId('agents-menu-trigger'));
      await act(async () => { await Promise.resolve(); });

      expect(screen.getByTestId('agents-menu')).toBeInTheDocument();
      expect(conversationFetches()).toBe(before);
    });

    it('reopening the popover within 10 s of the last fetch issues no /api/conversations request', async () => {
      setWorking([CONVERSATION_ROW]);
      renderMenuWithFreshCache();
      await act(async () => { await Promise.resolve(); });
      const before = conversationFetches();

      fireEvent.click(screen.getByTestId('agents-menu-trigger'));
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByTestId('agents-menu')).toBeNull();
      vi.setSystemTime(new Date('2026-07-18T12:00:09.000Z'));
      fireEvent.click(screen.getByTestId('agents-menu-trigger'));
      await act(async () => { await Promise.resolve(); });

      expect(screen.getByTestId('agents-menu')).toBeInTheDocument();
      expect(conversationFetches()).toBe(before);
    });
  });
});
