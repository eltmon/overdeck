import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 't' })),
}));

import type { QueueBody, QueueTask } from '../../team-member/MemberQueue';
import { ProjectTeamSection } from './ProjectTeamSection';
import { SharedQueuePanel } from './SharedQueuePanel';
import type { ProjectTeamView } from './useProjectTeam';

const QUEUE_URL = '/api/team/projects/alpha/queue';

function task(issueId: string, overrides: Partial<QueueTask> = {}): QueueTask {
  return { issueId, title: `Title of ${issueId}`, state: 'In Progress', owner: null, ownerRevision: 0, ownerStatus: null, agents: [], decisions: [], ...overrides };
}

function queue(tasks: QueueTask[]): QueueBody {
  return {
    projectKey: 'alpha',
    principal: { kind: 'operator', login: 'octo-host' },
    role: 'operator',
    canAnswer: true,
    generatedAt: '2026-12-14T09:00:00.000Z',
    messages: [],
    assignees: [{ userId: 'u-mate', login: 'octo-teammate' }, { userId: 'u-second', login: 'octo-second' }],
    tasks,
  };
}

type Answer = { status: number; body: unknown } | 'pending';
let queueAnswer: () => Answer;
let ownerAnswer: () => Answer;
let fetchMock: ReturnType<typeof vi.fn>;

function respond(answer: Answer): Promise<Response> {
  if (answer === 'pending') return new Promise<Response>(() => {});
  return Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status }));
}

function posts() {
  return fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
}

function queueReads(): number {
  return fetchMock.mock.calls.filter(([url]) => url === QUEUE_URL).length;
}

function renderPanel(issueId: string | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SharedQueuePanel projectKey="alpha" issueId={issueId} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  queueAnswer = () => ({ status: 200, body: queue([task('PAN-3'), task('PAN-7', { owner: { kind: 'member', userId: 'u-mate', login: 'octo-teammate' }, ownerRevision: 2, ownerStatus: 'active', decisions: [{ decisionId: 'toolu_1', agentId: 'agent-pan-7', kind: 'question', askedAt: '2026-12-14T08:00:00.000Z', questions: [] }] })]) });
  ownerAnswer = () => ({ status: 200, body: { changed: true } });
  fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return respond(ownerAnswer());
    if (url === QUEUE_URL) return respond(queueAnswer());
    if (url === '/api/projects/alpha/team') return respond({ status: 200, body: { state: 'local', signedIn: true } satisfies ProjectTeamView });
    return respond({ status: 404, body: { error: 'not stubbed' } });
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('SharedQueuePanel (PAN-6520)', () => {
  // AC operator-queue-panel.ac1
  it('shows loading, then the empty state, then one row per task with its owner and revision', async () => {
    queueAnswer = () => 'pending';
    const first = renderPanel();
    expect(screen.getByText('Loading the shared queue…')).toBeTruthy();
    first.unmount();

    queueAnswer = () => ({ status: 200, body: queue([]) });
    const second = renderPanel();
    expect(await screen.findByText('No open work in this project.')).toBeTruthy();
    second.unmount();

    queueAnswer = () => ({ status: 200, body: queue([task('PAN-3'), task('PAN-7', { owner: { kind: 'member', userId: 'u-mate', login: 'octo-teammate' }, ownerRevision: 2, ownerStatus: 'active' })]) });
    renderPanel();
    const rows = await screen.findAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('PAN-3');
    expect(rows[0]!.textContent).toContain('Unowned');
    expect(rows[0]!.textContent).toContain('#0');
    expect(rows[1]!.textContent).toContain('octo-teammate');
    expect(rows[1]!.textContent).toContain('#2');
    expect(screen.getByText('Shared queue')).toBeTruthy();
  });

  // AC operator-queue-panel.ac2
  it('Take posts the row revision with the operator once, and Assign to posts the chosen teammate', async () => {
    renderPanel('PAN-7');
    const rows = await screen.findAllByRole('listitem');
    fireEvent.click(rows[0]!.querySelector('button')!);
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]![0]).toBe('/api/team/projects/alpha/issues/PAN-7/owner');
    expect(JSON.parse(String((posts()[0]![1] as RequestInit).body))).toEqual({ expectedRevision: 2, owner: { kind: 'operator' } });

    await waitFor(() => expect((screen.getAllByRole('combobox')[0] as HTMLSelectElement).disabled).toBe(false));
    fireEvent.change(screen.getAllByRole('combobox')[1]!, { target: { value: 'u-second' } });
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1]![0]).toBe('/api/team/projects/alpha/issues/PAN-3/owner');
    expect(JSON.parse(String((posts()[1]![1] as RequestInit).body))).toEqual({ expectedRevision: 0, owner: { kind: 'member', userId: 'u-second' } });
  });

  // AC operator-queue-panel.ac3
  it('a 409 shows the server sentence in an alert and fetches the queue again', async () => {
    ownerAnswer = () => ({ status: 409, body: { error: 'This task changed hands. The queue was refreshed.', code: 'stale-revision' } });
    renderPanel();
    await screen.findAllByRole('listitem');
    const before = queueReads();
    fireEvent.click(screen.getAllByRole('button', { name: 'Take' })[0]!);
    expect((await screen.findByRole('alert')).textContent).toBe('This task changed hands. The queue was refreshed.');
    await waitFor(() => expect(queueReads()).toBe(before + 1));
  });

  it('refreshes the Access log after every ownership attempt, allowed or refused', async () => {
    ownerAnswer = () => ({ status: 409, body: { error: 'This task changed hands. The queue was refreshed.', code: 'stale-revision' } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    render(
      <QueryClientProvider client={client}>
        <SharedQueuePanel projectKey="alpha" issueId={null} />
      </QueryClientProvider>,
    );
    await screen.findAllByRole('listitem');
    fireEvent.click(screen.getAllByRole('button', { name: 'Take' })[0]!);
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['project-team-audit', 'alpha'] }));
  });

  it('shows the error with Try again when the queue cannot be read', async () => {
    queueAnswer = () => ({ status: 503, body: { error: 'Team ownership cannot be read (/x/team-ownership.json). Move the file aside to reset ownership.', code: 'ownership-unavailable' } });
    renderPanel();
    expect((await screen.findByRole('alert')).textContent).toContain('Team ownership cannot be read');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  // AC operator-queue-panel.ac4
  it('lists the issue the dialog was opened from first, marked aria-current', async () => {
    renderPanel('PAN-7');
    const rows = await screen.findAllByRole('listitem');
    expect(rows[0]!.textContent).toContain('PAN-7');
    expect(rows[0]!.getAttribute('aria-current')).toBe('true');
    expect(rows[1]!.getAttribute('aria-current')).toBeNull();
  });

  // AC operator-queue-panel.ac4
  it('a local (unshared) team view renders no Shared queue panel', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ProjectTeamSection projectKey="alpha" issueId="PAN-7" />
      </QueryClientProvider>,
    );
    expect(await screen.findByRole('button', { name: 'Join with an invitation' })).toBeTruthy();
    expect(screen.queryByText('Shared queue')).toBeNull();
    expect(queueReads()).toBe(0);
  });
});
