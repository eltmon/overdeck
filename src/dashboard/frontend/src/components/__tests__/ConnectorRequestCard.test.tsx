/**
 * PAN-5686 FR-12: the Needs-you card for a bot's access request — the
 * operator compares the code with the one the bot shows, then approves or
 * denies. There is no optimistic hide: the row leaves only once the
 * access-requests query refetches.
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

import { ConnectorRequestCard, connectorPlatformLabel } from '../ConnectorRequestCard';
import type { Decision } from '../../lib/useDecisions';

const REQUEST_ID = 'ab'.repeat(16);

const decision: Decision = {
  id: `connector-request:${REQUEST_ID}`,
  source: 'agent',
  label: 'Hermes asks to connect',
  kinds: ['connectorRequest'],
  since: '2026-12-01T12:00:00.000Z',
  blocking: true,
  connectorRequest: {
    id: REQUEST_ID,
    name: 'desk-bot',
    platform: 'hermes',
    scopes: ['read:state', 'read:conversations', 'tell', 'operate'],
    code: '123 456',
    createdAt: '2026-12-01T12:00:00.000Z',
    expiresAt: '2026-12-01T12:30:00.000Z',
  },
};

function renderCard(ui: ReactElement = <ConnectorRequestCard decision={decision} />) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['anywhere-connector-access-requests'], [decision.connectorRequest]);
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

function mockFetch(status: number, json: unknown) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('ConnectorRequestCard', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders the bot name, platform label, code, warning and one label per asked scope', () => {
    renderCard();
    expect(screen.getByTestId('connector-request-card')).toHaveAttribute('data-decision-id', decision.id);
    expect(screen.getByText('Bot asks to connect')).toBeInTheDocument();
    expect(screen.getByText('desk-bot (Hermes) asks to connect')).toBeInTheDocument();
    expect(screen.getByTestId('connector-request-code')).toHaveTextContent('123 456');
    expect(screen.getByText('Approve only if your bot shows this code.')).toBeInTheDocument();
    const scopes = screen.getByTestId('connector-request-scopes');
    expect(scopes.children).toHaveLength(4);
    expect(scopes).toHaveTextContent('Read state');
    expect(scopes).toHaveTextContent('Read conversations');
    expect(scopes).toHaveTextContent('Send messages');
    expect(scopes).toHaveTextContent('Operate (can start and stop work)');
  });

  it('labels the other platform and unknown ids "Bot"', () => {
    expect(connectorPlatformLabel('other')).toBe('Bot');
    expect(connectorPlatformLabel('grok-build')).toBe('Grok Build');
    expect(connectorPlatformLabel('something-new')).toBe('Bot');
  });

  it('approves through the approve route', async () => {
    const fetchMock = mockFetch(200, { ok: true });
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(`/api/connectors/access-requests/${REQUEST_ID}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' },
      body: JSON.stringify({}),
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('denies through the deny route', async () => {
    const fetchMock = mockFetch(200, { ok: true });
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(`/api/connectors/access-requests/${REQUEST_ID}/deny`, expect.objectContaining({ method: 'POST' }));
  });

  it('shows "HTTP 409: ..." when the request was already decided', async () => {
    mockFetch(409, { error: 'this request was already decided' });
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 409: this request was already decided');
  });

  it('shows "Could not reach the dashboard" when the request throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach the dashboard');
  });
});
