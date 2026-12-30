import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react';

import { APPEARANCE_KEY } from '../../../lib/appearance';
import { PUSH_STATUS_QUERY_KEY, type PushStatus } from '../../push/pushApi';
import { HINTS_DISMISSED_KEY, MobileHintsBanner, MobileSettingsSheet, useInstallPrompt } from '../MobileChrome';

function renderWithQuery(ui: ReactNode, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

function subscribedStatus(thisDevice: boolean): PushStatus {
  return {
    enabled: true,
    events: [],
    includePreview: false,
    webpush: {
      subscriptions: [{ id: 's1', label: 'iPhone', host: 'desk', createdAt: '2026-11-01T00:00:00.000Z', lastSuccessAt: null, failureCount: 0, thisDevice }],
    },
    ntfy: { state: 'off' },
    native: { phones: 0, directoryOnline: false },
    stats: { sent: 0, dropped: 0, rateLimited: 0, lastError: null },
  };
}

/** Mirrors MobileApp: the prompt hook lives from the first render, the sheet opens later. */
function SheetHarness({ onClose }: { onClose?: () => void }) {
  const prompt = useInstallPrompt();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open settings
      </button>
      <MobileSettingsSheet
        open={open}
        prompt={prompt}
        onClose={() => {
          onClose?.();
          setOpen(false);
        }}
      />
    </>
  );
}

const STATIC_PROMPT = { installEvent: null, install: () => {}, standalone: false, iosSafari: false };

describe('MobileSettingsSheet (PAN-5208)', () => {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL) => Response.json({ version: '0.102.0' }));

  beforeEach(() => {
    localStorage.clear();
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("ends with the machine's version and a changelog link, reading the version once (PAN-7787)", async () => {
    renderWithQuery(<SheetHarness />);
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));

    const link = await screen.findByRole('link', { name: 'Version 0.102.0, open the changelog' });
    expect(link).toHaveTextContent('Changelog');
    expect(link).toHaveAttribute('href', 'https://docs.overdeck.ai/changelog#v0-102-0');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveClass('min-h-touch');
    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    expect(dialog.lastElementChild).toContainElement(link);
    expect(dialog.lastElementChild).toHaveTextContent('Overdeck v0.102.0');
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === '/api/version')).toHaveLength(1);
  });

  it('ac1: renders a Settings dialog with Appearance, Install and Notifications', () => {
    renderWithQuery(<MobileSettingsSheet open onClose={() => {}} prompt={STATIC_PROMPT} />);
    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(screen.getByRole('radiogroup', { name: 'Appearance' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Install' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Notifications' })).toBeInTheDocument();
  });

  it('renders nothing when closed', () => {
    renderWithQuery(<MobileSettingsSheet open={false} onClose={() => {}} prompt={STATIC_PROMPT} />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('ac2: choosing Light stores it; Escape and Close each call onClose once', () => {
    const onClose = vi.fn();
    renderWithQuery(<MobileSettingsSheet open onClose={onClose} prompt={STATIC_PROMPT} />);

    fireEvent.click(screen.getByRole('radio', { name: /Light/ }));
    expect(localStorage.getItem(APPEARANCE_KEY)).toBe('light');
    expect(screen.getByRole('radio', { name: /Light/ }).getAttribute('aria-checked')).toBe('true');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Close', exact: true }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('ac3: an install event dispatched before the sheet opens shows Install app in it', () => {
    renderWithQuery(<SheetHarness />);
    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt: vi.fn(async () => {}) });
    act(() => {
      window.dispatchEvent(event);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));
    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    const install = screen.getByRole('button', { name: 'Install app' });
    expect(dialog.contains(install)).toBe(true);
    act(() => install.click());
    expect(event.prompt).toHaveBeenCalledTimes(1);
  });

  it('moves focus into the sheet, keeps Tab inside it and restores it on close', async () => {
    renderWithQuery(<SheetHarness />);
    const opener = screen.getByRole('button', { name: 'Open settings' });
    opener.focus();
    fireEvent.click(opener);

    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    const close = screen.getByRole('button', { name: 'Close', exact: true });
    expect(document.activeElement).toBe(close);
    await screen.findByRole('link', { name: 'Version 0.102.0, open the changelog' });

    const focusable = [...dialog.querySelectorAll<HTMLElement>('button:not([disabled]), [href]')];
    const last = focusable[focusable.length - 1];
    // PAN-7787: the changelog link is the sheet's last stop.
    expect(last).toBe(screen.getByRole('link', { name: 'Version 0.102.0, open the changelog' }));
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement).toBe(focusable[0]);

    fireEvent.click(close);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(opener);
  });

  it('says Installed when running as a Home Screen app', () => {
    renderWithQuery(<MobileSettingsSheet open onClose={() => {}} prompt={{ ...STATIC_PROMPT, standalone: true }} />);
    expect(screen.getByText('Installed')).toBeInTheDocument();
  });
});

describe('MobileHintsBanner (PAN-5208)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows by default with the install control', () => {
    const prompt = { ...STATIC_PROMPT, installEvent: Object.assign(new Event('beforeinstallprompt'), { prompt: vi.fn(async () => {}) }) };
    renderWithQuery(<MobileHintsBanner prompt={prompt} />);
    const region = screen.getByRole('region', { name: 'Setup hints' });
    expect(within(region).getByRole('button', { name: 'Install app' })).toBeInTheDocument();
  });

  it('ac2: Dismiss removes it and remembers; a stored dismissal renders nothing', () => {
    const first = renderWithQuery(<MobileHintsBanner prompt={STATIC_PROMPT} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss', exact: true }));
    expect(screen.queryByRole('region', { name: 'Setup hints' })).not.toBeInTheDocument();
    expect(localStorage.getItem(HINTS_DISMISSED_KEY)).toBe('1');
    first.unmount();

    renderWithQuery(<MobileHintsBanner prompt={STATIC_PROMPT} />);
    expect(screen.queryByRole('region', { name: 'Setup hints' })).not.toBeInTheDocument();
  });

  it('ac3: hides on a Home Screen app that already has push on this device', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(PUSH_STATUS_QUERY_KEY, subscribedStatus(true));
    renderWithQuery(<MobileHintsBanner prompt={{ ...STATIC_PROMPT, standalone: true }} />, client);
    expect(screen.queryByRole('region', { name: 'Setup hints' })).not.toBeInTheDocument();
  });

  it('still shows on a Home Screen app whose push is on another device only', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(PUSH_STATUS_QUERY_KEY, subscribedStatus(false));
    renderWithQuery(<MobileHintsBanner prompt={{ ...STATIC_PROMPT, standalone: true }} />, client);
    expect(screen.getByRole('region', { name: 'Setup hints' })).toBeInTheDocument();
  });

  it('ac4: shows when localStorage.getItem throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    renderWithQuery(<MobileHintsBanner prompt={STATIC_PROMPT} />);
    expect(screen.getByRole('region', { name: 'Setup hints' })).toBeInTheDocument();
  });
});
