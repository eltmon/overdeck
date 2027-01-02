import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import type { PublicMcpUsage } from '../anywhereApi';
import { DialogProvider } from '../../../DialogProvider';
import { PublicMcpPanel } from '../PublicMcpPanel';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

let state: { enabled: boolean; mcpUrl: string | null; usage?: PublicMcpUsage };
let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(status: number, body: unknown): Response {
  return { status, ok: status >= 200 && status < 300, json: () => Promise.resolve(body) } as Response;
}

function body() {
  return {
    enabled: state.enabled,
    funnelCommands: ['tailscale funnel --bg'],
    funnelOffCommands: ['tailscale funnel off'],
    mcpUrl: state.mcpUrl,
    ...(state.usage ? { usage: state.usage } : {}),
  };
}

function renderPanel(queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })) {
  return render(
    <QueryClientProvider client={queryClient}>
      <DialogProvider><PublicMcpPanel /></DialogProvider>
    </QueryClientProvider>,
  );
}

describe('PublicMcpPanel (PAN-4947)', () => {
  beforeEach(() => {
    state = { enabled: false, mcpUrl: 'https://m.t.ts.net:8443/mcp' };
    fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/mcp/public' && !init?.method) return Promise.resolve(jsonResponse(200, body()));
      if (url === '/api/tailscale/funnel') {
        const bots = state.enabled ? 'open' : 'closed';
        return Promise.resolve(jsonResponse(200, { host: 'm.t.ts.net', surfaces: { bots, triggers: 'closed' }, foreign: null, problem: null }));
      }
      return Promise.resolve(jsonResponse(404, { error: 'not found' }));
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('opens and closes with the buttons for bots, and shows no command (PAN-8471)', async () => {
    state.enabled = true;
    const { container } = renderPanel();
    expect(await screen.findByRole('heading', { name: 'Public MCP for hosted bots' })).toBeInTheDocument();
    expect(await screen.findByText('https://m.t.ts.net:8443/mcp')).toBeInTheDocument();
    expect(container.querySelector('[data-component="funnel-control-bots"]')).not.toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(container.textContent).not.toContain('tailscale funnel');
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

  it('shows the list while the address is closed (PAN-6731)', async () => {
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
    await screen.findByText('Reachable from the internet');
    expect(screen.queryByText('Requests by client')).toBeNull();
  });
});
