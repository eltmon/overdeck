/** PAN-7978: what a person does on one issue's page stays with that issue. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { INITIAL_READ_MODEL_STATE, type AgentSnapshot } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DialogProvider } from '../DialogProvider';
import { useDashboardStore } from '../../lib/store';
import { useUiMode } from '../../lib/simple/uiMode';
import { useComposerDrafts } from '../../lib/simple/composerDrafts';
import { pickupStateAnswer } from '../../test-utils/pickupStateAnswer';
import { HomeSwitch } from './HomeSwitch';

vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));
vi.mock('../../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));
vi.mock('./SimpleActivityFeed', () => ({ SimpleActivityFeed: () => null }));
vi.mock('./SimpleBrowserTabs', () => ({ SimpleBrowserTabs: () => null }));

const issue = (identifier: string) => ({
  id: identifier, identifier, title: `Title of ${identifier}`, status: 'Todo', priority: 2, labels: [], url: '', state: 'unstarted', hasPlan: true,
});
const workAgent = (issueId: string): AgentSnapshot => ({ id: `agent-${issueId.toLowerCase()}`, issueId, status: 'running', role: 'work' });

let posts: Array<{ url: string; answer: (response: Response) => void }>;
const open = (issueId: string) => act(() => useUiMode.getState().openSimpleIssue(issueId));
const box = () => screen.getByPlaceholderText(/Say something to the agent/) as HTMLInputElement;
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
const send = () => fireEvent.click(screen.getByRole('button', { name: 'Send' }));

function show(agents: AgentSnapshot[] = []) {
  useDashboardStore.setState({
    ...INITIAL_READ_MODEL_STATE,
    issuesRaw: [issue('PAN-1'), issue('PAN-2')].map((row) => ({ ...row, hasPlan: true })),
    agentsById: Object.fromEntries(agents.map((agent) => [agent.id, agent])),
    derivedIssueStateByIssueId: {},
    backendPanesById: {},
  } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><DialogProvider><HomeSwitch advanced={null} /></DialogProvider></QueryClientProvider>);
}

describe('the simple issue page belongs to one issue', () => {
  beforeEach(() => {
    posts = [];
    useComposerDrafts.setState({ byIssue: {} });
    useUiMode.setState({ mode: 'simple', simpleIssueId: 'PAN-1' });
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => (init?.method === 'POST'
      ? new Promise<Response>((answer) => { posts.push({ url: String(input), answer }); })
      : Promise.resolve(String(input).startsWith('/api/backlog/issue-state') ? pickupStateAnswer() : Response.json({})))));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('a start that is pending on one issue leaves the button of the next usable', async () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    open('PAN-2');
    expect(screen.getByRole('heading', { name: 'Title of PAN-2' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start work' })).toBeEnabled();
  });

  it('a text typed on one issue is not on the next, and is there again on return', () => {
    show([workAgent('PAN-1'), workAgent('PAN-2')]);
    type('use the blue one');
    open('PAN-2');
    expect(box()).toHaveValue('');
    open('PAN-1');
    expect(box()).toHaveValue('use the blue one');
  });

  it('a text that could not be sent stays in the box', async () => {
    show([workAgent('PAN-1')]);
    type('use the blue one');
    send();
    await waitFor(() => expect(posts).toHaveLength(1));
    await act(async () => { posts[0]!.answer(Response.json({ error: 'agent is gone' }, { status: 500 })); });
    expect(await screen.findByText('agent is gone')).toBeInTheDocument();
    expect(box()).toHaveValue('use the blue one');
  });

  it('a text that was sent leaves its own box, also when another issue is open by then', async () => {
    show([workAgent('PAN-1'), workAgent('PAN-2')]);
    type('use the blue one');
    send();
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.url).toBe('/api/agents/agent-pan-1/tell');
    open('PAN-2');
    type('something else');
    await act(async () => { posts[0]!.answer(Response.json({})); });
    expect(box()).toHaveValue('something else');
    open('PAN-1');
    await waitFor(() => expect(box()).toHaveValue(''));
  });

  it('a text typed while the one before is being sent is kept', async () => {
    show([workAgent('PAN-1')]);
    type('first');
    send();
    await waitFor(() => expect(posts).toHaveLength(1));
    type('second');
    await act(async () => { posts[0]!.answer(Response.json({})); });
    expect(box()).toHaveValue('second');
  });

  it('a new question of the agent is open after the one before was answered', async () => {
    const asking = (toolUseId: string, question: string): AgentSnapshot => ({
      ...workAgent('PAN-1'), pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'],
      pendingAskUserQuestion: { toolUseId, askedAt: '2026-12-29T12:00:00.000Z', questions: [{ question, options: [{ label: 'Red' }, { label: 'Blue' }] }] },
    } as AgentSnapshot);
    show([asking('tu-1', 'Which color?')]);
    fireEvent.click(screen.getByText('Red'));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    await act(async () => { posts[0]!.answer(Response.json({})); });
    expect(screen.queryByText('Which color?')).toBeNull();
    act(() => useDashboardStore.setState({ agentsById: { 'agent-pan-1': asking('tu-2', 'Which size?') } } as never));
    expect(screen.getByText('Which size?')).toBeInTheDocument();
  });
});
