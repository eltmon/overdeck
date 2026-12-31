import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SetupChecklistBanner } from './SetupChecklistBanner';

const { toastSuccess } = vi.hoisted(() => ({ toastSuccess: vi.fn() }));
vi.mock('sonner', () => ({
  toast: { success: toastSuccess, error: vi.fn() },
}));

// The jobs have their own tests; here none runs.
vi.mock('./home/useSetupInstalls', () => ({ useSetupInstalls: () => ({ targets: null, requestErrors: {}, install: installMock }) }));
const { installMock } = vi.hoisted(() => ({ installMock: vi.fn() }));

describe('SetupChecklistBanner', () => {
  const originalClipboard = navigator.clipboard;

  beforeEach(() => {
    installMock.mockClear();
    localStorage.clear();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard,
    });
  });

  it('copies server-generated setup diagnostics from the expanded checklist', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          platform: 'linux',
          allRequiredFound: false,
          checks: [{
            id: 'claude',
            name: 'Claude Code',
            required: true,
            purpose: 'Runs agents',
            found: false,
            version: null,
            install: { linux: 'install claude', mac: 'install claude', win: 'install claude' },
          }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ schemaVersion: 1, markdown: 'safe diagnostics' }),
      });
    vi.stubGlobal('fetch', fetchMock);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <SetupChecklistBanner />
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Show checklist' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy diagnostics' }));

    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('safe diagnostics'));
    expect(fetchMock).toHaveBeenLastCalledWith('/api/diagnostics/setup');
    expect(toastSuccess).toHaveBeenCalledWith('Diagnostics copied');
  });

  it.each(['linux', 'win32'])('gives each missing tool on %s one button and shows no command (PAN-8103, PAN-8132)', async (platform) => {
    const check = (id: string, name: string, required: boolean, command: string) =>
      ({ id, name, required, purpose: 'What it is for', found: false, version: null, install: { linux: command, mac: command, win: command } });
    const report = {
      platform, allRequiredFound: false,
      checks: [check('git', 'git', true, 'sudo apt install git'), check('herdr', 'Herdr', true, 'pan install'), check('gh', 'GitHub CLI', false, 'brew install gh'),
        check('docker', 'Docker', false, 'https://docs.docker.com')],
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => report }));
    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SetupChecklistBanner />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Show checklist' }));
    expect(screen.getByText(/missing required tools/)).toBeInTheDocument();
    for (const button of screen.getAllByRole('button', { name: /^(?:Install|Set up)$/ })) fireEvent.click(button);
    expect(installMock.mock.calls).toEqual([['tools'], ['herdr'], ['gh']]);
    expect(screen.getByRole('link', { name: "Open Docker's page" })).toHaveAttribute('href', 'https://docs.docker.com/get-docker/');
    expect(container.querySelector('code')).toBeNull();
    expect(container.textContent).not.toMatch(/\b(?:pan|brew|sudo)\b/);
  });

  it('is hidden on the Home tab but shown on other tabs (PAN-4282 D11)', async () => {
    const missingReport = {
      platform: 'linux',
      allRequiredFound: false,
      checks: [{
        id: 'tmux',
        name: 'tmux',
        required: true,
        purpose: 'Plain terminals',
        found: false,
        version: null,
        install: { linux: 'install tmux', mac: 'install tmux', win: 'install tmux' },
      }],
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => missingReport }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <SetupChecklistBanner activeTab="home" />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(queryClient.getQueryData(['prerequisites'])).toBeDefined());
    expect(screen.queryByText(/Finish setting up Overdeck/)).not.toBeInTheDocument();

    rerender(
      <QueryClientProvider client={queryClient}>
        <SetupChecklistBanner activeTab="command-deck" />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/Finish setting up Overdeck/)).toBeInTheDocument();
  });

  // PAN-6151: the server caches the catalog for five minutes; Re-check bypasses it.
  it('re-checks with refresh=1 and stores the fresh report', async () => {
    const tool = (found: boolean) => ({
      id: 'tmux', name: 'tmux', required: true, purpose: 'Plain terminals', found, version: found ? '3.4' : null,
      install: { linux: 'install tmux', mac: 'install tmux', win: 'install tmux' },
    });
    const missing = { platform: 'linux', allRequiredFound: false, checks: [tool(false), { ...tool(false), id: 'git', name: 'git' }] };
    const refreshed = { platform: 'linux', allRequiredFound: false, checks: [tool(true), { ...tool(false), id: 'git', name: 'git' }] };
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      json: async () => (url === '/api/prerequisites?refresh=1' ? refreshed : missing),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <SetupChecklistBanner />
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Show checklist' }));
    fireEvent.click(screen.getByRole('button', { name: 'Re-check' }));

    await waitFor(() => expect(queryClient.getQueryData(['prerequisites'])).toEqual(refreshed));
    expect(fetchMock).toHaveBeenCalledWith('/api/prerequisites?refresh=1');
  });
});
