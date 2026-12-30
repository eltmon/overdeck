/** PAN-7324: the Conversation tab lists everyone who worked on the issue. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { IssueSessionList } from './IssueSessionList';
import type { ActivitySection } from '../CommandDeck/ZoneCOverviewTabs/queries';
import type { IssueConversation } from './useIssueConversations';

const reviewer = { id: 'agent-pan-1-review', role: 'review', status: 'stopped', startedAt: '2026-12-24T10:00:00.000Z' };
const author: IssueConversation = {
  id: 1, name: '20261224-41cb', tmuxSession: 'conv-20261224-41cb', status: 'active', cwd: '/w', issueId: 'PAN-2', title: 'The merge queue',
  createdAt: '2026-12-24T09:00:00.000Z', endedAt: null, lastAttachedAt: null, sessionAlive: true,
  issueWork: { reasons: ['commits'], pullRequests: [71], alsoWorkedOn: ['PAN-2', 'PAN-3'] },
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('IssueSessionList', () => {
  it('lists the agents and the conversations, and opens one of another issue with one click', () => {
    const onSelect = vi.fn();
    render(<IssueSessionList issueId="PAN-1" agents={[reviewer]} conversations={[author]} selectedId={reviewer.id} onSelect={onSelect} />);
    // Who wrote the work comes first (PAN-7489).
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([expect.stringContaining('The merge queue'), expect.stringContaining('Review')]);
    expect(screen.getByTestId('issue-session-agent-pan-1-review')).toHaveAttribute('aria-current', 'true');
    const row = screen.getByTestId('issue-session-20261224-41cb');
    expect(row).toHaveTextContent('The merge queue');
    expect(row).toHaveTextContent('Wrote #71 · also worked on PAN-2, PAN-3');
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith('20261224-41cb');
  });

  it('names a finished agent by what it was, and lists an agent once, with what it did', () => {
    const rowOf = (name: string, reasons: Array<'review' | 'commits'>): IssueConversation => ({ ...author, name, tmuxSession: name, title: null, issueWork: { reasons, pullRequests: [71], alsoWorkedOn: [] } });
    render(<IssueSessionList issueId="PAN-1" agents={[reviewer]} conversations={[rowOf('agent-pan-1', ['commits']), rowOf(reviewer.id, ['review'])]} selectedId={null} onSelect={vi.fn()} />);
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      expect.stringContaining('Work agentWrote #71'), expect.stringContaining('ReviewReviewed #71'),
    ]);
  });

  it('shows no list for one agent, and one for a single conversation', () => {
    const { rerender } = render(<IssueSessionList issueId="PAN-1" agents={[reviewer]} conversations={[]} selectedId={null} onSelect={vi.fn()} />);
    expect(screen.queryByTestId('issue-session-list')).toBeNull();
    rerender(<IssueSessionList issueId="PAN-1" agents={[]} conversations={[author]} selectedId={null} onSelect={vi.fn()} />);
    expect(screen.getByTestId('issue-session-list')).toBeInTheDocument();
  });

  it('PAN-7454: an agent with a section says what it does, and a row without one keeps open or ended', () => {
    const live = { id: 'agent-pan-1', role: 'work', status: 'running', startedAt: '2026-12-24T10:00:00.000Z' };
    const section = (sessionId: string, type: string, overrides: Partial<ActivitySection>): ActivitySection => ({
      type, sessionId, model: 'claude-opus-5-6', startedAt: live.startedAt, duration: null, status: 'running', ...overrides,
    });
    const list = (sections?: ActivitySection[]) => (
      <IssueSessionList issueId="PAN-1" sections={sections} agents={[live, { ...reviewer, status: 'running' }]} conversations={[author]} selectedId={null} onSelect={vi.fn()} />
    );
    const row = (id: string) => screen.getByTestId(`issue-session-${id}`);
    const tone = (id: string) => row(id).querySelector('[data-tone]')?.getAttribute('data-tone');

    const { rerender } = render(list());
    expect(row(live.id)).toHaveTextContent(/open · started/);
    expect(tone(live.id)).toBe('quiet');

    rerender(list([
      section(live.id, 'work', { presence: 'idle', runningBackgroundTaskCount: 1 }),
      section(reviewer.id, 'review', { presence: 'active' }),
    ]));
    expect(row(live.id)).toHaveTextContent(/waiting for a command it started · started/);
    expect(row(reviewer.id)).toHaveTextContent(/working · started/);
    expect(tone(reviewer.id)).toBe('live');
    expect(row('20261224-41cb')).toHaveTextContent(/open · started/);

    rerender(list([section(live.id, 'planning', { presence: 'ended', status: 'completed', planningComplete: true }), section(reviewer.id, 'review', { presence: 'idle' })]));
    expect(row(live.id)).toHaveTextContent(/ended · plan finalized · started/);
    expect(row(reviewer.id)).toHaveTextContent(/idle · started/);
    expect(tone(reviewer.id)).toBe('quiet');
  });

  it('PAN-8031: names the harness and model of each agent, when a live one was last active, and when an ended one started', () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000 - 5_000).toISOString();
    const live = { id: 'agent-pan-1', role: 'work', status: 'running', harness: 'claude-code', model: 'claude-opus-5-6', startedAt: minutesAgo(180), lastActivity: minutesAgo(2) };
    const ended = { ...reviewer, harness: 'codex', model: 'gpt-5.6', startedAt: minutesAgo(60), lastActivity: minutesAgo(30) };
    const strange = { ...reviewer, id: 'agent-pan-1-test', role: 'test', harness: 'from-the-future', model: 'gpt-5.6' };
    const section: ActivitySection = { type: 'work', sessionId: live.id, model: live.model, startedAt: live.startedAt, duration: null, status: 'running', presence: 'active' };
    const list = (presence: 'active' | 'ended') => (
      <IssueSessionList issueId="PAN-1" sections={[{ ...section, presence }]} agents={[live, ended, strange]} conversations={[]} selectedId={null} onSelect={vi.fn()} />
    );
    const row = (id: string) => screen.getByTestId(`issue-session-${id}`);

    const { rerender } = render(list('active'));
    expect(row(live.id)).toHaveTextContent('Claude Code · opus-5-6');
    expect(row(live.id)).toHaveTextContent(/working · active 2m ago$/);
    expect(within(row(live.id)).getByTitle('started 3h ago')).toHaveTextContent('active 2m ago');
    expect(row(ended.id)).toHaveTextContent('Codex · gpt-5.6');
    expect(row(ended.id)).toHaveTextContent(/started 1h ago$/);
    expect(row(ended.id)).not.toHaveTextContent('active');
    expect(row(strange.id)).toHaveTextContent('· gpt-5.6');
    expect(row(strange.id)).not.toHaveTextContent('from-the-future');

    // The server saw the session end before the agent's own row says so.
    rerender(list('ended'));
    expect(row(live.id)).toHaveTextContent(/started 3h ago$/);
  });

  it('says why each conversation is there, and shows its harness and model (PAN-8029)', () => {
    const { issueWork: _work, ...plain } = author;
    const rows: IssueConversation[] = [
      { ...plain, name: '@studio/1', issueId: 'PAN-1', origin: 'linked', machineLabel: 'studio.local', harness: 'claude-code', model: 'claude-sonnet-5-5' },
      { ...plain, name: 'in-web', issueId: null, checkout: 'web', harness: 'codex', model: 'gpt-5.6' },
      { ...plain, name: 'in-home', issueId: null, checkout: '' },
      { ...author, name: 'wrote' },
      { ...plain, name: 'linked', issueId: 'PAN-1' },
    ];
    const onSelect = vi.fn();
    render(<IssueSessionList issueId="PAN-1" agents={[]} conversations={rows} selectedId={null} onSelect={onSelect} />);
    const row = (name: string) => screen.getByTestId(`issue-session-${name}`);
    expect(row('@studio/1')).toHaveTextContent('On studio · names PAN-1');
    expect(row('@studio/1')).toHaveTextContent('Claude Code · ');
    expect(row('@studio/1')).toHaveTextContent(/sonnet/i);
    expect(row('in-web')).toHaveTextContent('Ran in the web checkout');
    expect(row('in-web')).toHaveTextContent(/Codex · .*5\.6/);
    expect(row('in-home')).toHaveTextContent('Started in this workspace');
    expect(row('wrote')).toHaveTextContent('Wrote #71');
    expect(row('linked')).toHaveTextContent('Linked to this issue');
    fireEvent.click(row('in-web'));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('in-web');
  });

  it.each([['one agent', [reviewer]], ['no session', []]])('links a conversation with %s too (PAN-8029)', async (_name, agents) => {
    const { issueWork: _work, ...plain } = author;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => Response.json(String(input) === '/api/conversations' ? [{ ...plain, issueId: null }] : {}));
    vi.stubGlobal('fetch', fetchMock);
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <IssueSessionList issueId="PAN-1" agents={agents} conversations={[]} selectedId={null} onSelect={vi.fn()} />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId('issue-session-list')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Link a conversation' }));
    const candidate = await screen.findByTestId('link-candidate-20261224-41cb');
    fireEvent.click(within(candidate).getByRole('button', { name: 'Link' }));
    await waitFor(() => expect(screen.queryByTestId('link-conversation-panel')).toBeNull());
    expect(fetchMock.mock.calls.some(([url, init]) => String(url) === '/api/conversations/20261224-41cb/issue' && init?.method === 'PATCH')).toBe(true);
  });
});
