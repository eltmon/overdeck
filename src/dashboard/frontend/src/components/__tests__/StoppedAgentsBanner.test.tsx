import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { terminalHandle } from '@overdeck/contracts';
import { toast } from 'sonner';

import { useDashboardStore } from '../../lib/store';
import type { Agent, BackendPane } from '../../types';
import { StoppedAgentsBanner } from '../StoppedAgentsBanner';

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

const NOW = new Date('2026-05-23T12:00:00.000Z');
const NOW_MS = NOW.getTime();
const RECENT_AT = new Date(NOW_MS - 60 * 60 * 1000).toISOString();

function agent(overrides: Partial<Agent> & Pick<Agent, 'id' | 'issueId' | 'status'>): Agent {
  return {
    id: overrides.id,
    issueId: overrides.issueId,
    runtime: 'claude-code',
    model: 'claude-opus-4-7',
    status: overrides.status,
    role: 'work',
    startedAt: RECENT_AT,
    lastActivity: RECENT_AT,
    consecutiveFailures: 0,
    killCount: 0,
    ...overrides,
  };
}

/**
 * PAN-3917: "stopped" is the terminal backend's word, not a stored agent flag —
 * the banner reads panes whose state is `exited`. Each seeded agent gets the
 * pane the backend would report for it.
 */
function seedStore(
  agents: Array<Agent & { paneState?: BackendPane['state'] }>,
  issues: Array<Record<string, unknown>> = [],
): void {
  const panes: BackendPane[] = agents.map((item) => ({
    id: item.id,
    ...(item.issueId ? { issue: item.issueId } : {}),
    role: (item.role === 'review' ? 'review' : 'work') as BackendPane['role'],
    harness: 'claude-code',
    model: item.model,
    state: item.paneState ?? 'exited',
  }));
  useDashboardStore.setState({
    agentsById: Object.fromEntries(agents.map((item) => [item.id, item])),
    backendPanesById: Object.fromEntries(panes.map((pane) => [pane.id, pane])),
    derivedIssueStateByIssueId: {},
    issuesRaw: issues,
  } as Parameters<typeof useDashboardStore.setState>[0]);
}

function stoppedAgents(): Agent[] {
  return [
    agent({
      id: 'agent-pan-1420-stopped',
      issueId: 'PAN-1420',
      status: 'stopped',
      hasLivePane: false,
      pausedReason: 'waiting for deploy',
    }),
    agent({
      id: 'agent-pan-1422-stopped',
      issueId: 'PAN-1422',
      status: 'stopped',
      hasLivePane: false,
      consecutiveFailures: 2,
      role: 'review',
    }),
  ];
}

describe('StoppedAgentsBanner', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    window.history.replaceState(null, '', '/');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ id: 'agent-pan-1420' }), { status: 200 })));
    seedStore([]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    seedStore([]);
  });

  it('renders and restarts only agents classified as stopped', async () => {
    const fetchMock = vi.mocked(fetch);
    seedStore([
      { ...agent({ id: 'agent-pan-1419-running', issueId: 'PAN-1419', status: 'running' }), paneState: 'working' as const },
      { ...agent({ id: 'agent-pan-1421-standby', issueId: 'PAN-1421', status: 'stopped' }), paneState: 'idle' as const },
      { ...agent({ id: 'agent-pan-1420-stopped', issueId: 'PAN-1420', status: 'stopped' }), paneState: 'exited' as const },
      { ...agent({ id: 'agent-pan-ac-1-done', issueId: 'PAN-AC-1', status: 'stopped' }), paneState: 'done' as const },
    ]);

    render(<StoppedAgentsBanner />);

    const banner = screen.getByTestId('stopped-agents-banner');
    expect(screen.getByText('1 stopped')).toBeInTheDocument();
    expect(banner).toHaveTextContent('PAN-1420');
    expect(banner).not.toHaveTextContent('PAN-1419');
    expect(banner).not.toHaveTextContent('PAN-1421');
    expect(banner).not.toHaveTextContent('PAN-AC-1');

    await act(async () => {
      fireEvent.click(screen.getByTestId('banner-restart-all'));
      await vi.runOnlyPendingTimersAsync();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/agents', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ issueId: 'PAN-1420' }),
    }));
  });

  it('PAN-7454: an exited Herdr pane beside a live one of the same agent is not a stopped agent', () => {
    seedStore([
      agent({ id: 'agent-pan-7431', issueId: 'PAN-7431', status: 'running' }),
      agent({ id: 'agent-pan-7432', issueId: 'PAN-7432', status: 'stopped' }),
    ]);
    const herdr = (id: string, handle: string, issue: string, state: BackendPane['state']): BackendPane => ({
      id, issue, agentId: `agent-${issue.toLowerCase()}`, role: 'work', harness: 'claude-code', model: 'claude-opus-4-7',
      state, terminalId: terminalHandle(handle),
    });
    const panes = [
      herdr('w1:p1', 'term_65c6f40babca233', 'PAN-7431', 'exited'),
      herdr('w1:p2', 'term_66390d8e1e6bbb2', 'PAN-7431', 'working'),
      herdr('w2:p1', 'term_65c8b78d3f05a5d', 'PAN-7432', 'exited'),
    ];
    useDashboardStore.setState({ backendPanesById: Object.fromEntries(panes.map((pane) => [pane.id, pane])) });

    render(<StoppedAgentsBanner />);

    expect(screen.getByText('1 stopped')).toBeInTheDocument();
    expect(screen.getByTestId('stopped-agents-banner')).toHaveTextContent('PAN-7432');
    expect(screen.getByTestId('stopped-agents-banner')).not.toHaveTextContent('PAN-7431');
  });

  it('renders titled stop context, bare-ID fallback, scope, and issue navigation', () => {
    seedStore(stoppedAgents(), [
      { identifier: 'PAN-1420', title: 'Known stopped issue', canonicalStatus: 'in_progress' },
    ]);

    render(<StoppedAgentsBanner variant="pill" />);
    fireEvent.click(screen.getByTestId('stopped-agents-pill'));

    const popover = screen.getByTestId('stopped-agents-popover');
    expect(within(popover).getByText('2 stopped · panes the backend reports exited')).toBeInTheDocument();
    expect(within(popover).getByText('Known stopped issue')).toBeInTheDocument();
    expect(within(popover).getByText('paused: waiting for deploy · 1h ago')).toBeInTheDocument();
    expect(within(popover).getByText('PAN-1422')).toBeInTheDocument();
    expect(within(popover).getByText('stopped cleanly · 1h ago')).toBeInTheDocument();

    fireEvent.click(within(popover).getByText('Known stopped issue'));

    expect(window.location.pathname).toBe('/issues/PAN-1420');
    expect(screen.queryByTestId('stopped-agents-popover')).not.toBeInTheDocument();
  });

  it('preserves the pill trigger, list, results summary, and one restart per agent', async () => {
    const fetchMock = vi.mocked(fetch);
    seedStore(stoppedAgents(), [
      { identifier: 'PAN-1420', title: 'Known stopped issue', canonicalStatus: 'in_progress' },
    ]);

    render(<StoppedAgentsBanner variant="pill" />);
    const trigger = screen.getByTestId('stopped-agents-pill');
    expect(trigger).toHaveTextContent('2 stopped');
    fireEvent.click(trigger);

    const popover = screen.getByTestId('stopped-agents-popover');
    expect(within(popover).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([expect.stringMatching(/^\/issues\//), expect.stringMatching(/^\/issues\//)]);
    expect(within(popover).getAllByRole('button')).toHaveLength(1);
    expect(within(popover).getByTestId('pill-restart-all')).toHaveTextContent('Restart all');

    await act(async () => {
      fireEvent.click(within(popover).getByTestId('pill-restart-all'));
      await vi.runOnlyPendingTimersAsync();
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/agents', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ issueId: 'PAN-1420' }),
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/agents', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ issueId: 'PAN-1422' }),
    }));
    expect(within(popover).getByText('✓ 2 restarted')).toBeInTheDocument();
    expect(within(popover).getByTestId('pill-restart-all')).toHaveTextContent('Restart all');
  });

  it('renders the section variant inline and restarts each stopped agent once (PAN-5292 E-D11)', async () => {
    const fetchMock = vi.mocked(fetch);
    seedStore(stoppedAgents(), [
      { identifier: 'PAN-1420', title: 'Known stopped issue', canonicalStatus: 'in_progress' },
    ]);

    render(<StoppedAgentsBanner variant="section" />);
    const section = screen.getByTestId('stopped-agents-section');
    expect(section).toHaveAccessibleName('Stopped agents');
    expect(section).toHaveTextContent('2 stopped · panes the backend reports exited');
    expect(within(section).getByText('Known stopped issue')).toBeInTheDocument();
    expect(section).toHaveTextContent('PAN-1422');
    expect(screen.queryByTestId('stopped-agents-pill')).toBeNull();

    await act(async () => {
      fireEvent.click(within(section).getByTestId('section-restart-all'));
      await vi.runOnlyPendingTimersAsync();
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/agents', expect.objectContaining({
      body: JSON.stringify({ issueId: 'PAN-1420' }),
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/agents', expect.objectContaining({
      body: JSON.stringify({ issueId: 'PAN-1422' }),
    }));
    expect(within(section).getByText('✓ 2 restarted')).toBeInTheDocument();
  });

  it('renders nothing in the section variant when no agent is stopped', () => {
    seedStore([
      { ...agent({ id: 'agent-pan-1419-running', issueId: 'PAN-1419', status: 'running' }), paneState: 'working' as const },
    ]);
    const { container } = render(<StoppedAgentsBanner variant="section" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('fires the api-error toast once when a pill and a section are mounted together', () => {
    vi.mocked(toast.warning).mockClear();
    const stopped = stoppedAgents();
    seedStore(stopped);
    render(
      <>
        <StoppedAgentsBanner variant="pill" />
        <StoppedAgentsBanner variant="section" />
      </>,
    );
    expect(toast.warning).not.toHaveBeenCalled();

    act(() => {
      seedStore([{ ...stopped[0]!, resolution: 'api_error' }, stopped[1]!]);
    });

    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.warning).toHaveBeenCalledWith('PAN-1420: API error — auto-retry nudge sent', { duration: 8000 });
  });

  it('advances the stop times on the shared tick with no store event (PAN-6445)', async () => {
    const oneMinuteAgo = new Date(NOW_MS - 60_000).toISOString();
    seedStore([agent({ id: 'agent-pan-1422-stopped', issueId: 'PAN-1422', status: 'stopped', startedAt: oneMinuteAgo, lastActivity: oneMinuteAgo })]);
    render(
      <>
        <StoppedAgentsBanner />
        <StoppedAgentsBanner variant="section" />
      </>,
    );
    const banner = screen.getByTestId('stopped-agents-banner');
    expect(banner).toHaveTextContent('(1m ago)');
    expect(screen.getByText('stopped cleanly · 1m ago')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });

    expect(banner).toHaveTextContent('(3m ago)');
    expect(screen.getByText('stopped cleanly · 3m ago')).toBeInTheDocument();
  });
});
