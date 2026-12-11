import type { BrowserStreamInput, BrowserTabSnapshot, BrowserViewerOutput } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useImperativeHandle } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserStreamViewProps } from '../../Stage/panes/browser/BrowserStreamView';
import { MobileBrowserFloat } from '../browser/MobileBrowserFloat';
import { useMobileBrowserFloat } from '../browser/mobileBrowserFloatStore';
import { MobileBrowserTab } from '../browser/MobileBrowserTab';
import { mobileBrowserPath, navigateMobilePath } from '../mobileNavigation';

// PAN-6051 WI-11 (D-8): picture in picture and the phone's mini player.

const toast = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast }));

const stream = vi.hoisted(() => ({ props: [] as BrowserStreamViewProps[] }));
vi.mock('../../Stage/panes/browser/BrowserStreamView', () => ({
  BrowserStreamView: (props: BrowserStreamViewProps) => {
    stream.props.push(props);
    useImperativeHandle(props.ref, () => ({
      send: (_input: BrowserStreamInput) => true,
      pageBoxToLocal: () => null,
      canvas: () => document.createElement('canvas'),
      focusKeyboard: () => {},
      blurKeyboard: () => {},
    }));
    return <canvas data-testid={`stream-${props.tabId}`} />;
  },
}));

vi.mock('../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

beforeEach(() => {
  stream.props = [];
  toast.mockClear();
  act(() => useMobileBrowserFloat.getState().close());
  window.history.pushState({}, '', '/m/browser');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const openTab = (tabId: string) => navigateMobilePath(mobileBrowserPath(tabId));

describe('MobileBrowserFloat', () => {
  it('floats the tab over the other screens and hides while that tab is open full screen', () => {
    const { rerender } = render(<MobileBrowserFloat openTabId={null} onOpen={openTab} />);
    expect(screen.queryByTestId('stream-t1')).toBeNull();
    act(() => useMobileBrowserFloat.getState().float('t1'));
    expect(screen.getByTestId('stream-t1')).toBeInTheDocument();
    // A preview only: the float never resizes the page to its own box.
    expect(stream.props.at(-1)?.sendsResize).toBe(false);
    rerender(<MobileBrowserFloat openTabId="t1" onOpen={openTab} />);
    expect(screen.queryByTestId('stream-t1')).toBeNull();
  });

  it('opens the tab on a tap and never sends page input from the float', () => {
    act(() => useMobileBrowserFloat.getState().float('t1'));
    render(<MobileBrowserFloat openTabId={null} onOpen={openTab} />);
    const layer = screen.getByRole('button', { name: 'Open the floating tab' });
    fireEvent.pointerDown(layer, { clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(layer, { clientX: 10, clientY: 10, pointerId: 1 });
    expect(`${window.location.pathname}${window.location.search}`).toBe('/m/browser?tab=t1');
  });

  it('moves on a drag instead of opening', () => {
    act(() => useMobileBrowserFloat.getState().float('t1'));
    render(<MobileBrowserFloat openTabId={null} onOpen={openTab} />);
    const layer = screen.getByRole('button', { name: 'Open the floating tab' });
    fireEvent.pointerDown(layer, { clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(layer, { clientX: 60, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(layer, { clientX: 60, clientY: 10, pointerId: 1 });
    expect(window.location.search).toBe('');
  });

  it('closes', () => {
    act(() => useMobileBrowserFloat.getState().float('t1'));
    render(<MobileBrowserFloat openTabId={null} onOpen={openTab} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close floating tab' }));
    expect(screen.queryByTestId('stream-t1')).toBeNull();
    expect(useMobileBrowserFloat.getState().tabId).toBeNull();
  });
});

describe('the viewer menu', () => {
  const snapshot = {
    tabId: 't1', owner: { kind: 'floating' }, profileId: 'default', executionHost: { kind: 'local' },
    navStatus: { _tag: 'Success', url: 'https://example.com/', title: 'Example' }, lifecycle: { _tag: 'Live' },
    canGoBack: false, canGoForward: false, viewport: { width: 390, height: 700 }, hidden: false, agent: null,
    createdAt: '2026-12-07T10:00:00.000Z', updatedAt: '2026-12-07T10:00:00.000Z',
  } as unknown as BrowserTabSnapshot;

  async function openMenu() {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (String(input) === '/api/browser/tabs/t1' ? Response.json(snapshot) : new Response(null, { status: 404 }))));
    const onBack = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MobileBrowserTab tabId="t1" onBack={onBack} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(stream.props.length).toBeGreaterThan(0));
    const control: Extract<BrowserViewerOutput, { type: 'control' }> = { type: 'control', canOperate: true, controller: 'you', agent: null, generation: 1, dialog: null };
    act(() => stream.props.at(-1)!.onControl?.(control));
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    return onBack;
  }

  it('says picture in picture is not available where the WebView has none', async () => {
    Object.defineProperty(document, 'pictureInPictureEnabled', { value: false, configurable: true });
    await openMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Picture in picture' }));
    expect(toast).toHaveBeenCalledWith('Picture in picture is not available in this browser');
    expect(await screen.findByText('Picture in picture is not available in this browser')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Picture in picture' })).toBeInTheDocument();
  });

  it('floats the tab and leaves the viewer', async () => {
    const onBack = await openMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Float' }));
    expect(useMobileBrowserFloat.getState().tabId).toBe('t1');
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
