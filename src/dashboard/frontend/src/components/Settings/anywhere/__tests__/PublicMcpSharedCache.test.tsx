/**
 * PAN-4947: the Public MCP panel and the Connect-a-bot dialog (PAN-4951) read
 * `/api/mcp/public` through one query key. React Query keys data by key, not by
 * loader, so both must use `ANYWHERE_PUBLIC_MCP_QUERY_KEY` + `loadPublicMcp`.
 * `staleTime: 0` makes each observer refetch and overwrite the shared entry,
 * which is the path that crashed the panel when the dialog had its own loader.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { DialogProvider } from '../../../DialogProvider';
import { ConnectBotDialog } from '../ConnectBotDialog';
import { PublicMcpPanel } from '../PublicMcpPanel';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const NO_REQUESTS = 'No public MCP requests in the last 7 days.';
const MCP_URL = 'https://box.tail1.ts.net:8443/mcp';
function jsonResponse(status: number, body: unknown): Response {
  return { status, ok: status >= 200 && status < 300, json: () => Promise.resolve(body) } as Response;
}

function mockServer() {
  const fetchMock = vi.fn((input: string | URL | Request) => {
    if (input.toString() === '/api/mcp/public') {
      return Promise.resolve(jsonResponse(200, {
        enabled: true, funnelCommands: [], funnelOffCommands: [], mcpUrl: MCP_URL, usage: { bucketMinutes: 10, clients: [] },
      }));
    }
    return Promise.resolve(jsonResponse(404, { error: 'not found' }));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('Public MCP panel and Connect-a-bot dialog share one cache entry (PAN-4947)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders both against one QueryClient without crashing, and the dialog uses the public /mcp URL', async () => {
    const fetchMock = mockServer();
    const user = userEvent.setup();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 }, mutations: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <DialogProvider><PublicMcpPanel /></DialogProvider>
        <ConnectBotDialog open onClose={() => undefined} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText(NO_REQUESTS)).toBeInTheDocument();

    // Selecting a public-reach platform mounts the dialog's observer, which refetches the shared key.
    // PAN-5070: Grok Bot defaults to the connector reach now, so Public MCP must be picked explicitly.
    await user.click(screen.getByLabelText('Grok Bot'));
    await user.click(screen.getByLabelText('Public MCP'));
    await user.click(await screen.findByRole('button', { name: 'Show setup' }));

    const steps = await screen.findByRole('list', { name: 'Grok Bot steps' });
    expect(steps.textContent).toContain(MCP_URL);
    // The panel still renders its list after the dialog's fetch.
    expect(screen.getByText(NO_REQUESTS)).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([input]) => input.toString() === '/api/mcp/public').length).toBeGreaterThanOrEqual(1);
  });

  it('gives the panel the data-component the dialog scrolls to', async () => {
    mockServer();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <DialogProvider><PublicMcpPanel /></DialogProvider>
      </QueryClientProvider>,
    );
    await screen.findByText(NO_REQUESTS);
    expect(container.querySelector('[data-component="public-mcp-panel"]')).not.toBeNull();
  });
});
