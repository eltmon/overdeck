import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' }),
}));

import { MemberQueue, QUEUE_REFETCH_MS, type QueueBody, type QueueTask } from './MemberQueue';

const QUEUE_URL = '/api/team/projects/alpha/queue';
const ANSWER_URL = '/api/team/projects/alpha/issues/ALP-1/answer';

function task(overrides: Partial<QueueTask> = {}): QueueTask {
  return {
    issueId: 'ALP-1',
    title: 'Migrate the schema',
    state: 'In Progress',
    owner: null,
    ownerRevision: 0,
    ownerStatus: null,
    agents: [{ agentId: 'agent-alp-1', role: 'work', status: 'running' }],
    decisions: [{
      decisionId: 'toolu_1',
      agentId: 'agent-alp-1',
      kind: 'question',
      askedAt: '2026-12-14T08:00:00.000Z',
      questions: [{ question: 'Apply the migration now?', header: 'Migration', context: 'One table changes', multiSelect: false, options: [{ label: 'Yes', description: 'apply' }, { label: 'No', description: 'wait' }] }],
    }],
    ...overrides,
  };
}

function queue(overrides: Partial<QueueBody> = {}): QueueBody {
  return {
    projectKey: 'alpha',
    principal: { kind: 'member', userId: 'u-mate', login: 'mate' },
    role: 'editor',
    canAnswer: true,
    generatedAt: '2026-12-14T09:00:00.000Z',
    messages: [],
    assignees: [],
    tasks: [task()],
    ...overrides,
  };
}

type Answer = { status: number; body: unknown } | 'pending' | 'network-error';
let queueAnswer: () => Answer;
let postAnswer: () => Answer;
let fetchMock: ReturnType<typeof vi.fn>;

function respond(answer: Answer): Promise<Response> {
  if (answer === 'pending') return new Promise<Response>(() => {});
  if (answer === 'network-error') return Promise.reject(new TypeError('Failed to fetch'));
  return Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status }));
}

function queueCalls(): number {
  return fetchMock.mock.calls.filter(([url]) => url === QUEUE_URL).length;
}

function renderQueue() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemberQueue projectKey="alpha" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  queueAnswer = () => ({ status: 200, body: queue() });
  postAnswer = () => ({ status: 200, body: { success: true } });
  fetchMock = vi.fn((url: string, init?: RequestInit) => respond(init?.method === 'POST' ? postAnswer() : url === QUEUE_URL ? queueAnswer() : { status: 404, body: {} }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('MemberQueue (PAN-6520)', () => {
  it('shows what the teammate asked for and what became of it, and no heading without any (PAN-7885)', async () => {
    const first = renderQueue();
    await screen.findByText('Migrate the schema');
    expect(screen.queryByText('Your messages')).toBeNull();
    first.unmount();
    queueAnswer = () => ({ status: 200, body: queue({ tasks: [], messages: [
      { id: 'm-1', kind: 'start', issueId: 'ALP-2', text: 'Start ALP-2.', state: 'waits', status: "Your message waits for ed's approval. No model has read it." },
      { id: 'm-2', kind: 'message', issueId: 'ALP-1', text: '<b>rebase</b>', state: 'ended', status: 'Ed declined your message.' },
    ] }) });
    renderQueue();
    const list = await screen.findByRole('list', { name: 'Your messages' });
    expect([...list.querySelectorAll('li')].map((row) => row.textContent)).toEqual([
      "Start ALP-2.ALP-2 · Your message waits for ed's approval. No model has read it.", '<b>rebase</b>ALP-1 · Ed declined your message.',
    ]);
  });

  // AC member-queue-ui.ac1
  it('shows loading, then the empty state, then a task with its decision', async () => {
    queueAnswer = () => 'pending';
    const first = renderQueue();
    expect(screen.getByText('Loading the queue…')).toBeTruthy();
    first.unmount();

    queueAnswer = () => ({ status: 200, body: queue({ tasks: [] }) });
    const second = renderQueue();
    expect(await screen.findByText('No open work in this project.')).toBeTruthy();
    second.unmount();

    queueAnswer = () => ({ status: 200, body: queue() });
    renderQueue();
    expect(await screen.findByText('Apply the migration now?')).toBeTruthy();
    expect(screen.getByText('Migrate the schema')).toBeTruthy();
    expect(screen.getByText('Unowned')).toBeTruthy();
    expect(screen.getByText('One table changes')).toBeTruthy();
  });

  // AC member-queue-ui.ac2
  it('sends exactly one answer, then shows a 409 sentence in an alert and refetches once', async () => {
    renderQueue();
    const send = await screen.findByRole('button', { name: 'Send' });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Yes'));
    expect((send as HTMLButtonElement).disabled).toBe(false);

    postAnswer = () => ({ status: 409, body: { error: 'octo-second owns this task now.', code: 'owned-by-other' } });
    const before = queueCalls();
    fireEvent.click(send);
    expect((await screen.findByRole('alert')).textContent).toBe('octo-second owns this task now.');
    const posts = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]![0]).toBe(ANSWER_URL);
    expect(JSON.parse(String((posts[0]![1] as RequestInit).body))).toEqual({ agentId: 'agent-alp-1', decisionId: 'toolu_1', ownerRevision: 0, answers: ['Yes'] });
    await vi.waitFor(() => expect(queueCalls()).toBe(before + 1));
  });

  it('uses the Other text in place of a choice, and claims an unowned task for the member', async () => {
    renderQueue();
    fireEvent.change(await screen.findByLabelText('Other'), { target: { value: 'Only on staging' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'POST')).toBe(true));
    const post = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST')!;
    expect(JSON.parse(String((post[1] as RequestInit).body)).answers).toEqual(['Only on staging']);

    fireEvent.click(screen.getByRole('button', { name: 'Claim' }));
    await vi.waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/api/team/projects/alpha/issues/ALP-1/owner')).toHaveLength(1));
    const claim = fetchMock.mock.calls.find(([url]) => url === '/api/team/projects/alpha/issues/ALP-1/owner')!;
    expect(JSON.parse(String((claim[1] as RequestInit).body))).toEqual({ expectedRevision: 0, owner: { kind: 'member', userId: 'u-mate' } });
  });

  it("offers Release on the member's own task and disables another active owner's task", async () => {
    queueAnswer = () => ({ status: 200, body: queue({ tasks: [
      task({ owner: { kind: 'member', userId: 'u-mate', login: 'mate' }, ownerRevision: 3, ownerStatus: 'active' }),
      task({ issueId: 'ALP-2', owner: { kind: 'member', userId: 'u-other', login: 'octo-second' }, ownerRevision: 1, ownerStatus: 'unknown', decisions: [{ ...task().decisions[0]!, decisionId: 'toolu_2' }] }),
    ] }) });
    renderQueue();
    expect(await screen.findByRole('button', { name: 'Release' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Claim' })).toBeNull();
    expect(screen.getByText('Owned by octo-second')).toBeTruthy();
    const sends = screen.getAllByRole('button', { name: 'Send' }) as HTMLButtonElement[];
    expect(sends[1]!.disabled).toBe(true);
  });

  // AC member-queue-ui.ac3
  it('shows a viewer no Send, Claim or Release and the viewer note', async () => {
    queueAnswer = () => ({ status: 200, body: queue({ role: 'viewer', canAnswer: false, principal: { kind: 'member', userId: 'u-vee', login: 'vee' } }) });
    renderQueue();
    expect(await screen.findByText('Viewers can read the queue but not answer.')).toBeTruthy();
    expect(screen.getByText('Apply the migration now?')).toBeTruthy();
    // PAN-6521: a viewer reads team notes too, so the only buttons are the task rows' Notes disclosures.
    expect(screen.queryAllByRole('button').map((button) => button.textContent)).toEqual(['Notes']);
  });

  // AC member-queue-ui.ac4
  it('keeps the last queue and turns every control off when a refetch fails', async () => {
    renderQueue();
    expect(await screen.findByText('Apply the migration now?')).toBeTruthy();
    queueAnswer = () => ({ status: 503, body: { error: 'team-unavailable' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUEUE_REFETCH_MS);
    });
    expect((await screen.findByRole('status')).textContent).toContain('The host is unreachable.');
    expect(screen.getByText('Migrate the schema')).toBeTruthy();
    const buttons = screen.getAllByRole('button') as HTMLButtonElement[];
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) expect(button.disabled).toBe(true);

    queueAnswer = () => 'network-error';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUEUE_REFETCH_MS);
    });
    expect(screen.getByRole('status').textContent).toContain('The host is unreachable.');
  });

  it("shows the host's own sentence when it answers with one, instead of calling it unreachable", async () => {
    const sentence = 'Team ownership cannot be read (/home/x/.overdeck/team-ownership.json). Move the file aside to reset ownership.';
    queueAnswer = () => ({ status: 503, body: { error: sentence, code: 'ownership-unavailable' } });
    renderQueue();
    expect((await screen.findByRole('alert')).textContent).toBe(`${sentence} Answers are off until it is fixed.`);
    expect(screen.queryAllByRole('button')).toEqual([]);
  });

  // AC member-queue-ui.ac4
  it('shows the revoked text on a 401', async () => {
    queueAnswer = () => ({ status: 401, body: { error: 'unauthorized' } });
    renderQueue();
    expect((await screen.findByRole('alert')).textContent).toBe('This access was revoked. Ask the host for a new link.');
  });
});
