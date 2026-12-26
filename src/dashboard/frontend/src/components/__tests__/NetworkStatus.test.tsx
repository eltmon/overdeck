/** PAN-7396: the network chip in the top bar, and the notice about what a low-data start held. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NO_NETWORK_REASON, type NetworkStatus } from '@overdeck/contracts';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({ success: vi.fn(), info: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({ 'content-type': 'application/json' }) }));

import { usePageStatusPush } from '../../lib/pageStatusPush';
import { HeldStartBanner } from '../HeldStartBanner';
import { NetworkLine } from '../mobile/NetworkLine';
import { NetworkMenuNotice, NetworkSign, NetworkStatusChip } from '../NetworkStatusChip';

const items = [
  { kind: 'agent', id: 'agent-pan-12', label: 'Work agent for PAN-12', issueId: 'PAN-12' },
  { kind: 'stack', id: 'pan-3', label: 'Stack of PAN-3', issueId: 'PAN-3' },
] as const;
const normal: NetworkStatus = { dataMode: { setting: 'auto', low: false, reason: null }, outages: [], gitHub: null, held: null };
const heldStatus: NetworkStatus = { ...normal, held: { since: 1, reason: 'iPhone hotspot', items: [...items] } };

let status: NetworkStatus | null;
let resumeAnswer: () => Response;
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  if (init?.method === 'POST') return resumeAnswer();
  return status ? Response.json(status) : new Response('', { status: 404 });
});
const reads = () => fetchMock.mock.calls.filter(([url, init]) => url === '/api/network/status' && !init?.method).length;
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').length;

function show(element: React.ReactElement) {
  return render(<QueryClientProvider client={new QueryClient()}>{element}</QueryClientProvider>);
}

beforeEach(() => {
  status = normal;
  resumeAnswer = () => Response.json({ resumed: true, items }, { status: 202 });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  usePageStatusPush.setState({ pushed: new Set() });
});

describe('NetworkStatusChip', () => {
  it('shows the reason for saving data, and opens the network settings', async () => {
    status = { ...normal, dataMode: { setting: 'auto', low: true, reason: 'iPhone hotspot' } };
    const onOpenSettings = vi.fn();
    show(<NetworkStatusChip onOpenSettings={onOpenSettings} />);
    const chip = await screen.findByRole('button', { name: 'Low data: iPhone hotspot' });
    fireEvent.click(chip);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('shows nothing on a normal link, and nothing when an older server has no status', async () => {
    const view = show(<NetworkStatusChip />);
    await waitFor(() => expect(reads()).toBe(1));
    expect(view.container).toBeEmptyDOMElement();
    cleanup();
    status = null;
    const older = show(<NetworkStatusChip />);
    await waitFor(() => expect(reads()).toBe(2));
    expect(older.container).toBeEmptyDOMElement();
  });

  it('does not poll while the server pushes the status, and once a minute at most without it', async () => {
    vi.useFakeTimers();
    usePageStatusPush.setState({ pushed: new Set(['network']) });
    show(<NetworkStatusChip />);
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(reads()).toBe(1);
    act(() => usePageStatusPush.setState({ pushed: new Set() }));
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(reads()).toBeLessThanOrEqual(11);
  });
});

describe('the network state on a phone', () => {
  const offline = (): NetworkStatus => ({ ...normal, outages: [{ host: 'api.github.com', since: Date.now() - 42 * 60_000, retryAt: 0 }] });

  it('is a sign at the health dot, a notice in the health menu and a line on /m, all from one read', async () => {
    status = offline();
    const onOpenSettings = vi.fn();
    show(<><NetworkStatusChip /><NetworkSign /><NetworkMenuNotice onOpenSettings={onOpenSettings} /><NetworkLine /></>);
    expect(await screen.findByTestId('network-sign')).toHaveTextContent(/^Offline since/);
    const section = screen.getByRole('region', { name: 'Network' });
    expect(section).toHaveTextContent(/GitHub has not answered since .+\. Overdeck asks again by itself\./);
    expect(screen.getByTestId('network-line')).toHaveTextContent(/^Offline since/);
    expect(reads()).toBe(1);
    fireEvent.click(within(section).getByRole('button', { name: 'Network settings' }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('says the whole sentence on /m after a tap', async () => {
    status = { ...normal, dataMode: { setting: 'low', low: true, reason: 'set in the config' } };
    show(<NetworkLine />);
    const button = await screen.findByRole('button', { name: 'Low data: set in the config' });
    expect(screen.queryByText(/reads GitHub less often/)).toBeNull();
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/reads GitHub less often/)).toBeInTheDocument();
  });

  it('is absent on a normal link', async () => {
    const view = show(<><NetworkSign /><NetworkMenuNotice /><NetworkLine /></>);
    await waitFor(() => expect(reads()).toBe(1));
    expect(view.container).toBeEmptyDOMElement();
  });
});

describe('HeldStartBanner', () => {
  it('says that a start without a network goes on by itself', async () => {
    status = { ...heldStatus, held: { ...heldStatus.held!, reason: NO_NETWORK_REASON } };
    show(<HeldStartBanner />);
    expect(await screen.findByTestId('held-start-banner')).toHaveTextContent('Started without a network: 2 things did not start by themselves. That happens when a normal connection is there.');
  });

  it('says what was held, lists it, and one click resumes it', async () => {
    status = heldStatus;
    show(<HeldStartBanner />);
    expect(await screen.findByTestId('held-start-banner')).toHaveTextContent('Started in low-data mode (iPhone hotspot): 2 things did not start by themselves.');
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Work agent for PAN-12', 'Stack of PAN-3']);
    fireEvent.click(screen.getByRole('button', { name: 'Resume now' }));
    await waitFor(() => expect(screen.queryByTestId('held-start-banner')).toBeNull());
    expect(fetchMock).toHaveBeenCalledWith('/api/network/resume-held', expect.objectContaining({ method: 'POST' }));
    expect(toast.success).toHaveBeenCalledWith('Resuming 2 things');
  });

  it('is absent while nothing needed holding', async () => {
    status = { ...normal, held: { since: 1, reason: 'iPhone hotspot', items: [] } };
    const view = show(<HeldStartBanner />);
    await waitFor(() => expect(reads()).toBe(1));
    expect(view.container).toBeEmptyDOMElement();
  });

  it('goes away when somebody else resumed it, and stays after a failure', async () => {
    status = heldStatus;
    resumeAnswer = () => Response.json({ error: 'broken' }, { status: 500 });
    show(<HeldStartBanner />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume now' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not resume: broken'));
    expect(posts()).toBe(1);
    expect(screen.getByTestId('held-start-banner')).toBeInTheDocument();

    resumeAnswer = () => Response.json({ error: 'Nothing is held', code: 'nothing-held' }, { status: 409 });
    fireEvent.click(screen.getByRole('button', { name: 'Resume now' }));
    await waitFor(() => expect(screen.queryByTestId('held-start-banner')).toBeNull());
    expect(toast.info).toHaveBeenCalledWith('Nothing was waiting any more');
  });
});
