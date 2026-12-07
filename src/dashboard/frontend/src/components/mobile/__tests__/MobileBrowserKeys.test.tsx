import type { BrowserStreamInput, BrowserTabSnapshot, BrowserViewerOutput } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useImperativeHandle } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserStreamViewProps } from '../../Stage/panes/browser/BrowserStreamView';
import { MobileBrowserKeys } from '../browser/MobileBrowserKeys';
import { MobileBrowserTab } from '../browser/MobileBrowserTab';

// PAN-6051 WI-13: the page-keys row, Paste and Hide keyboard.

const stream = vi.hoisted(() => ({ props: null as BrowserStreamViewProps | null, blurred: 0 }));

vi.mock('../../Stage/panes/browser/BrowserStreamView', () => ({
  BrowserStreamView: (props: BrowserStreamViewProps) => {
    stream.props = props;
    useImperativeHandle(props.ref, () => ({
      send: () => true,
      pageBoxToLocal: () => null,
      canvas: () => null,
      focusKeyboard: () => props.onKeyboardChange?.(true),
      blurKeyboard: () => {
        stream.blurred += 1;
        props.onKeyboardChange?.(false);
      },
    }));
    return <div data-testid="stream" />;
  },
}));

vi.mock('../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

function renderKeys() {
  const sent: BrowserStreamInput[] = [];
  const onHide = vi.fn();
  render(<MobileBrowserKeys send={(input) => (sent.push(input), true)} onHide={onHide} />);
  return { sent, onHide };
}

beforeEach(() => {
  stream.props = null;
  stream.blurred = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MobileBrowserKeys', () => {
  it('sends Ctrl+Tab as key down and up with modifiers 2, then clears the toggle', () => {
    const { sent } = renderKeys();
    fireEvent.click(screen.getByRole('button', { name: 'Ctrl' }));
    expect(screen.getByRole('button', { name: 'Ctrl' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Tab' }));
    expect(sent).toEqual([
      { type: 'key', action: 'down', key: 'Tab', code: 'Tab', keyCode: 9, modifiers: 2 },
      { type: 'key', action: 'up', key: 'Tab', code: 'Tab', keyCode: 9, modifiers: 2 },
    ]);
    expect(screen.getByRole('button', { name: 'Ctrl' })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Tab' }));
    expect(sent.at(-1)).toMatchObject({ modifiers: 0 });
  });

  it('sends Enter with keyCode 13 and its text', () => {
    const { sent } = renderKeys();
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    expect(sent).toEqual([
      { type: 'key', action: 'down', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0, text: '\r' },
      { type: 'key', action: 'up', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0 },
    ]);
  });

  it("pastes the phone clipboard's text", async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { readText: vi.fn().mockResolvedValue('abc') }, configurable: true });
    const { sent } = renderKeys();
    fireEvent.click(screen.getByRole('button', { name: 'Paste' }));
    await waitFor(() => expect(sent).toEqual([{ type: 'paste', text: 'abc' }]));
  });

  it('keeps focus where it is when a key is pressed', () => {
    renderKeys();
    const tab = screen.getByRole('button', { name: 'Tab' });
    expect(fireEvent.pointerDown(tab)).toBe(false);
  });

  it('Hide keyboard blurs the sentinel and the row goes away', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        String(input) === '/api/browser/tabs/t1'
          ? Response.json({
              tabId: 't1', owner: { kind: 'floating' }, profileId: 'default', executionHost: { kind: 'local' },
              navStatus: { _tag: 'Success', url: 'https://example.com/', title: 'Example' }, lifecycle: { _tag: 'Live' },
              canGoBack: false, canGoForward: false, viewport: { width: 390, height: 700 }, hidden: false, agent: null,
              createdAt: '2026-12-07T10:00:00.000Z', updatedAt: '2026-12-07T10:00:00.000Z',
            } satisfies Partial<BrowserTabSnapshot> as unknown as BrowserTabSnapshot)
          : new Response(null, { status: 404 }),
      ),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MobileBrowserTab tabId="t1" onBack={() => {}} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(stream.props).not.toBeNull());
    const control: Extract<BrowserViewerOutput, { type: 'control' }> = { type: 'control', canOperate: true, controller: 'you', agent: null, generation: 1, dialog: null };
    act(() => stream.props!.onControl?.(control));
    fireEvent.click(screen.getByRole('button', { name: 'Type on page' }));
    expect(await screen.findByRole('toolbar', { name: 'Page keys' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hide keyboard' }));
    expect(stream.blurred).toBe(1);
    expect(screen.queryByRole('toolbar', { name: 'Page keys' })).toBeNull();
  });
});
