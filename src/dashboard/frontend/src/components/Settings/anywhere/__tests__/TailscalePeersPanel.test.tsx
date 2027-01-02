import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { useAnywhereDialogStore } from '../anywhereDialogStore';
import { TailscalePeersPanel } from '../TailscalePeersPanel';
import type { TailnetPeer } from '../tailscaleApi';

function jsonResponse(status: number, body: unknown): Response {
  return { status, ok: status >= 200 && status < 300, json: () => Promise.resolve(body) } as Response;
}

const LAPTOP: TailnetPeer = {
  hostName: 'mbp',
  dnsName: 'mbp.tailnet.ts.net',
  os: 'macOS',
  online: true,
  overdeck: { environmentId: 'env-laptop', label: 'laptop', serverVersion: '0.72.0', url: 'https://mbp.tailnet.ts.net' },
};
const PHONE: TailnetPeer = { hostName: 'phone', dnsName: 'phone.tailnet.ts.net', os: 'iOS', online: true, overdeck: null };
const PRINTER: TailnetPeer = { hostName: 'printer', dnsName: null, os: 'linux', online: true, overdeck: null };

let fetchMock: ReturnType<typeof vi.fn>;
let machines: () => Promise<Response>;
const peerReads = () => fetchMock.mock.calls.filter(([url]) => String(url) === '/api/tailscale/peers');

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><TailscalePeersPanel /></QueryClientProvider>);
}

beforeEach(() => {
  useAnywhereDialogStore.getState().close();
  machines = () => Promise.resolve(jsonResponse(200, { links: [], inbound: [] }));
  fetchMock = vi.fn((input: string | URL | Request) => {
    if (input.toString() === '/api/tailscale/peers') return Promise.resolve(jsonResponse(200, { peers: [LAPTOP, PHONE, PRINTER] }));
    if (input.toString() === '/api/machines') return machines();
    return Promise.resolve(jsonResponse(404, { error: 'not found' }));
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('TailscalePeersPanel (PAN-1254)', () => {
  it('lists Overdeck peers with their URL and counts the other devices', async () => {
    renderPanel();
    expect(await screen.findByText('laptop')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'https://mbp.tailnet.ts.net' })).toHaveAttribute('href', 'https://mbp.tailnet.ts.net');
    expect(screen.getByText('2 other tailnet devices do not run Overdeck')).toBeInTheDocument();
    expect(screen.queryByText(/Linking machines arrives/)).toBeNull();
  });

  it('offers Link for a computer without a link, and opens the dialog for it (PAN-8471)', async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Link laptop' }));
    expect(useAnywhereDialogStore.getState()).toMatchObject({
      dialog: 'link-machine', agentRequestId: null, peer: { label: 'laptop', url: 'https://mbp.tailnet.ts.net' },
    });
    expect(screen.queryByText('Linked')).toBeNull();
  });

  it('says Linked for a computer that has a link, and keeps its address', async () => {
    machines = () => Promise.resolve(jsonResponse(200, { links: [{ environmentId: 'env-laptop' }], inbound: [] }));
    renderPanel();
    expect(await screen.findByText('Linked')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Link/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'https://mbp.tailnet.ts.net' })).toBeInTheDocument();
  });

  it('shows neither while the links load, and Link when they cannot be read', async () => {
    let answer: (response: Response) => void = () => {};
    machines = () => new Promise((resolve) => { answer = resolve; });
    renderPanel();
    await screen.findByText('laptop');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/machines'));
    expect(screen.queryByText('Linked')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Link/ })).toBeNull();
    answer(jsonResponse(500, { error: 'links.json is unreadable' }));
    expect(await screen.findByRole('button', { name: 'Link laptop' })).toBeInTheDocument();
  });

  it('fetches on mount and Refresh only, never on a timer', async () => {
    vi.useFakeTimers();
    renderPanel();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('laptop')).toBeInTheDocument();
    expect(peerReads()).toHaveLength(1);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(peerReads()).toHaveLength(2);

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(peerReads()).toHaveLength(2);
  });
});
