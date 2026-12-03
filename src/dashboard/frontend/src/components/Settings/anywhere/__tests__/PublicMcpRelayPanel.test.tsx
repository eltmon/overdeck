import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import type { McpRelayStatus } from '../anywhereApi';
import { PublicMcpRelayPanel } from '../PublicMcpRelayPanel';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const HOST = 'abcdefghijk2.mcp.overdeck.ai';
const URL_ = `https://${HOST}/mcp`;
const ADDON_MESSAGE = 'Public MCP through overdeck.ai needs the relay add-on. Add it on overdeck.ai/account.';
const CT_WARNING = 'A certificate for this hostname that this machine did not request appeared in a public Certificate Transparency log. Turn the relay off and report it.';

let state: McpRelayStatus;
let putAnswer: { status: number; body: unknown } | null;
let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(status: number, body: unknown): Response {
  return { status, ok: status >= 200 && status < 300, json: () => Promise.resolve(body) } as Response;
}

function off(): McpRelayStatus {
  return {
    enabled: false, hostname: null, url: null, state: 'off', error: null,
    certificateExpiresAt: null, certificateRetryAt: null, ctAlert: null,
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
    fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/mcp/relay' && !init?.method) return Promise.resolve(jsonResponse(200, state));
      if (url === '/api/mcp/relay' && init?.method === 'PUT') {
        if (putAnswer) return Promise.resolve(jsonResponse(putAnswer.status, putAnswer.body));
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

  it('keeps a refusal message on screen and leaves the switch off', async () => {
    putAnswer = { status: 403, body: { error: 'relay_addon_required', message: ADDON_MESSAGE } };
    const user = userEvent.setup();
    renderPanel();
    await user.click(await screen.findByRole('switch'));
    expect(await screen.findByRole('alert')).toHaveTextContent(ADDON_MESSAGE);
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
