import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EnginePanel } from '../EnginePanel';

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

const settings = {
  defaultProfileId: 'default', scope: 'shared', identity: 'standard', executable: null,
  searchEngine: 'duckduckgo', customSearchUrl: '', openLinksIn: 'overdeck', homePage: null,
  defaultZoom: 100, defaultAppearance: 'system', defaultViewport: { _tag: 'Fill' }, downloadsDir: '/home/user/Downloads', keepSessionCookies: true, offerToSavePasswords: true, passwordFillReauth: false,
};

function renderPanel(engine: Record<string, unknown>, writes: unknown[] = []) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (init?.method === 'PUT') {
      const body = JSON.parse(init.body as string);
      writes.push(body);
      return new Response(JSON.stringify({ ...settings, ...body }), { status: 200 });
    }
    if (path === '/api/browser/status') {
      return new Response(JSON.stringify({
        serverEpoch: 'epoch', engine, warnings: [], tabs: { total: 3, live: 2, maxTabs: 32 },
        memorySaver: { enabled: true, idleHours: 2 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify(settings), { status: 200 });
  }));
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><EnginePanel /></QueryClientProvider>);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('EnginePanel (PAN-6039 WI-40)', () => {
  // PAN-6336: Overdeck installs the engine itself; Settings shows a button, never a command.
  it('shows Install browser engine and no setup command when the engine is missing', async () => {
    renderPanel({ ok: false, reason: 'engine_not_installed', message: 'Missing', fixCommand: null });

    expect(await screen.findByText('The browser engine is not installed on this machine.')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Install browser engine' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
    expect(document.body.textContent).not.toContain('pan browser setup');
    expect(screen.getByText('3 of 32')).toBeInTheDocument();
  });

  it('shows the version of a ready engine', async () => {
    renderPanel({ ok: true, provider: 'bundled', executablePath: '/engine', version: '153.0', running: false, sandbox: true });

    expect(await screen.findByText(/Chromium 153\.0/)).toBeInTheDocument();
    expect(screen.getByText('Leave empty to use the browser engine Overdeck installs.')).toBeInTheDocument();
  });

  it("shows the server's message for an engine failure no install fixes", async () => {
    renderPanel({ ok: false, reason: 'sandbox_blocked', message: 'This host blocks the sandbox.', fixCommand: 'sudo pan browser setup' });

    expect(await screen.findByText('This host blocks the sandbox.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install browser engine' })).toBeNull();
  });

  it('autosaves an executable override', async () => {
    const writes: unknown[] = [];
    renderPanel({ ok: true, provider: 'bundled', executablePath: '/engine', version: '153', running: false, sandbox: true }, writes);
    const input = await screen.findByRole('textbox', { name: 'Executable override' });
    await waitFor(() => expect(input).not.toBeDisabled());
    fireEvent.change(input, { target: { value: '/opt/chromium' } });
    fireEvent.blur(input);
    await waitFor(() => expect(writes).toEqual([{ executable: '/opt/chromium' }]));
  });
});
