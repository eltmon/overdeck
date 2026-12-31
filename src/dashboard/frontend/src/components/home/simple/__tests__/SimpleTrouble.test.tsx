/** PAN-8315 WI-3: one plain line for what stops everything, and the button that helps. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConnectionState } from '../../../../lib/connectionState';
import { useDashboardStore } from '../../../../lib/store';
import { FIRST_LOAD_DELAYED_GRACE_MS } from '../../../ConnectionStatus';
import type { SetupInstallTargets } from '../../useSetupInstalls';
import { SimpleTrouble } from '../SimpleTrouble';
import { simpleTrouble, type SimpleTroubleInput } from '../simpleTrouble';

vi.mock('../../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

const failed = { block: null, job: { state: 'failed', trigger: 'boot', startedAt: '', finishedAt: '', message: 'curl https://x | sh: exit 1' } };
const targetsWith = (parts: Record<string, unknown>) => parts as unknown as SetupInstallTargets;
const NOTHING: SimpleTroubleInput = { shutdown: null, connection: null, disk: 'ok', targets: null };

/** The table of WI-3 of the PRD, in its order. */
const TABLE: [Partial<SimpleTroubleInput>, string, string | null][] = [
  [{ shutdown: { phase: 'draining' } }, 'Overdeck is shutting down.', null],
  [{ shutdown: { phase: 'complete' } }, 'Overdeck is switched off.', null],
  [{ connection: 'unreachable' }, 'Overdeck does not answer. It tries again by itself.', 'Try again'],
  [{ connection: 'restarting' }, 'Overdeck is starting again. One moment.', null],
  [{ connection: 'unauthorized' }, 'This page lost its connection to Overdeck.', 'Load the page again'],
  [{ connection: 'delayed' }, 'The connection is slow. Overdeck goes on by itself.', null],
  [{ disk: 'critical' }, 'The disk of this computer is almost full. Overdeck needs some space to go on.', null],
  [{ targets: targetsWith({ herdr: failed }) }, 'One part of Overdeck did not arrive. It is not your fault.', 'Try again'],
];

describe('simpleTrouble', () => {
  it.each(TABLE)('%o', (state, line, button) => {
    const trouble = simpleTrouble({ ...NOTHING, ...state });
    expect(trouble?.line).toBe(line);
    expect(trouble?.button?.label ?? null).toBe(button);
  });

  it('shows of two states only the one that stands higher', () => {
    TABLE.forEach(([higher, line], index) => {
      for (const [lower] of TABLE.slice(index + 1)) expect(simpleTrouble({ ...NOTHING, ...lower, ...higher })?.line).toBe(line);
    });
  });

  it('says nothing for what is fine, a return, a warning, or a program that is no part of Overdeck', () => {
    expect(simpleTrouble(NOTHING)).toBeNull();
    expect(simpleTrouble({ ...NOTHING, connection: 'reconnected' })).toBeNull();
    expect(simpleTrouble({ ...NOTHING, disk: 'warning' })).toBeNull();
    expect(simpleTrouble({ ...NOTHING, targets: targetsWith({ gh: failed }) })).toBeNull();
  });
});

describe('SimpleTrouble', () => {
  let targets: Record<string, unknown>;
  let level: string;

  beforeEach(() => {
    targets = {};
    level = 'ok';
    useConnectionState.setState({ serverReachable: true, streamLive: true, restarting: false, sessionAuthFailed: false, hasSnapshot: true, reconnect: null });
    useDashboardStore.setState({ shutdown: null });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') return Response.json({ block: null, job: { state: 'running', trigger: 'button', startedAt: '', detail: null, missing: null } });
      return String(input) === '/api/prereqs/installs' ? Response.json({ targets }) : Response.json({ level });
    }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function show(): void {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><SimpleTrouble /></QueryClientProvider>);
  }

  it('comes with the outage, asks again on a click, and goes without a reload', () => {
    const reconnect = vi.fn();
    useConnectionState.setState({ reconnect });
    show();
    expect(screen.queryByRole('status')).toBeNull();
    act(() => useConnectionState.setState({ serverReachable: false }));
    expect(screen.getByRole('status')).toHaveTextContent('Overdeck does not answer. It tries again by itself.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(reconnect).toHaveBeenCalledTimes(1);
    act(() => useConnectionState.setState({ serverReachable: true }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('does not call a normal start slow', () => {
    vi.useFakeTimers();
    useConnectionState.setState({ streamLive: false });
    show();
    act(() => { vi.advanceTimersByTime(FIRST_LOAD_DELAYED_GRACE_MS - 1); });
    expect(screen.queryByRole('status')).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByRole('status')).toHaveTextContent('The connection is slow.');
  });

  it('reads the shutdown and the disk where the full page reads them', async () => {
    level = 'critical';
    show();
    expect(await screen.findByRole('status')).toHaveTextContent('almost full');
    act(() => useDashboardStore.setState({ shutdown: { phase: 'complete' } as never }));
    expect(screen.getByRole('status')).toHaveTextContent('Overdeck is switched off.');
  });

  it('gets every failed part again, and never shows why it failed', async () => {
    targets = { tools: failed, herdr: { block: null, job: { state: 'idle' } }, tmux: failed, gh: failed };
    show();
    const status = await screen.findByRole('status');
    expect(status).not.toHaveTextContent('curl');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url))
      .toEqual(['/api/prereqs/installs/tools', '/api/prereqs/installs/tmux']));
  });
});
