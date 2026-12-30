import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RELAY_ADDON_REQUIRED_MESSAGE } from '@overdeck/contracts';

import type { McpRelayStatus } from '../anywhereApi';
import { PublicMcpRelayPanel } from '../PublicMcpRelayPanel';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const HOST = 'abcdefghijk2.mcp.overdeck.ai';
const URL_ = `https://${HOST}/mcp`;
const CT_WARNING = 'A certificate for this hostname that this machine did not request appeared in a public Certificate Transparency log. Turn the relay off and report it.';

let state: McpRelayStatus;
let plan: string | null;
let putAnswer: { status: number; body: unknown } | null;
let fetchMock: ReturnType<typeof vi.fn>;
let account: { manageUrl: string | null; relayIncluded: boolean | null } | null;

function jsonResponse(status: number, body: unknown): Response {
  return { status, ok: status >= 200 && status < 300, json: () => Promise.resolve(body) } as Response;
}

function off(): McpRelayStatus {
  return {
    enabled: false, hostname: null, url: null, state: 'off', error: null,
    certificateExpiresAt: null, certificateRetryAt: null, ctAlert: null,
    shared: false, sharedAvailable: false, sharedUrl: 'https://mcp.overdeck.ai/mcp', sharedAutoApprove: null,
  };
}

function renderPanel() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <PublicMcpRelayPanel />
    </QueryClientProvider>,
  );
}

describe('PublicMcpRelayPanel (PAN-5494)', () => {
  beforeEach(() => {
    state = off();
    putAnswer = null;
    account = null;
    plan = 'tester';
    fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/account') return Promise.resolve(jsonResponse(200, { signedIn: true, plan, ...account }));
      if (url === '/api/mcp/relay' && !init?.method) return Promise.resolve(jsonResponse(200, state));
      if (url === '/api/mcp/relay' && init?.method === 'PUT') {
        if (putAnswer) return Promise.resolve(jsonResponse(putAnswer.status, putAnswer.body));
        const patch = JSON.parse(init.body as string) as { enabled?: boolean; shared?: boolean };
        if (patch.shared !== undefined) {
          state = { ...state, shared: patch.shared };
          return Promise.resolve(jsonResponse(200, state));
        }
        state = { ...state, enabled: true, hostname: HOST, url: URL_, state: 'online' };
        return Promise.resolve(jsonResponse(200, state));
      }
      return Promise.resolve(jsonResponse(404, { error: 'not found' }));
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the off line and no URL while off', async () => {
    renderPanel();
    expect(await screen.findByText('Off. The relay sends nothing to this machine.')).toBeInTheDocument();
    expect(screen.queryByText('Public URL:')).toBeNull();
    expect(screen.getByText(/TLS ends on this machine/)).toBeInTheDocument();
    expect(
      screen.getByText(/At this machine's own address overdeck\.ai forwards the encrypted connection and cannot read MCP traffic/),
    ).toBeInTheDocument();
  });

  it('sends PUT /api/mcp/relay with {"enabled":true} when the switch is clicked', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(await screen.findByRole('switch'));
    await waitFor(() => {
      const put = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PUT');
      expect(put?.[0]).toBe('/api/mcp/relay');
      expect((put?.[1] as RequestInit).body).toBe('{"enabled":true}');
    });
    expect(await screen.findByText('Online.')).toBeInTheDocument();
  });

  it('links the plans only while the plan has no relay (PAN-8156)', async () => {
    account = { manageUrl: 'https://account.overdeck.ai/account', relayIncluded: false };
    const { unmount } = renderPanel();
    expect(await screen.findByRole('link', { name: 'See the add-on' })).toHaveAttribute('href', 'https://account.overdeck.ai/account#plans');
    unmount();
    for (const other of [{ manageUrl: 'https://account.overdeck.ai/account', relayIncluded: true }, { manageUrl: null, relayIncluded: null }]) {
      account = other;
      const view = renderPanel();
      await screen.findByRole('switch');
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/account'));
      await act(async () => {}); // the answer is rendered
      expect(screen.queryByRole('link', { name: 'See the add-on' })).toBeNull();
      view.unmount();
      fetchMock.mockClear();
    }
  });

  it('on the free account the switch cannot be turned on, and the text names Tailscale Funnel (PAN-8155)', async () => {
    plan = 'free';
    const user = userEvent.setup();
    renderPanel();
    expect(await screen.findByText('Not included in the free account. Use Public MCP with Tailscale Funnel instead.')).toBeInTheDocument();
    expect(screen.getByRole('switch')).toHaveAttribute('aria-disabled', 'true');
    await user.click(screen.getByRole('switch'));
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')).toBe(false);
  });

  it('on the free account a relay that is on can be switched off (PAN-8155)', async () => {
    plan = 'free';
    state = { ...off(), enabled: true, hostname: HOST, url: URL_, state: 'online' };
    const user = userEvent.setup();
    renderPanel();
    await screen.findByText('Online.');
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => input === '/api/account')).toBe(true));
    expect(screen.queryByText(/Not included in the free account/)).toBeNull();
    await user.click(screen.getByRole('switch'));
    await waitFor(() => {
      const put = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PUT');
      expect((put?.[1] as RequestInit).body).toBe('{"enabled":false}');
    });
  });

  it('keeps a refusal message on screen and leaves the switch off', async () => {
    putAnswer = { status: 403, body: { error: 'relay_addon_required', message: RELAY_ADDON_REQUIRED_MESSAGE } };
    const user = userEvent.setup();
    renderPanel();
    await user.click(await screen.findByRole('switch'));
    expect(await screen.findByRole('alert')).toHaveTextContent(RELAY_ADDON_REQUIRED_MESSAGE);
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('Off. The relay sends nothing to this machine.')).toBeInTheDocument();
  });

  it('shows the error code when a refusal carries no message', async () => {
    putAnswer = { status: 500, body: { error: 'config_write_failed' } };
    const user = userEvent.setup();
    renderPanel();
    await user.click(await screen.findByRole('switch'));
    expect(await screen.findByRole('alert')).toHaveTextContent('config_write_failed');
  });

  it('shows Online., the URL and the certificate expiry while online', async () => {
    state = { ...off(), enabled: true, hostname: HOST, url: URL_, state: 'online', certificateExpiresAt: '2027-03-01T12:00:00.000Z' };
    renderPanel();
    expect(await screen.findByText('Online.')).toBeInTheDocument();
    expect(screen.getByText(URL_)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy relay MCP URL' })).toBeInTheDocument();
    expect(screen.getByText(/^Certificate expires /)).toBeInTheDocument();
  });

  it('shows the last certificate failure and the next attempt', async () => {
    state = {
      ...off(), enabled: true, hostname: HOST, url: URL_, state: 'certificate',
      error: 'The certificate authority refused the order.', certificateRetryAt: '2026-12-03T14:00:00.000Z',
    };
    renderPanel();
    expect(await screen.findByText(`Connected. Getting a certificate for ${HOST}…`)).toBeInTheDocument();
    expect(screen.getByText('Last attempt failed: The certificate authority refused the order.')).toBeInTheDocument();
    expect(screen.getByText(/^Next attempt: /)).toBeInTheDocument();
  });

  it('shows connecting and error states', async () => {
    state = { ...off(), enabled: true, hostname: HOST, url: URL_, state: 'error', error: 'Sign in to overdeck.ai again.' };
    const { unmount } = renderPanel();
    expect(await screen.findByText('Sign in to overdeck.ai again.')).toBeInTheDocument();
    unmount();
    state = { ...state, state: 'connecting', error: null };
    renderPanel();
    expect(await screen.findByText('Connecting to the overdeck.ai relay…')).toBeInTheDocument();
  });

  it('shows the Certificate Transparency warning only for ctAlert true', async () => {
    state = { ...off(), enabled: true, hostname: HOST, url: URL_, state: 'online', ctAlert: true };
    const { unmount } = renderPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent(CT_WARNING);
    unmount();
    state = { ...state, ctAlert: null };
    renderPanel();
    expect(await screen.findByText('Online.')).toBeInTheDocument();
    expect(screen.queryByText(CT_WARNING)).toBeNull();
  });

  it('shows a load failure', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(404, { error: 'not found' })));
    renderPanel();
    expect(await screen.findByText('Could not load the relay: not found')).toBeInTheDocument();
  });
});

describe('PublicMcpRelayPanel shared address (PAN-6240)', () => {
  const SHARED_TITLE = 'Reachable through mcp.overdeck.ai';
  const online = (extra: Partial<McpRelayStatus> = {}): McpRelayStatus => ({
    ...off(), enabled: true, hostname: HOST, url: URL_, state: 'online', ...extra,
  });

  beforeEach(() => {
    state = off();
    putAnswer = null;
    account = null;
    fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/mcp/relay' && !init?.method) return Promise.resolve(jsonResponse(200, state));
      if (url === '/api/mcp/relay' && init?.method === 'PUT') {
        if (putAnswer) return Promise.resolve(jsonResponse(putAnswer.status, putAnswer.body));
        const patch = JSON.parse(init.body as string) as { shared?: boolean };
        state = { ...state, ...(patch.shared === undefined ? {} : { shared: patch.shared }) };
        return Promise.resolve(jsonResponse(200, state));
      }
      return Promise.resolve(jsonResponse(404, { error: 'not found' }));
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the shared row when the relay offers it, and its switch sends {"shared":true}', async () => {
    state = online({ sharedAvailable: true });
    const user = userEvent.setup();
    renderPanel();
    expect(await screen.findByText(SHARED_TITLE)).toBeInTheDocument();
    await user.click(screen.getByRole('switch', { name: SHARED_TITLE }));
    await waitFor(() => {
      const put = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PUT');
      expect(put?.[0]).toBe('/api/mcp/relay');
      expect((put?.[1] as RequestInit).body).toBe('{"shared":true}');
    });
    expect(await screen.findByRole('button', { name: 'Copy shared MCP URL' })).toBeInTheDocument();
  });

  it.each([
    ['the relay off', () => ({ ...off(), sharedAvailable: true, shared: true })],
    ['the relay on without the shared address offered or saved', () => online()],
  ])('shows no shared row with %s', async (_name, arrange) => {
    state = arrange();
    renderPanel();
    expect(await screen.findByText('Public MCP through overdeck.ai', { selector: 'p' })).toBeInTheDocument();
    expect(screen.queryByText(SHARED_TITLE)).toBeNull();
  });

  it('shows the readable-traffic text and the shared URL copy button while shared is on', async () => {
    state = online({ shared: true });
    renderPanel();
    expect(await screen.findByText(/overdeck\.ai can read the MCP traffic that comes through that shared address/)).toBeInTheDocument();
    expect(screen.getByText('Shared URL:')).toBeInTheDocument();
    expect(screen.getByText('https://mcp.overdeck.ai/mcp')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy shared MCP URL' })).toBeInTheDocument();
  });

  it('warns about a standing approval level', async () => {
    state = online({ shared: true, sharedAutoApprove: 'read' });
    renderPanel();
    const warning = await screen.findByRole('status');
    expect(warning).toHaveTextContent('approved automatically at level read');
    expect(warning).toHaveTextContent('review machine with sample data');
  });

  it('shows a refused shared PUT message', async () => {
    state = online({ sharedAvailable: true });
    putAnswer = { status: 409, body: { error: 'relay_off', message: 'Turn on Public MCP through overdeck.ai first. The shared address reaches this machine through it.' } };
    const user = userEvent.setup();
    renderPanel();
    await user.click(await screen.findByRole('switch', { name: SHARED_TITLE }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Turn on Public MCP through overdeck.ai first.');
  });
});
