/** PAN-7324: the Conversation tab lists everyone who worked on the issue. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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

afterEach(cleanup);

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
});
