import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GodViewActivityEvent } from '../../../hooks/useGodViewSocket';
import { useDashboardStore } from '../../../lib/store';
import { ActivityFeed } from '../ActivityFeed';

// Only the store fills the feed here; feed-link.test.tsx covers the rows of the REST answer.
vi.mock('@tanstack/react-query', async (original) => ({
  ...(await original<typeof import('@tanstack/react-query')>()),
  useQuery: () => ({ data: undefined }),
}));

const event = (id: string, message: string, over: Partial<GodViewActivityEvent> = {}): GodViewActivityEvent => ({
  id, message, timestamp: `2026-12-29T12:00:0${id}.000Z`, source: 'work', level: 'info', ...over,
});
const seed = (recentActivity: GodViewActivityEvent[]) =>
  useDashboardStore.setState({ recentActivity, observationsByIssueId: {} } as Partial<ReturnType<typeof useDashboardStore.getState>>);
const messages = (container: HTMLElement) => [...container.querySelectorAll('[data-issue]')].map((row) => row.querySelector('span[title]:last-child')?.textContent);

describe('ActivityFeed', () => {
  beforeEach(() => seed([]));

  it('shows a new event of the store as a new row and keeps the rows it had', () => {
    const first = event('1', 'Work started');
    seed([first]);
    const { container } = render(<ActivityFeed />);
    const firstRow = screen.getByText('Work started').closest('[data-issue]');
    expect(messages(container)).toEqual(['Work started']);

    act(() => seed([event('2', 'Review started'), first]));

    expect(messages(container)).toEqual(['Review started', 'Work started']);
    expect(screen.getByText('Work started').closest('[data-issue]')).toBe(firstRow);
  });

  it('shows all rows without an issue', () => {
    seed([event('2', 'Other', { issueId: 'PAN-777' }), event('1', 'Mine', { issueId: 'PAN-866' })]);
    const { container } = render(<ActivityFeed />);
    expect(messages(container)).toEqual(['Other', 'Mine']);
  });

  it('shows only the rows of its issue, also when only the agent names it, and takes new ones', () => {
    const rows = [
      event('4', 'By another agent', { agentId: 'agent-pan-777' }),
      event('3', 'By its agent', { agentId: 'agent-pan-866' }),
      event('2', 'Of another issue', { agentId: 'agent-pan-866', issueId: 'PAN-777' }),
      event('1', 'Of the issue', { issueId: 'pan-866' }),
    ];
    seed(rows);
    const { container } = render(<ActivityFeed issueId="PAN-866" />);
    expect(messages(container)).toEqual(['By its agent', 'Of the issue']);

    act(() => seed([event('6', 'Elsewhere', { issueId: 'PAN-777' }), event('5', 'New for the issue', { issueId: 'PAN-866' }), ...rows]));

    expect(messages(container)).toEqual(['New for the issue', 'By its agent', 'Of the issue']);
  });
});
