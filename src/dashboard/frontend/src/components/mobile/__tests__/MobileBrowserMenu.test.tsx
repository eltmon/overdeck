import type { BrowserStreamInput, BrowserTabSnapshot, BrowserViewerOutput } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useImperativeHandle } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useConnectionState } from '../../../lib/connectionState';
import type { BrowserStreamViewProps } from '../../Stage/panes/browser/BrowserStreamView';
import { DESKTOP_SITE_KEY } from '../browser/desktopSite';
import { MobileBrowserTab } from '../browser/MobileBrowserTab';
import { PhoneCapabilitiesContext, type PhoneCapabilities } from '../phoneCapabilities';

// PAN-6051 WI-10: the phone viewer's More menu.

const stream = vi.hoisted(() => ({ props: null as BrowserStreamViewProps | null, sent: [] as BrowserStreamInput[] }));

vi.mock('../../Stage/panes/browser/BrowserStreamView', () => ({
  BrowserStreamView: (props: BrowserStreamViewProps) => {
    stream.props = props;
    useImperativeHandle(props.ref, () => ({
      send: (input: BrowserStreamInput) => (stream.sent.push(input), true),
      pageBoxToLocal: () => null,
      canvas: () => null,
      focusKeyboard: () => {},
      blurKeyboard: () => {},
    }));
    return <div data-testid="stream" />;
  },
}));

vi.mock('../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

const snapshot = (url: string): BrowserTabSnapshot => ({
  tabId: 't1',
  owner: { kind: 'conversation', name: 'fix-login' },
  profileId: 'default',
  executionHost: { kind: 'local' },
  navStatus: { _tag: 'Success', url, title: 'Page' },
  lifecycle: { _tag: 'Live' } as BrowserTabSnapshot['lifecycle'],
  canGoBack: false,
  canGoForward: false,
  viewport: { width: 390, height: 700 },
  hidden: false,
  agent: null,
  createdAt: '2026-12-07T10:00:00.000Z',
  updatedAt: '2026-12-07T10:00:00.000Z',
});

function renderViewer(url: string, capabilities: PhoneCapabilities = { machineLabel: 'workstation' }) {
  const calls: Array<{ url: string; method: string }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input);
      calls.push({ url: target, method: init?.method ?? 'GET' });
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      if (target === '/api/browser/tabs/t1') return Response.json(snapshot(url));
      if (target === '/api/browser/settings') return Response.json({ defaultProfileId: 'default', searchEngine: 'duckduckgo', customSearchUrl: '' });
      return new Response(null, { status: 404 });
    }),
  );
  const onBack = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <PhoneCapabilitiesContext.Provider value={capabilities}>
        <MobileBrowserTab tabId="t1" onBack={onBack} />
      </PhoneCapabilitiesContext.Provider>
    </QueryClientProvider>,
  );
  return { calls, onBack };
}

const control: Extract<BrowserViewerOutput, { type: 'control' }> = { type: 'control', canOperate: true, controller: 'you', agent: null, generation: 1, dialog: null };

async function openMenu() {
  await waitFor(() => expect(stream.props).not.toBeNull());
  act(() => stream.props!.onControl?.(control));
  await screen.findByRole('button', { name: /^Address: / });
  fireEvent.click(screen.getByRole('button', { name: 'More' }));
  return screen.getByRole('menu', { name: 'Browser tab' });
}

beforeEach(() => {
  stream.props = null;
  stream.sent = [];
  localStorage.clear();
  useConnectionState.setState({ serverReachable: true, streamLive: true, restarting: false, sessionAuthFailed: false });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MobileBrowserMenu', () => {
  it('turns Desktop site on: stores it and sizes the next controller resize 1280 px wide', async () => {
    renderViewer('https://example.com/');
    await openMenu();
    expect(stream.props!.resizeFor).toBeUndefined();
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /Desktop site/ }));
    expect(localStorage.getItem(DESKTOP_SITE_KEY)).toBe('1');
    expect(stream.props!.resizeFor?.({ width: 390, height: 780 })).toEqual({ width: 1280, height: 2560 });
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /Desktop site/ }));
    expect(localStorage.getItem(DESKTOP_SITE_KEY)).toBeNull();
    expect(stream.props!.resizeFor).toBeUndefined();
  });

  it('copies the tab URL', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderViewer('https://example.com/a');
    await openMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(writeText).toHaveBeenCalledWith('https://example.com/a');
    expect(await screen.findByText('Link copied.')).toBeInTheDocument();
  });

  it("explains that the phone's browser cannot reach a loopback page instead of opening it", async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    renderViewer('http://localhost:5173/', { machineLabel: 'workstation', openExternal });
    await openMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Open in system browser' }));
    expect(screen.getByText("Your phone's browser cannot reach workstation's localhost. Use Open on this device.")).toBeInTheDocument();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('opens a public page in the system browser', async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    renderViewer('https://example.com/', { machineLabel: 'workstation', openExternal });
    await openMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Open in system browser' }));
    expect(openExternal).toHaveBeenCalledWith('https://example.com/');
  });

  it('closes the tab and returns to the list', async () => {
    const { calls, onBack } = renderViewer('https://example.com/');
    await openMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Close tab' }));
    await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1));
    expect(calls).toContainEqual({ url: '/api/browser/tabs/t1', method: 'DELETE' });
  });

  it('releases control', async () => {
    renderViewer('https://example.com/');
    await openMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Release control' }));
    expect(stream.sent).toContainEqual({ type: 'releaseControl' });
  });
});
