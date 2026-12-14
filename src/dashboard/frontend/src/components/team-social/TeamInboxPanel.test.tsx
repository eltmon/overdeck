import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' }),
}));

import { TeamInboxPanel } from './TeamInboxPanel';
import type { InboxBody, InboxRow, TaskNotesBody } from './teamSocialApi';

const INBOX_URL = '/api/team/inbox?project=alpha';
const READ_URL = '/api/team/inbox/read';
const PREFERENCES_URL = '/api/team/preferences';
const PRESENCE_URL = '/api/team/projects/alpha/presence';
const NOTES_URL = '/api/team/projects/alpha/issues/PAN-12/notes';

function row(overrides: Partial<Extract<InboxRow, { hidden: false }>> = {}): InboxRow {
  return {
    id: 'n-1',
    noteId: '00000000-0000-4000-8000-000000000001',
    reason: 'mention',
    createdAt: '2026-12-14T09:00:00.000Z',
    readAt: null,
    hidden: false,
    projectKey: 'alpha',
    issueId: 'PAN-12',
    title: 'Migrate the schema',
    author: { kind: 'member', userId: 'u-t', login: 'octo-teammate' },
    preview: '@octo-host the migration looks risky, can you check the rollback?',
    ...overrides,
  };
}

function inbox(overrides: Partial<InboxBody> = {}): InboxBody {
  return {
    principal: { kind: 'operator', login: 'octo-host' },
    presenceOptIn: false,
    unread: 1,
    notifications: [row()],
    pinned: [],
    snoozed: [],
    ...overrides,
  };
}

const NOTES: TaskNotesBody = {
  projectKey: 'alpha',
  issueId: 'PAN-12',
  title: 'Migrate the schema',
  principal: { kind: 'member', userId: 'u-m', login: 'mate' },
  canPost: true,
  notes: [],
  subscription: { following: false, pinned: false, snoozedUntil: null },
  viewers: [],
  presenceOptIn: false,
};

type Answer = { status: number; body: unknown } | 'pending';
let inboxAnswer: () => Answer;
let fetchMock: ReturnType<typeof vi.fn>;

function respond(answer: Answer): Promise<Response> {
  if (answer === 'pending') return new Promise<Response>(() => {});
  return Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status }));
}

function route(url: string, init?: RequestInit): Answer {
  if (init?.method === 'POST') {
    if (url === PRESENCE_URL) return { status: 200, body: { published: true, peers: [{ principal: { kind: 'member', userId: 'u-t', login: 'octo-teammate' }, issueIds: ['PAN-12'], lastSeenAt: '2026-12-14T09:00:00.000Z' }] } };
    if (url === PREFERENCES_URL) return { status: 200, body: { presenceOptIn: true } };
    return { status: 200, body: { unread: 0 } };
  }
  if (url === INBOX_URL) return inboxAnswer();
  if (url === NOTES_URL) return { status: 200, body: NOTES };
  return { status: 404, body: {} };
}

function posts(url: string): Array<Record<string, unknown>> {
  return fetchMock.mock.calls
    .filter(([called, init]) => called === url && (init as RequestInit | undefined)?.method === 'POST')
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
}

function inboxCalls(): number {
  return fetchMock.mock.calls.filter(([url, init]) => url === INBOX_URL && (init as RequestInit | undefined)?.method !== 'POST').length;
}

function renderPanel(audience: 'operator' | 'member' = 'operator') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TeamInboxPanel projectKey="alpha" audience={audience} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  inboxAnswer = () => ({ status: 200, body: inbox() });
  fetchMock = vi.fn((url: string, init?: RequestInit) => respond(route(url, init)));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('TeamInboxPanel (PAN-6521)', () => {
  // AC inbox-panel.ac1
  it('shows loading, then the empty state, then populated rows', async () => {
    inboxAnswer = () => 'pending';
    const first = renderPanel();
    expect(screen.getByText('Loading your inbox…')).toBeTruthy();
    first.unmount();

    inboxAnswer = () => ({ status: 200, body: inbox({ unread: 0, notifications: [] }) });
    const second = renderPanel();
    expect(await screen.findByText('No notifications.')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Team inbox' })).toBeTruthy();
    second.unmount();

    inboxAnswer = () => ({ status: 200, body: inbox({ pinned: [{ projectKey: 'alpha', issueId: 'PAN-7', title: 'Rotate keys', pinnedAt: '2026-12-14T08:00:00.000Z' }] }) });
    renderPanel();
    expect(await screen.findByText('@octo-host the migration looks risky, can you check the rollback?')).toBeTruthy();
    expect(screen.getByText(/mentioned you/)).toBeTruthy();
    expect(screen.getByText('1 unread')).toBeTruthy();
    expect(screen.getByText('PAN-7')).toBeTruthy();
  });

  // AC inbox-panel.ac1
  it('posts the presence opt-in once and Mark all read for the project', async () => {
    renderPanel();
    const optIn = await screen.findByLabelText('Show me to my team');
    fireEvent.click(optIn);
    await vi.waitFor(() => expect(posts(PREFERENCES_URL)).toEqual([{ presenceOptIn: true }]));

    await vi.waitFor(() => expect((screen.getByRole('button', { name: 'Mark all read' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
    await vi.waitFor(() => expect(posts(READ_URL)).toEqual([{ all: true, projectKey: 'alpha' }]));
  });

  it('lists online peers with the task they are viewing once the reader opted in', async () => {
    inboxAnswer = () => ({ status: 200, body: inbox({ presenceOptIn: true }) });
    renderPanel();
    await vi.waitFor(() => expect(posts(PRESENCE_URL)).toEqual([{ state: 'here', issueId: null }]));
    expect((await screen.findByRole('list', { name: 'Online now' })).textContent).toBe('@octo-teammate · viewing PAN-12');
  });

  // AC inbox-panel.ac2
  it("links an operator row to the task's Team tab and navigates in place", async () => {
    renderPanel();
    const link = await screen.findByRole('link');
    expect(link.getAttribute('href')).toBe('/work/board?project=alpha&issue=PAN-12&tab=team');
    const pushState = vi.spyOn(window.history, 'pushState');
    const popstate = vi.fn();
    window.addEventListener('popstate', popstate);
    fireEvent.click(link);
    expect(pushState).toHaveBeenCalledWith({ tab: 'kanban' }, '', '/work/board?project=alpha&issue=PAN-12&tab=team');
    expect(popstate).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(posts(READ_URL)).toEqual([{ ids: ['n-1'] }]));
    window.removeEventListener('popstate', popstate);
    pushState.mockRestore();
  });

  // AC inbox-panel.ac2
  it("opens a member row's notes inline and marks it read", async () => {
    renderPanel('member');
    const open = await screen.findByRole('button', { name: 'Open notes' });
    expect(open.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(open);
    expect(open.getAttribute('aria-expanded')).toBe('true');
    expect(await screen.findByRole('region', { name: 'Team notes for PAN-12' })).toBeTruthy();
    await vi.waitFor(() => expect(posts(READ_URL)).toEqual([{ ids: ['n-1'] }]));
    expect(screen.queryByRole('link')).toBeNull();
  });

  // AC inbox-panel.ac2
  it('renders a hidden row with no link or button', async () => {
    inboxAnswer = () => ({ status: 200, body: inbox({ unread: 0, notifications: [{ id: 'n-9', reason: 'follow', createdAt: '2026-12-14T09:00:00.000Z', readAt: null, hidden: true }] }) });
    renderPanel('member');
    const text = await screen.findByText('A note in a project you can no longer read.');
    expect(text.querySelector('a, button')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open notes' })).toBeNull();
  });

  // AC inbox-panel.ac3
  it("renders a first-load 503's sentence and Try again, which sends one more inbox read", async () => {
    inboxAnswer = () => ({ status: 503, body: { error: 'Team notes live on the primary dashboard. Open them there.', code: 'team-primary-only' } });
    renderPanel();
    expect((await screen.findByRole('alert')).textContent).toBe('Team notes live on the primary dashboard. Open them there.');
    const before = inboxCalls();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(inboxCalls()).toBe(before + 1));
  });

  it('shows the revoked text to a teammate on a 401', async () => {
    inboxAnswer = () => ({ status: 401, body: { error: 'unauthorized' } });
    renderPanel('member');
    expect((await screen.findByRole('alert')).textContent).toBe('This access was revoked. Ask the host for a new link.');
  });
});
