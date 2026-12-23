/** PAN-6979: the workspace page's Link a conversation picker on PAN-6985's route. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Conversation } from '../CommandDeck/ConversationList';
import { LinkConversationPanel, linkCandidates } from './LinkConversationPanel';

function conv(name: string, overrides: Partial<Conversation> = {}): Conversation {
  return { id: 1, name, tmuxSession: name, status: 'active', cwd: '/repo', issueId: null, createdAt: '2026-12-20T10:00:00Z', endedAt: null, lastAttachedAt: null, sessionAlive: true, ...overrides };
}

const ROWS = [
  conv('20261220-aaaa', { title: 'Why does the sandbox reject our merchant ID?' }),
  conv('20261220-bbbb', { title: 'Already linked', issueId: 'abc-123' }),
  conv('@studio/20261220-cccc', { title: 'Remote one', origin: 'linked' }),
  conv('agent-pan-1', { title: 'Pipeline agent' }),
];

let fetchMock: ReturnType<typeof vi.fn>;
let onClose: ReturnType<typeof vi.fn>;

beforeEach(() => {
  onClose = vi.fn();
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/conversations') return Response.json(ROWS);
    if (init?.method === 'PATCH') return Response.json({ issueId: 'ABC-123' });
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><LinkConversationPanel issueId="ABC-123" onClose={onClose} /></QueryClientProvider>);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('LinkConversationPanel (PAN-6979)', () => {
  it('offers only this machine\'s linkable rows not already on the ticket', () => {
    expect(linkCandidates(ROWS, 'ABC-123', '').map((row) => row.name)).toEqual(['20261220-aaaa']);
    expect(linkCandidates(ROWS, 'ABC-123', 'nothing matches')).toEqual([]);
  });

  it('links the picked conversation through the PATCH route and closes', async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Link' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const call = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH')!;
    expect(call[0]).toBe('/api/conversations/20261220-aaaa/issue');
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({ issueId: 'ABC-123' });
  });

  it('says the conversation list could not be read instead of "no match"', async () => {
    cleanup();
    fetchMock.mockImplementation(async () => new Response('down', { status: 503 }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><LinkConversationPanel issueId="ABC-123" onClose={onClose} /></QueryClientProvider>);
    expect(await screen.findByTestId('link-conversation-error')).toHaveTextContent("Could not read this machine's conversations");
    expect(screen.queryByText('No conversation on this machine matches.')).toBeNull();
  });
});
