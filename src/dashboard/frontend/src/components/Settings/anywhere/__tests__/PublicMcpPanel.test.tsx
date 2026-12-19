import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import type { PublicMcpUsage } from '../anywhereApi';
import { PublicMcpPanel } from '../PublicMcpPanel';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const COMMANDS = [
  'tailscale funnel --bg --https=8443 --set-path=/mcp http://127.0.0.1:3011/mcp',
  'tailscale funnel --bg --https=8443 --set-path=/.well-known http://127.0.0.1:3011/.well-known',
  'tailscale funnel --bg --https=8443 --set-path=/oauth http://127.0.0.1:3011/oauth',
];
const OFF_COMMANDS = [
  'tailscale funnel --https=8443 --set-path=/mcp off',
  'tailscale funnel --https=8443 --set-path=/.well-known off',
  'tailscale funnel --https=8443 --set-path=/oauth off',
];

let state: { enabled: boolean; mcpUrl: string | null; usage?: PublicMcpUsage };
let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(status: number, body: unknown): Response {
  return { status, ok: status >= 200 && status < 300, json: () => Promise.resolve(body) } as Response;
}

function body() {
  return {
    enabled: state.enabled,
    funnelCommands: COMMANDS,
    funnelOffCommands: OFF_COMMANDS,
    mcpUrl: state.mcpUrl,
    ...(state.usage ? { usage: state.usage } : {}),
  };
}

function renderPanel(queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })) {
  return render(
    <QueryClientProvider client={queryClient}>
      <PublicMcpPanel />
    </QueryClientProvider>,
  );
}

describe('PublicMcpPanel (PAN-4947)', () => {
  beforeEach(() => {
    state = { enabled: false, mcpUrl: 'https://m.t.ts.net:8443/mcp' };
    fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/mcp/public' && !init?.method) return Promise.resolve(jsonResponse(200, body()));
      if (url === '/api/mcp/public' && init?.method === 'PUT') {
        state.enabled = (JSON.parse(String(init.body)) as { enabled: boolean }).enabled;
        return Promise.resolve(jsonResponse(200, body()));
      }
      return Promise.resolve(jsonResponse(404, { error: 'not found' }));
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the off line and no Funnel commands while off', async () => {
    renderPanel();
    expect(await screen.findByText('Off. Funnel requests to /mcp and the sign-in pages get 404.')).toBeInTheDocument();
    expect(screen.queryByText(/tailscale funnel --bg/)).toBeNull();
    expect(screen.getByText(/Anyone on the internet can reach the sign-in page/)).toBeInTheDocument();
  });

  it('sends PUT /api/mcp/public with {"enabled":true} when the switch is clicked', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(await screen.findByRole('switch'));
    await waitFor(() => {
      const put = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PUT');
      expect(put?.[0]).toBe('/api/mcp/public');
      expect((put?.[1] as RequestInit).body).toBe('{"enabled":true}');
    });
    expect(await screen.findByText(COMMANDS[0] as string)).toBeInTheDocument();
  });

  it('refreshes the relay panel after the switch changes (PAN-5494)', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const user = userEvent.setup();
    renderPanel(queryClient);
    await user.click(await screen.findByRole('switch'));
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['anywhere-mcp-relay'] }));
  });

  it('shows the three commands and the public URL while on', async () => {
    state.enabled = true;
    renderPanel();
    for (const command of COMMANDS) expect(await screen.findByText(command)).toBeInTheDocument();
    expect(screen.getByText('https://m.t.ts.net:8443/mcp')).toBeInTheDocument();
  });

  it('shows the trusted-address hint when there is no public URL', async () => {
    state = { enabled: true, mcpUrl: null };
    renderPanel();
    expect(await screen.findByText(/as a trusted address to see the public URL/)).toBeInTheDocument();
  });

  it('copies the first command', async () => {
    state.enabled = true;
    const user = userEvent.setup();
    const writeText = vi.fn(async () => undefined);
    renderPanel();
    await screen.findByText(COMMANDS[0] as string);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await user.click(screen.getByRole('button', { name: 'Copy Funnel command 1' }));
    expect(writeText).toHaveBeenCalledWith(COMMANDS[0]);
  });

  it('lists requests by client for the last hour and 24 hours (PAN-6731)', async () => {
    state.enabled = true;
    state.usage = {
      bucketMinutes: 10,
      clients: [
        {
          clientId: `odc_${'a'.repeat(32)}`,
          clientName: 'Claude',
          lastHour: { ok: 12, refused: 0 },
          lastDay: { ok: 40, refused: 2 },
          lastWeek: { ok: 300, refused: 5 },
        },
        { clientId: null, clientName: null, lastHour: { ok: 1, refused: 0 }, lastDay: { ok: 3, refused: 0 }, lastWeek: { ok: 9, refused: 0 } },
      ],
    };
    renderPanel();
    expect(await screen.findByText('Requests by client')).toBeInTheDocument();
    expect(screen.getByText('Last 7 days')).toBeInTheDocument();
    expect(screen.getByText('Claude')).toBeInTheDocument();
    expect(screen.getByText('12')).toBeInTheDocument();
    expect(screen.getByText('40 · 2 refused')).toBeInTheDocument();
    expect(screen.getByText('300 · 5 refused')).toBeInTheDocument();
    expect(screen.getByText('No client (sign-in pages, file links)')).toBeInTheDocument();
  });

  it('shows the empty line when no client made a request (PAN-6731)', async () => {
    state.enabled = true;
    state.usage = { bucketMinutes: 10, clients: [] };
    renderPanel();
    expect(await screen.findByText('No public MCP requests in the last 7 days.')).toBeInTheDocument();
  });

  it('shows the list while the switch is off (PAN-6731)', async () => {
    state.enabled = false;
    state.usage = {
      bucketMinutes: 10,
      clients: [{ clientId: `odc_${'a'.repeat(32)}`, clientName: 'Claude', lastHour: { ok: 1, refused: 0 }, lastDay: { ok: 1, refused: 0 }, lastWeek: { ok: 1, refused: 0 } }],
    };
    renderPanel();
    expect(await screen.findByText('Requests by client')).toBeInTheDocument();
    expect(screen.getByText('Claude')).toBeInTheDocument();
  });

  it('renders no list when the answer has no usage field', async () => {
    state.enabled = true;
    renderPanel();
    await screen.findByText(COMMANDS[0] as string);
    expect(screen.queryByText('Requests by client')).toBeNull();
  });
});
