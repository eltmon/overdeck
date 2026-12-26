/**
 * PAN-4946 / PAN-6231: the MCP OAuth sign-in card. The operator types the code the client's own
 * page shows (the card never shows it), sees where the sign-in came from, picks an access level
 * that defaults to read, and approves or denies. There is no optimistic hide: the row leaves only
 * once the approvals query refetches.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';

vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' })),
}));

import { McpSignInCard } from '../McpSignInCard';
import type { Decision } from '../../lib/useDecisions';

const decision: Decision = {
  id: 'appr-1',
  source: 'agent',
  label: 'Claude Desktop',
  kinds: ['mcpSignIn'],
  since: '2026-11-04T00:00:00.000Z',
  blocking: true,
  mcpSignIn: {
    id: 'appr-1',
    clientId: 'odc_123',
    clientName: 'Claude Desktop',
    redirectHost: 'claude.ai',
    requestedLevel: 'operate',
    createdAt: '2026-11-04T00:00:00.000Z',
    expiresAt: '2026-11-04T00:10:00.000Z',
    sharedAddress: false,
    ingress: null,
    clientIp: 'unknown',
    fromThisMachine: true,
  },
};

function renderCard(ui: ReactElement = <McpSignInCard decision={decision} />) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['mcp-oauth-approvals'], [decision.mcpSignIn]);
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

function mockFetch(status: number, json: unknown) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('McpSignInCard', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows a code input, not the code, with the level defaulting to read (PAN-6231)', () => {
    renderCard();
    expect(screen.getByTestId('mcp-sign-in-card')).toHaveAttribute('data-decision-id', 'appr-1');
    expect(screen.getByText('Claude Desktop wants access to Overdeck')).toBeInTheDocument();
    // The code is never shown on the card; the operator types the one the client's page shows.
    expect(screen.queryByTestId('mcp-sign-in-code')).toBeNull();
    expect(screen.getByTestId('mcp-sign-in-code-input')).toHaveValue('');
    expect(screen.getByText(/Type the code shown on the sign-in page you opened/)).toBeInTheDocument();
    // The granted level defaults to read, whatever the client asked for.
    expect(screen.getByRole('combobox', { name: 'Access level' })).toHaveValue('read');
    expect(screen.getAllByRole('option')).toHaveLength(4);
  });

  it('shows where the sign-in came from (PAN-6231, PAN-6283)', () => {
    const { unmount } = renderCard();
    expect(screen.getByTestId('mcp-sign-in-origin')).toHaveTextContent('from this machine');
    unmount();
    renderCard(<McpSignInCard decision={{ ...decision, mcpSignIn: { ...decision.mcpSignIn!, ingress: 'relay', clientIp: '203.0.113.9' } }} />);
    expect(screen.getByTestId('mcp-sign-in-origin')).toHaveTextContent('over the overdeck.ai relay (203.0.113.9)');
  });

  it('names a direct caller the server did not prove local "another device" (PAN-6283)', () => {
    const { unmount } = renderCard(<McpSignInCard decision={{ ...decision, mcpSignIn: { ...decision.mcpSignIn!, ingress: null, fromThisMachine: false, clientIp: '192.168.1.50' } }} />);
    expect(screen.getByTestId('mcp-sign-in-origin')).toHaveTextContent('from another device (192.168.1.50)');
    unmount();
    renderCard(<McpSignInCard decision={{ ...decision, mcpSignIn: { ...decision.mcpSignIn!, ingress: null, fromThisMachine: false, clientIp: 'unknown' } }} />);
    const origin = screen.getByTestId('mcp-sign-in-origin');
    expect(origin).toHaveTextContent('from another device');
    expect(origin).not.toHaveTextContent('this machine');
  });

  it('names the shared address only for a sign-in through it (PAN-6240)', () => {
    const { unmount } = renderCard();
    expect(screen.queryByTestId('mcp-sign-in-shared-address')).toBeNull();
    unmount();
    renderCard(<McpSignInCard decision={{ ...decision, mcpSignIn: { ...decision.mcpSignIn!, sharedAddress: true } }} />);
    expect(screen.getByTestId('mcp-sign-in-shared-address')).toHaveTextContent(
      "Through mcp.overdeck.ai. overdeck.ai can read this sign-in's MCP traffic.",
    );
  });

  it('names the product a known client stands for (PAN-6236 FR-6)', () => {
    const { unmount } = renderCard(<McpSignInCard decision={{ ...decision, mcpSignIn: { ...decision.mcpSignIn!, clientName: 'Cursor' } }} />);
    expect(screen.getByText('Cursor (Grok Bot registers as Cursor) wants access to Overdeck')).toBeInTheDocument();
    unmount();
    renderCard(<McpSignInCard decision={{ ...decision, mcpSignIn: { ...decision.mcpSignIn!, clientName: 'Claude' } }} />);
    expect(screen.getByText('Claude wants access to Overdeck')).toBeInTheDocument();
    expect(screen.queryByText(/registers as/)).not.toBeInTheDocument();
  });

  it('cannot approve until a code is entered, then sends the typed code and level (PAN-6231)', async () => {
    const fetchMock = mockFetch(200, { status: 'approved' });
    renderCard();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    await userEvent.type(screen.getByTestId('mcp-sign-in-code-input'), 'kqzt-mwrb');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Access level' }), 'Can approve');
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith('/api/mcp-oauth/approvals/appr-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' },
      body: JSON.stringify({ decision: 'approve', level: 'approve', code: 'kqzt-mwrb' }),
    });
  });

  it('denies with no level or code key', async () => {
    const fetchMock = mockFetch(200, { status: 'denied' });
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith('/api/mcp-oauth/approvals/appr-1', expect.objectContaining({
      body: JSON.stringify({ decision: 'deny' }),
    }));
  });

  it('shows "HTTP 403: ..." when the code does not match', async () => {
    mockFetch(403, { error: 'the code does not match the one shown on the sign-in page' });
    renderCard();
    await userEvent.type(screen.getByTestId('mcp-sign-in-code-input'), 'wrong');
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 403: the code does not match the one shown on the sign-in page');
  });

  it('shows "Could not reach the dashboard" when the request throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach the dashboard');
  });
});
