/**
 * PAN-7110 WI-12: the phone list draws the same threads (FR-11, D-17).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MobileConversations } from '../MobileConversations';

vi.mock('../../chat/ConversationPanel', () => ({ ConversationPanel: () => <div data-testid="conversation-panel" /> }));

function renderWithQuery(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

function row(id: number, title: string, minutesAgo: number, extra: Record<string, unknown> = {}) {
  const at = new Date(Date.parse('2026-12-23T12:00:00Z') - minutesAgo * 60_000).toISOString();
  return { id, name: `conv-${id}`, title, issueId: null, cwd: '/p/alpha', projectKey: 'alpha', createdAt: at, lastAttachedAt: null,
    lastActivityAt: at, sessionAlive: false, status: 'ended', tmuxSession: `conv-conv-${id}`, endedAt: null, ...extra };
}

const projects = [{ key: 'alpha', name: 'Alpha', path: '/p/alpha' }, { key: 'beta', name: 'Beta', path: '/p/beta' }];
let archivedReads = 0;

function stubFetch(conversations: unknown[]) {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/api/registered-projects')) return new Response(JSON.stringify(projects), { status: 200 });
    if (url.includes('/archived-children')) {
      archivedReads += 1;
      return new Response(JSON.stringify({ conversations: [row(90, 'First try', 3000, { archivedAt: '2026-12-01T00:00:00Z' })] }), { status: 200 });
    }
    return new Response(JSON.stringify(conversations), { status: 200 });
  }));
}

async function openSection(label: string) {
  fireEvent.click(await screen.findByRole('button', { name: (name) => name.trim().startsWith(label) }));
  return screen.findByRole('tree', { name: label });
}

const rowIn = (tree: HTMLElement, name: string) => tree.querySelector<HTMLElement>(`[data-conversation-name="${name}"]`)!;

beforeEach(() => { localStorage.clear(); archivedReads = 0; });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('MobileConversations threads (PAN-7110 WI-12)', () => {
  it('draws a chain of three successors at one left edge with one Latest', async () => {
    stubFetch([
      row(1, 'Plan the export rework', 400),
      row(2, 'Build the export queue', 300, { parentConversationId: 1 }),
      row(3, 'Fix the export queue', 200, { parentConversationId: 2 }),
      row(4, 'Check exports on a large workspace', 100, { parentConversationId: 3 }),
    ]);
    renderWithQuery(<MobileConversations conversationId={null} onOpen={() => {}} onBack={() => {}} />);
    const tree = await openSection('Alpha');
    const rows = ['conv-1', 'conv-2', 'conv-3', 'conv-4'].map((name) => rowIn(tree, name));
    expect(rows.map((r) => r.getAttribute('data-row-kind'))).toEqual(['member', 'member', 'member', 'member']);
    expect(rows.map((r) => r.style.getPropertyValue('--indent'))).toEqual(['0', '0', '0', '0']);
    expect(within(tree).getAllByText('Latest')).toHaveLength(1);
    expect(rowIn(tree, 'conv-4')).toHaveTextContent('Latest');
    expect(rowIn(tree, 'conv-1').querySelector('[data-density="phone"]')).not.toBeNull();
  });

  it('draws a successor whose source is in another project as a root of its own section, Continued', async () => {
    stubFetch([
      row(1, 'Design the export', 300),
      row(2, 'Port the export to beta', 100, { cwd: '/p/beta', projectKey: 'beta', parentConversationId: 1, parentConversationName: 'conv-1' }),
    ]);
    const onOpen = vi.fn();
    renderWithQuery(<MobileConversations conversationId={null} onOpen={onOpen} onBack={() => {}} />);
    const beta = await openSection('Beta');
    const successor = rowIn(beta, 'conv-2');
    expect(successor).toHaveAttribute('aria-level', '1');
    // On the phone Continued is text (every control is a 44 px target); the row's tap opens the row.
    const continued = within(successor).getByText('Continued');
    // The source is in another section, so the tooltip names it as the desktop does for a split link.
    expect(continued).toHaveAttribute('title', 'Continued from conv-1');
    expect(within(successor).queryByRole('link')).toBeNull();
    fireEvent.click(continued);
    expect(onOpen).toHaveBeenCalledWith('2');
  });

  it('a tap on the archived line shows archived rows with the archive icon, and a tap opens one', async () => {
    stubFetch([row(1, 'Saved views requirements', 100, { archivedChildCount: 1 })]);
    const onOpen = vi.fn();
    renderWithQuery(<MobileConversations conversationId={null} onOpen={onOpen} onBack={() => {}} />);
    const tree = await openSection('Alpha');
    const line = tree.querySelector<HTMLElement>('[data-row-kind="archive-line"]')!;
    expect(line).toHaveTextContent('1 archived conversation');
    expect(archivedReads).toBe(0);
    fireEvent.click(line);
    await waitFor(() => expect(rowIn(tree, 'conv-90')).toBeTruthy());
    expect(archivedReads).toBe(1);
    const archived = rowIn(tree, 'conv-90');
    expect(archived).toHaveAttribute('data-row-kind', 'archived');
    expect(archived.querySelector('[data-testid="archived-mark"]')).not.toBeNull();
    fireEvent.click(archived);
    expect(onOpen).toHaveBeenCalledWith('90');
  });

  it('a settled conversation says when and why, without a link, and shows its relative time again after it woke (PAN-7712)', async () => {
    const settledAt = new Date();
    const time = `${String(settledAt.getHours()).padStart(2, '0')}:${String(settledAt.getMinutes()).padStart(2, '0')}`;
    const settled = { settledAt: settledAt.toISOString(), settleReason: 'merge', settledPullRequest: { number: 7693, url: 'https://x/7693', state: 'merged' } };
    stubFetch([row(6, 'Wake a conversation', 10, settled)]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><MobileConversations conversationId={null} onOpen={() => {}} onBack={() => {}} /></QueryClientProvider>);
    const tree = await openSection('Alpha');
    expect(rowIn(tree, 'conv-6').querySelector('[data-meta="settled"]')!.textContent).toBe(`Settled ${time}, #7693 merged`);
    expect(within(rowIn(tree, 'conv-6')).queryByRole('link')).toBeNull();

    stubFetch([row(6, 'Wake a conversation', 10, { settledAt: null, settleReason: null })]);
    await client.invalidateQueries();
    await waitFor(() => expect(rowIn(tree, 'conv-6').querySelector('[data-meta="settled"]')).toBeNull());
    expect(rowIn(tree, 'conv-6').querySelector('[data-meta="activity"]')!.textContent).not.toBe('');
  });

  it('a tap on the needs-you mark opens the conversation', async () => {
    stubFetch([row(5, 'Choose how long exported files are kept', 10, { sessionAlive: true, status: 'active', pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'] })]);
    const onOpen = vi.fn();
    renderWithQuery(<MobileConversations conversationId={null} onOpen={onOpen} onBack={() => {}} />);
    const tree = await openSection('Alpha');
    // No button on the phone (a 14 px target): the mark is labelled, and its tap is the row's tap.
    expect(within(rowIn(tree, 'conv-5')).queryByRole('button', { name: /click to answer/i })).toBeNull();
    fireEvent.click(within(rowIn(tree, 'conv-5')).getByLabelText(/Question waiting/i));
    expect(onOpen).toHaveBeenCalledWith('5');
  });

  it('opens a member with its chevron, closes it with the summary button, and keeps no row menu', async () => {
    stubFetch([
      row(1, 'Launcher', 200),
      row(2, 'Lane task', 100, { parentConversationId: 1, laneKey: 'focus-order', laneRole: 'builder', gauntletRun: 'run' }),
    ]);
    renderWithQuery(<MobileConversations conversationId={null} onOpen={() => {}} onBack={() => {}} />);
    const tree = await openSection('Alpha');
    expect(rowIn(tree, 'conv-2')).toBeNull();
    fireEvent.click(rowIn(tree, 'conv-1').querySelector('[data-testid="conversation-chevron"]')!);
    expect(rowIn(tree, 'conv-2')).toHaveAttribute('data-row-kind', 'lane');
    fireEvent.click(within(rowIn(tree, 'conv-1')).getByRole('button', { name: /^Hide 1 lane of Launcher$/ }));
    expect(rowIn(tree, 'conv-2')).toBeNull();
    expect(within(tree).queryByRole('button', { name: /^More actions/ })).toBeNull();
  });
});
