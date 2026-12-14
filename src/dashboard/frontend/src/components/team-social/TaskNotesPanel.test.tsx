import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' }),
}));

import { NOTES_REFETCH_MS, TaskNotesPanel } from './TaskNotesPanel';
import { PRESENCE_HEARTBEAT_MS, type NoteView, type TaskNotesBody } from './teamSocialApi';

const NOTES_URL = '/api/team/projects/alpha/issues/ALP-1/notes';
const SUBSCRIPTION_URL = '/api/team/projects/alpha/issues/ALP-1/subscription';
const PRESENCE_URL = '/api/team/projects/alpha/presence';

function note(overrides: Partial<NoteView> = {}): NoteView {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    author: { kind: 'member', userId: 'u-a', login: 'octo-a' },
    body: '@octo-host the migration looks risky',
    mentions: [{ key: 'operator', login: 'octo-host' }],
    createdAt: '2026-12-14T09:00:00.000Z',
    ...overrides,
  };
}

function notesBody(overrides: Partial<TaskNotesBody> = {}): TaskNotesBody {
  return {
    projectKey: 'alpha',
    issueId: 'ALP-1',
    title: 'Migrate the schema',
    principal: { kind: 'operator', login: 'octo-host' },
    canPost: true,
    notes: [note()],
    subscription: { following: false, pinned: false, snoozedUntil: null },
    viewers: [],
    presenceOptIn: false,
    ...overrides,
  };
}

type Answer = { status: number; body: unknown } | 'pending' | 'network-error';
let notesAnswer: () => Answer;
let postAnswer: (url: string) => Answer;
let fetchMock: ReturnType<typeof vi.fn>;

function respond(answer: Answer): Promise<Response> {
  if (answer === 'pending') return new Promise<Response>(() => {});
  if (answer === 'network-error') return Promise.reject(new TypeError('Failed to fetch'));
  return Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status }));
}

function posts(url: string): Array<Record<string, unknown>> {
  return fetchMock.mock.calls
    .filter(([called, init]) => called === url && (init as RequestInit | undefined)?.method === 'POST')
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
}

function notesCalls(): number {
  return fetchMock.mock.calls.filter(([url, init]) => url === NOTES_URL && (init as RequestInit | undefined)?.method !== 'POST').length;
}

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TaskNotesPanel projectKey="alpha" issueId="ALP-1" audience="operator" />
    </QueryClientProvider>,
  );
}

async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  notesAnswer = () => ({ status: 200, body: notesBody() });
  postAnswer = (url) => (url === PRESENCE_URL ? { status: 200, body: { published: false, reason: 'opted-out', peers: [] } } : { status: 200, body: { subscription: { following: true, pinned: false, snoozedUntil: null } } });
  fetchMock = vi.fn((url: string, init?: RequestInit) => respond(init?.method === 'POST' ? postAnswer(url) : url === NOTES_URL ? notesAnswer() : { status: 404, body: {} }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('TaskNotesPanel (PAN-6521)', () => {
  // AC notes-panel.ac1
  it('shows loading, then the empty state, then a note body as literal text', async () => {
    notesAnswer = () => 'pending';
    const first = renderPanel();
    expect(screen.getByText('Loading notes…')).toBeTruthy();
    first.unmount();

    notesAnswer = () => ({ status: 200, body: notesBody({ notes: [] }) });
    const second = renderPanel();
    expect(await screen.findByText('No notes yet.')).toBeTruthy();
    expect(screen.getByText('Notes are for people. Agents never read them.')).toBeTruthy();
    expect(screen.getByText('Mention a teammate with @login.')).toBeTruthy();
    second.unmount();

    notesAnswer = () => ({ status: 200, body: notesBody({ notes: [note({ body: '<b>x</b>', mentions: [] })] }) });
    const third = renderPanel();
    expect(await screen.findByText('<b>x</b>')).toBeTruthy();
    expect(third.container.querySelector('b')).toBeNull();
  });

  it('emphasizes resolved mentions and lists who is here', async () => {
    notesAnswer = () => ({ status: 200, body: notesBody({ viewers: [{ principal: { kind: 'member', userId: 'u-b', login: 'octo-b' }, lastSeenAt: '2026-12-14T09:00:00.000Z' }] }) });
    renderPanel();
    const mention = await screen.findByText('@octo-host');
    expect(mention.tagName).toBe('SPAN');
    expect(mention.className).toBe('font-medium text-foreground');
    expect(screen.getByText('Here now: @octo-b')).toBeTruthy();
  });

  // AC notes-panel.ac2
  it('keeps the clientNoteId across a failed post and replaces it after a success', async () => {
    renderPanel();
    const textarea = await screen.findByLabelText('Note');
    fireEvent.change(textarea, { target: { value: 'first draft' } });
    postAnswer = (url) => (url === NOTES_URL ? { status: 503, body: { error: 'The team audit log cannot be written.', code: 'audit-unavailable' } } : { status: 200, body: { peers: [] } });
    fireEvent.click(screen.getByRole('button', { name: 'Post' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The team audit log cannot be written.');

    postAnswer = (url) => (url === NOTES_URL ? { status: 201, body: { note: note(), notified: 0, duplicate: false } } : { status: 200, body: { peers: [] } });
    fireEvent.click(screen.getByRole('button', { name: 'Post' }));
    await vi.waitFor(() => expect(posts(NOTES_URL)).toHaveLength(2));
    await vi.waitFor(() => expect((screen.getByLabelText('Note') as HTMLTextAreaElement).value).toBe(''));

    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'second draft' } });
    fireEvent.keyDown(screen.getByLabelText('Note'), { key: 'Enter', ctrlKey: true });
    await vi.waitFor(() => expect(posts(NOTES_URL)).toHaveLength(3));
    const sent = posts(NOTES_URL);
    expect(sent[0]!.clientNoteId).toBe(sent[1]!.clientNoteId);
    expect(sent[2]!.clientNoteId).not.toBe(sent[1]!.clientNoteId);
    expect(sent.map((body) => body.body)).toEqual(['first draft', 'first draft', 'second draft']);
  });

  it('keeps an edited draft when the host answers with the earlier stored version', async () => {
    renderPanel();
    fireEvent.change(await screen.findByLabelText('Note'), { target: { value: 'edited text' } });
    postAnswer = (url) => (url === NOTES_URL ? { status: 200, body: { note: note({ body: 'first text' }), notified: 0, duplicate: true } } : { status: 200, body: { peers: [] } });
    fireEvent.click(screen.getByRole('button', { name: 'Post' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Your earlier version of this note was already posted. Press Post again to add this text as a new note.');
    expect((screen.getByLabelText('Note') as HTMLTextAreaElement).value).toBe('edited text');

    postAnswer = (url) => (url === NOTES_URL ? { status: 201, body: { note: note({ body: 'edited text' }), notified: 0, duplicate: false } } : { status: 200, body: { peers: [] } });
    fireEvent.click(screen.getByRole('button', { name: 'Post' }));
    await vi.waitFor(() => expect(posts(NOTES_URL)).toHaveLength(2));
    const sent = posts(NOTES_URL);
    expect(sent[1]!.clientNoteId).not.toBe(sent[0]!.clientNoteId);
  });

  // AC notes-panel.ac2
  it('Follow sends exactly { follow: true } once', async () => {
    renderPanel();
    const follow = await screen.findByRole('button', { name: 'Follow' });
    expect(follow.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(follow);
    await vi.waitFor(() => expect(posts(SUBSCRIPTION_URL)).toEqual([{ follow: true }]));
  });

  it('shows a viewer the read-only line instead of the composer', async () => {
    notesAnswer = () => ({ status: 200, body: notesBody({ canPost: false }) });
    renderPanel();
    expect(await screen.findByText('Viewers can read notes but not write them.')).toBeTruthy();
    expect(screen.queryByLabelText('Note')).toBeNull();
  });

  // AC notes-panel.ac3
  it('keeps the notes and turns every control off when a refetch fails, and removes them on a 403', async () => {
    renderPanel();
    expect(await screen.findByText('@octo-host')).toBeTruthy();
    notesAnswer = () => 'network-error';
    await tick(NOTES_REFETCH_MS);
    expect((await screen.findByRole('status')).textContent).toContain('The host is unreachable.');
    expect(screen.getByText(/the migration looks risky/)).toBeTruthy();
    for (const name of ['Post', 'Follow', 'Pin']) expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText('Snooze') as HTMLSelectElement).disabled).toBe(true);

    notesAnswer = () => ({ status: 403, body: { error: 'team-forbidden', reason: 'not-shared' } });
    await tick(NOTES_REFETCH_MS);
    expect((await screen.findByRole('alert')).textContent).toBe("You do not have access to this project's notes.");
    expect(screen.queryByText(/the migration looks risky/)).toBeNull();
  });

  // AC notes-panel.ac3
  it('renders the not-shared text on a 404', async () => {
    notesAnswer = () => ({ status: 404, body: { error: 'project-not-shared' } });
    renderPanel();
    expect(await screen.findByText('This project is not shared with a team.')).toBeTruthy();
  });

  // AC notes-panel.ac3
  it("renders a first-load 503's sentence and Try again, which refetches once", async () => {
    notesAnswer = () => ({ status: 503, body: { error: 'Team notes live on the primary dashboard. Open them there.', code: 'team-primary-only' } });
    renderPanel();
    expect((await screen.findByRole('alert')).textContent).toBe('Team notes live on the primary dashboard. Open them there.');
    const before = notesCalls();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(notesCalls()).toBe(before + 1));
  });

  // AC notes-panel.ac4
  it('sends a here heartbeat at mount and every 20 s, and gone on unmount', async () => {
    const view = renderPanel();
    await vi.waitFor(() => expect(posts(PRESENCE_URL)).toEqual([{ state: 'here', issueId: 'ALP-1' }]));
    await tick(PRESENCE_HEARTBEAT_MS);
    expect(posts(PRESENCE_URL)).toEqual([{ state: 'here', issueId: 'ALP-1' }, { state: 'here', issueId: 'ALP-1' }]);
    view.unmount();
    await vi.waitFor(() => expect(posts(PRESENCE_URL).at(-1)).toEqual({ state: 'gone', issueId: 'ALP-1' }));
  });
});
