import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

import { DEFAULT_BROWSER_ELSEWHERE, DEFAULT_BROWSER_MACOS, DesktopPanel, OUTSIDE_DESKTOP_NOTE } from '../DesktopPanel';
import type { BrowserDesktopSettingsView } from '../browserSettingsApi';

// PAN-6050 WI-23 (D-20): Settings → Browser → Desktop app. fetch is stubbed.

const DESKTOP: BrowserDesktopSettingsView = { nativeRender: true, previewTunnel: true, previewTunnelLocked: false, previewTunnelReason: null, platform: 'linux' };

function mount(desktop: Partial<BrowserDesktopSettingsView> = {}) {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  let current = { ...DESKTOP, ...desktop };
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as { desktop?: Partial<BrowserDesktopSettingsView> }) : null;
    calls.push({ method, url: String(input), body });
    if (method === 'PUT') current = { ...current, ...body?.desktop };
    return new Response(JSON.stringify({ desktop: current }), { status: 200 });
  }) as unknown as typeof fetch;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <DesktopPanel />
    </QueryClientProvider>,
  );
  return calls;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('DesktopPanel', () => {
  it('saves Render tabs natively off through the settings route (ac1)', async () => {
    const calls = mount();
    const toggle = await screen.findByRole('switch', { name: 'Render tabs natively' });
    await waitFor(() => expect(toggle.getAttribute('aria-disabled')).toBe('false'));
    fireEvent.click(toggle);
    await waitFor(() => expect(calls).toContainEqual({ method: 'PUT', url: '/api/browser/settings', body: { desktop: { nativeRender: false } } }));
  });

  it('disables the tunnel toggle under a locked policy and shows its sentence (ac2)', async () => {
    mount({ previewTunnelLocked: true, previewTunnelReason: 'ACME turned off the preview tunnel on this machine.' });
    await screen.findByText('ACME turned off the preview tunnel on this machine.');
    const toggle = screen.getByRole('switch', { name: 'Preview tunnel' });
    expect(toggle.getAttribute('aria-disabled')).toBe('true');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });

  it('shows the macOS-only default browser sentence off macOS, and the steps on macOS (ac3)', async () => {
    mount({ platform: 'linux' });
    expect(await screen.findByText(DEFAULT_BROWSER_ELSEWHERE)).toBeTruthy();
  });

  it('shows the System Settings steps on macOS', async () => {
    mount({ platform: 'darwin' });
    expect(await screen.findByText(DEFAULT_BROWSER_MACOS)).toBeTruthy();
  });

  it('says the settings apply in the desktop app when shown outside it (ac4)', async () => {
    mount();
    expect(await screen.findByText(OUTSIDE_DESKTOP_NOTE)).toBeTruthy();
    expect(OUTSIDE_DESKTOP_NOTE).toBe('These settings apply when you use the Overdeck desktop app.');
  });

  it('hides that note in the desktop app', async () => {
    vi.stubGlobal('overdeckBridge', { isDesktopApp: () => true });
    mount();
    await screen.findByText(DEFAULT_BROWSER_ELSEWHERE);
    expect(screen.queryByText(OUTSIDE_DESKTOP_NOTE)).toBeNull();
  });
});
