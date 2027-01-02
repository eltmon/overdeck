import type { BrowserStreamInput, BrowserTabSnapshot, BrowserViewerOutput } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useImperativeHandle } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useConnectionState } from '../../../lib/connectionState';
import type { BrowserStreamViewProps } from '../../Stage/panes/browser/BrowserStreamView';
import { MobileBrowserTab, PHONE_MAX_FRAME } from '../browser/MobileBrowserTab';
import { PhoneCapabilitiesContext } from '../phoneCapabilities';

// PAN-6051 WI-9: the phone tab viewer.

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

const snapshot = (navStatus: BrowserTabSnapshot['navStatus']): BrowserTabSnapshot => ({
  tabId: 't1',
  owner: { kind: 'conversation', name: 'fix-login' },
  profileId: 'default',
  executionHost: { kind: 'local' },
  navStatus,
  lifecycle: { _tag: 'Live' } as BrowserTabSnapshot['lifecycle'],
  canGoBack: true,
  canGoForward: false,
  viewport: { width: 390, height: 700 },
  hidden: false,
  agent: null,
  createdAt: '2026-12-07T10:00:00.000Z',
  updatedAt: '2026-12-07T10:00:00.000Z',
});

const SETTINGS = { defaultProfileId: 'default', searchEngine: 'duckduckgo', customSearchUrl: '' };

function renderTab() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/browser/settings') return new Response(JSON.stringify(SETTINGS), { status: 200 });
      if (url === '/api/browser/tabs/t1') return new Response(JSON.stringify(snapshot({ _tag: 'Success', url: 'http://localhost:5173/', title: 'App' })), { status: 200 });
      return new Response('{}', { status: 404 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onBack = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <PhoneCapabilitiesContext.Provider value={{ machineLabel: 'workstation' }}>
        <MobileBrowserTab tabId="t1" onBack={onBack} />
      </PhoneCapabilitiesContext.Provider>
    </QueryClientProvider>,
  );
  return { onBack };
}

const youControl: BrowserViewerOutput = { type: 'control', canOperate: true, controller: 'you', agent: null, generation: 1, dialog: null };

beforeEach(() => {
  stream.props = null;
  stream.sent = [];
  useConnectionState.setState({ serverReachable: true, streamLive: true, restarting: false, sessionAuthFailed: false });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MobileBrowserTab', () => {
  it('streams the routed tab at quality 50 and names the machine it shows', async () => {
    renderTab();
    await waitFor(() => expect(stream.props).not.toBeNull());
    expect(stream.props!.tabId).toBe('t1');
    expect(stream.props!.quality).toBe(50);
    expect(stream.props!.maxFrameSize).toEqual(PHONE_MAX_FRAME);
    expect(stream.props!.isLinkLive?.()).toBe(true);
    expect(screen.getByTestId('mobile-browser-machine')).toHaveTextContent('Showing on workstation');
  });

  it('says the machine is offline and reports the link down while the connection is unreachable', async () => {
    renderTab();
    await waitFor(() => expect(stream.props).not.toBeNull());
    act(() => useConnectionState.setState({ serverReachable: false }));
    expect(stream.props!.isLinkLive?.()).toBe(false);
    expect(screen.getByTestId('mobile-browser-machine')).toHaveTextContent('workstation is offline. The page comes back when it reconnects.');
  });

  it('navigates through the stream with the resolved address', async () => {
    renderTab();
    await waitFor(() => expect(stream.props).not.toBeNull());
    act(() => stream.props!.onControl?.(youControl as Extract<BrowserViewerOutput, { type: 'control' }>));
    fireEvent.click(await screen.findByRole('button', { name: /^Address: / }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Address' }), { target: { value: 'example.org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Go' }));
    expect(stream.sent).toContainEqual({ type: 'navigate', url: 'https://example.org/' });
    fireEvent.click(screen.getByRole('button', { name: /^Address: / }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Address' }), { target: { value: 'two words' } });
    fireEvent.click(screen.getByRole('button', { name: 'Go' }));
    await waitFor(() => expect(stream.sent.at(-1)).toEqual({ type: 'navigate', url: 'https://duckduckgo.com/?q=two%20words' }));
  });

  it('shows a failed navigation with Retry, which reloads the page', async () => {
    renderTab();
    await waitFor(() => expect(stream.props).not.toBeNull());
    act(() => {
      stream.props!.onOutput?.({ type: 'tab', snapshot: snapshot({ _tag: 'LoadFailed', url: 'http://localhost:5173/', title: '', code: -102, description: 'net::ERR_CONNECTION_REFUSED' }) });
    });
    const retry = await screen.findByRole('button', { name: /Retry/ });
    expect(screen.getByText(/ERR_CONNECTION_REFUSED/)).toBeInTheDocument();
    fireEvent.click(retry);
    expect(stream.sent).toContainEqual({ type: 'reload' });
  });

  it('returns to the list from the header', async () => {
    const { onBack } = renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Back to tabs' }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
