import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MachineRoom } from './MachineRoom';
import { installStrictFetchMock } from '../../test-utils/strictFetchMock';
import type { HeldAgent, HeldResources, PaidResourcesSnapshot, ResourceStack, ResourcesSnapshot } from '../../types';

// The words have their own tests, and they read the project list and the conversations.
vi.mock('../issue-times/useWordsOf', () => ({ useWordsOf: () => () => ({ text: 'Building', headline: '', sentence: '' }) }));

let fetchControl: ReturnType<typeof installStrictFetchMock>;

beforeEach(() => {
  fetchControl = installStrictFetchMock(({ method, url }) => {
    if (method === 'GET' && url === '/api/resources/history/24h') {
      return Response.json({ startedAt: '2026-07-07T00:00:00.000Z', cpu: [], mem: [], annotations: [] });
    }
    if (method === 'GET' && url === '/api/resources/stacks/PAN-2464/teardown-estimate') {
      return Response.json({
        issueId: 'PAN-2464',
        composeProject: 'feature-pan-2464',
        ramBytes: 3 * 1024 ** 3,
        diskBytes: 2 * 1024 ** 3,
        confirmToken: 'confirm-1',
      });
    }
    if (method === 'POST' && [
      '/api/resources/docker/container/c-api/stop',
      '/api/resources/docker/container/c-api/unpause',
      '/api/resources/stacks/PAN-2464/stop',
      '/api/resources/stacks/PAN-2464/teardown',
    ].includes(url)) {
      return Response.json({ ok: true });
    }
    return undefined;
  });
});

afterEach(async () => {
  cleanup();
  await fetchControl.assertNoUnexpectedRequests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('MachineRoom shell', () => {
  it('renders six vitals cells from hostVitals including sparkline and pressure bars', () => {
    render(<MachineRoom snapshot={fixtureSnapshot()} />);

    expect(screen.getByRole('heading', { level: 1, name: 'Resources' })).toBeTruthy();
    expect(screen.queryByText('Machine Room')).toBeNull();
    expect(screen.getByText('CPU')).toBeTruthy();
    expect(screen.getByText('Memory')).toBeTruthy();
    // The Disk breakdown section's eyebrow also reads "Disk" (PAN-5846); the vitals cell is the one outside it.
    expect(screen.getAllByText('Disk').filter((el) => !el.closest('#disk'))).toHaveLength(1);
    expect(screen.getByText('Docker')).toBeTruthy();
    // Held by issue also has an "Agents" column header; the vitals cell is the other one.
    expect(screen.getAllByText('Agents').filter((el) => el.tagName !== 'TH')).toHaveLength(1);
    expect(screen.getByText('Spawn gate')).toBeTruthy();
    expect(screen.getByLabelText('CPU sparkline')).toBeTruthy();
  });

  it('renders the title and vitals values in the theme display font, with no hardcoded family (PAN-5929)', () => {
    const { container } = render(<MachineRoom snapshot={fixtureSnapshot()} />);

    expect(screen.getByRole('heading', { level: 1, name: 'Resources' })).toHaveClass('font-display');
    expect(screen.getByText('Spawn gate').nextElementSibling).toHaveClass('font-display');
    expect((container.firstElementChild as HTMLElement).className).not.toContain('DM_Sans');
    const hardcodedFontToken = 'font-' + "['";
    expect(container.innerHTML).not.toContain(hardcodedFontToken);
  });

  it('renders vitals captions, the shortcut hint and action buttons in the body sans face (PAN-5929)', () => {
    render(<MachineRoom snapshot={fixtureSnapshot({ stacks: [stack('PAN-2464')] })} />);

    expect(screen.getByText('Spawn gate')).not.toHaveClass('font-mono-ui');
    // The Disk breakdown section's eyebrow also reads "Disk" (PAN-5846); the vitals caption is the one outside it.
    const [vitalsDiskCaption] = screen.getAllByText('Disk').filter((el) => !el.closest('#disk'));
    expect(vitalsDiskCaption).not.toHaveClass('font-mono-ui');
    expect(screen.getByText(/\/ filter · S stop/)).not.toHaveClass('font-mono-ui');
    expect(screen.getAllByRole('button', { name: 'Stop' })[0]).not.toHaveClass('font-mono-ui');
  });

  it("focuses filter on '/' and filters rows by issue/container/process substring", () => {
    render(<MachineRoom snapshot={fixtureSnapshot()} />);

    fireEvent.keyDown(window, { key: '/' });
    expect(screen.getByLabelText('Filter resources')).toBe(document.activeElement);

    fireEvent.change(screen.getByLabelText('Filter resources'), { target: { value: 'api' } });
    expect(screen.getByText('feature-pan-2464-api')).toBeTruthy();
    expect(screen.queryByText('feature-pan-999-db')).toBeNull();
  });

  it('dispatches S/P/L action callbacks for the focused row', () => {
    const onStop = vi.fn();
    const onPause = vi.fn();
    const onLogs = vi.fn();
    render(<MachineRoom snapshot={fixtureSnapshot()} onStop={onStop} onPause={onPause} onLogs={onLogs} />);

    const row = screen.getByText('feature-pan-2464-api').closest('button');
    fireEvent.focus(row!);
    fireEvent.keyDown(window, { key: 'S' });
    fireEvent.keyDown(window, { key: 'P' });
    fireEvent.keyDown(window, { key: 'L' });

    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(onLogs).toHaveBeenCalledTimes(1);
  });

  it('leaves /, S, P and L alone while single-key shortcuts are off (PAN-8431)', () => {
    const act = vi.fn();
    render(<MachineRoom snapshot={fixtureSnapshot()} onStop={act} onPause={act} onLogs={act} />);
    fireEvent.focus(screen.getByText('feature-pan-2464-api').closest('button')!);

    localStorage.setItem('overdeck.ui.preferences', JSON.stringify({ singleKeyShortcuts: false }));
    for (const key of ['s', 'p', 'l', '/']) expect(fireEvent.keyDown(window, { key })).toBe(true);
    localStorage.removeItem('overdeck.ui.preferences');
    expect(act).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Filter resources')).not.toBe(document.activeElement);

    fireEvent.keyDown(window, { key: 's' });
    expect(act).toHaveBeenCalledOnce();
  });

  it('ignores S/P/L typed into the filter box and with modifier keys (PAN-5844)', () => {
    const onStop = vi.fn();
    const onPause = vi.fn();
    const onLogs = vi.fn();
    render(<MachineRoom snapshot={fixtureSnapshot()} onStop={onStop} onPause={onPause} onLogs={onLogs} />);

    const row = screen.getByText('feature-pan-2464-api').closest('button');
    fireEvent.focus(row!);

    fireEvent.keyDown(screen.getByLabelText('Filter resources'), { key: 's' });
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(onStop).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'S' });
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('shows each issue and conversation once, in Held by issue and its groups (PAN-5840)', () => {
    render(<MachineRoom snapshot={fixtureSnapshot({ containers: [] })} />);

    expect(screen.getAllByText('PAN-2464')).toHaveLength(1);
    expect(screen.getAllByText('Fix login')).toHaveLength(1);
    expect(screen.queryByText('agent-pan-2464')).toBeNull();
    expect(screen.queryByText('w1:p1')).toBeNull();
  });

  it("puts What you're paying for above the vitals strip, and omits it when paid is null (PAN-5840)", () => {
    const { unmount } = render(<MachineRoom snapshot={fixtureSnapshot({ paid: paidFixture() })} />);

    const heading = screen.getByRole('heading', { name: "What you're paying for" });
    const vitals = screen.getByRole('img', { name: 'CPU sparkline' });
    expect(heading.compareDocumentPosition(vitals) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    unmount();

    render(<MachineRoom snapshot={fixtureSnapshot({ paid: null })} />);
    expect(screen.queryByRole('heading', { name: "What you're paying for" })).toBeNull();
  });

  it('shows the no-match message only for a filter that matches nothing (PAN-5844)', () => {
    render(<MachineRoom snapshot={fixtureSnapshot({ containers: [] })} />);

    expect(screen.queryByText('No resources match the filter.')).toBeNull();

    fireEvent.change(screen.getByLabelText('Filter resources'), { target: { value: 'PAN-2464' } });
    expect(screen.queryByText('No resources match the filter.')).toBeNull();

    fireEvent.change(screen.getByLabelText('Filter resources'), { target: { value: 'zzz-nothing' } });
    expect(screen.getByText('No resources match the filter.')).toBeTruthy();
  });

  it("renders a stale badge when the snapshot is stale", () => {
    render(<MachineRoom snapshot={{ ...fixtureSnapshot(), stale: true }} />);

    expect(screen.getByText('stale')).toBeTruthy();
  });

  it('wires service and stack stop buttons to their resource endpoints', async () => {
    render(<MachineRoom snapshot={fixtureSnapshot({ stacks: [stack('PAN-2464')] })} />);

    expandStack('PAN-2464');
    const serviceRow = within(screen.getByTestId('stack-card')).getByText('feature-pan-2464-api').closest('div')!;
    fireEvent.click(within(serviceRow).getByText('Stop'));
    // Scoped to the stack card: conversation rows have their own Stop (PAN-5845).
    fireEvent.click(within(screen.getByTestId('stack-card')).getAllByText('Stop')[0]!);

    await waitFor(() => expect(destructiveCalls(fetchControl.fetchMock)).toHaveLength(2));
    expect(destructiveCalls(fetchControl.fetchMock)).toEqual([
      ['/api/resources/docker/container/c-api/stop', { method: 'POST' }],
      ['/api/resources/stacks/PAN-2464/stop', { method: 'POST' }],
    ]);
  });

  it('keeps teardown confirm disabled until typed text matches and posts the estimate token', async () => {
    render(<MachineRoom snapshot={fixtureSnapshot({ stacks: [stack('PAN-2464')] })} />);

    fireEvent.click(screen.getByRole('button', { name: 'Tear down' }));
    expect(await screen.findByText('frees 3 GB RAM · 2 GB disk')).toBeTruthy();
    const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: 'Tear down' });
    expect(confirm).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Type feature-pan-2464'), { target: { value: 'feature-pan' } });
    expect(confirm).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Type feature-pan-2464'), { target: { value: 'feature-pan-2464' } });
    expect(confirm).not.toBeDisabled();
    fireEvent.click(confirm);

    await waitFor(() => expect(fetchControl.fetchMock).toHaveBeenCalledWith('/api/resources/stacks/PAN-2464/teardown', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmToken: 'confirm-1', typedText: 'feature-pan-2464' }),
    }));
  });

  it('does not send destructive requests when rendering cards or opening the teardown modal', async () => {
    render(<MachineRoom snapshot={fixtureSnapshot({ stacks: [stack('PAN-2464')] })} />);

    expect(destructiveCalls(fetchControl.fetchMock)).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Tear down' }));
    await screen.findByLabelText('Type feature-pan-2464');

    expect(fetchControl.fetchMock).toHaveBeenCalledWith('/api/resources/stacks/PAN-2464/teardown-estimate');
    expect(destructiveCalls(fetchControl.fetchMock)).toHaveLength(0);
  });

  it('renders Unpause for a paused service and posts unpause on click', async () => {
    render(<MachineRoom snapshot={fixtureSnapshot({ stacks: [stack('PAN-2464', { services: [service('c-api', 'feature-pan-2464-api', 'paused')] })] })} />);

    expandStack('PAN-2464');
    fireEvent.click(screen.getByText('Unpause'));

    await waitFor(() => expect(fetchControl.fetchMock).toHaveBeenCalledWith('/api/resources/docker/container/c-api/unpause', { method: 'POST' }));
  });
});

function fixtureSnapshot(overrides: Partial<ResourcesSnapshot> = {}): ResourcesSnapshot {
  return {
    updatedAt: '2026-07-07T12:00:00.000Z',
    containers: [
      container('abc123def456', 'feature-pan-2464-api'),
      container('def456abc789', 'feature-pan-999-db'),
    ],
    agents: [
      {
        id: 'agent-pan-2464',
        issueId: 'PAN-2464',
        runtime: 'codex',
        model: 'codex-test',
        status: 'running',
        startedAt: '2026-07-07T11:00:00.000Z',
        consecutiveFailures: 0,
        killCount: 0,
      },
    ],
    hostVitals: {
      stale: false,
      cpu: { percent: 42, load: [1, 2, 3], spark: [10, 20, 30] },
      mem: { usedBytes: 6 * 1024 ** 3, availableBytes: 2 * 1024 ** 3, swapUsedBytes: 1, swapTotalBytes: 2 },
      disk: { usedBytes: 70, freeBytes: 30, reclaimableBytes: 0 },
      docker: { containers: 2, running: 1, stacks: 2, networks: 4, networkPool: { used: 4, total: 31 }, stale: false },
      agents: { live: 1, working: 1, blocked: 0, idle: 0, finished: 0, burnUsdPerHour: 1, hypotheticalUsdPerHour: 0, totalUsd: 2 },
    },
    held: heldFixture(),
    ...overrides,
  };
}

function heldAgent(overrides: Partial<HeldAgent> & { paneId: string }): HeldAgent {
  return {
    agentId: 'agent-pan-2464',
    issueId: 'PAN-2464',
    role: 'work',
    state: 'working',
    model: 'codex-test',
    harness: 'codex',
    workspace: null,
    lastActivity: null,
    memoryBytes: null,
    conversation: null,
    ...overrides,
  };
}

function heldFixture(): HeldResources {
  return {
    issues: [{
      issueId: 'PAN-2464',
      title: null,
      liveAgents: [heldAgent({ paneId: 'w1:p1' })],
      finishedCount: 0,
      finishedMemoryBytes: 0,
      paneCount: 0,
      stack: null,
      flyMachine: null,
      workspacePath: null,
      remoteAgents: [],
      memoryBytes: 0,
      usdPerHour: null,
    }],
    conversations: [heldAgent({
      paneId: 'w2:p1',
      agentId: 'conv-fix-login',
      issueId: null,
      role: 'conversation',
      conversation: { id: 7, name: 'fix-login', title: 'Fix login' },
    })],
    finished: [],
    unmanagedPanes: [],
    liveAgentCount: 2,
  };
}

function paidFixture(): PaidResourcesSnapshot {
  return {
    machines: [{
      provider: 'fly-machine',
      id: 'm1',
      name: 'pan-2464-vm',
      appName: 'pan-workspaces',
      state: 'started',
      size: 'shared-cpu-2x',
      memoryMb: 2048,
      region: 'iad',
      createdAt: null,
      owner: { kind: 'linked-machine', id: 'fly-m1' },
      remoteAgentLive: false,
      ownerHasLiveAgent: false,
      usdPerHour: null,
      usdMonthToDate: null,
    }],
    priceSource: null,
    error: null,
    refreshedAt: null,
    remoteAgents: [],
  };
}

function expandStack(issueId: string) {
  const card = screen.getByTestId('stack-card');
  const toggle = within(card).getByRole('button', { name: `Show the services of ${issueId}` });
  fireEvent.click(toggle);
}

function container(id: string, name: string) {
  return {
    id,
    name,
    cpuPercent: 1,
    memoryUsage: 1,
    memoryLimit: 2,
    memoryPercent: 50,
    networkIn: 0,
    networkOut: 0,
    status: 'running' as const,
  };
}

function stack(issueId: string, overrides: Partial<ResourceStack> = {}): ResourceStack {
  const services = overrides.services ?? [service('c-api', 'feature-pan-2464-api')];
  return {
    id: issueId,
    issueId,
    issueTitle: `${issueId} stack`,
    composeProject: `feature-${issueId.toLowerCase()}`,
    serviceCount: services.length,
    services,
    aggregates: { cpuPercent: 1, memoryBytes: 3 * 1024 ** 3, diskBytes: 2 * 1024 ** 3 },
    phase: 'work',
    ...overrides,
  };
}

function service(id: string, name: string, status: 'running' | 'stopped' | 'paused' = 'running') {
  return {
    id,
    name,
    cpuPercent: 1,
    memoryUsage: 1,
    memoryLimit: 2,
    memoryPercent: 50,
    networkIn: 0,
    networkOut: 0,
    status,
  };
}

function destructiveCalls(fetchMock: { mock: { calls: Array<[RequestInfo | URL, RequestInit?]> } }) {
  return fetchMock.mock.calls.filter(([, init]) => {
    const method = init?.method?.toUpperCase();
    return method === 'POST' || method === 'DELETE';
  });
}
