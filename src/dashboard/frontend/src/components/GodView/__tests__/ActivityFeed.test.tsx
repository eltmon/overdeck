import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

  describe('pressing a feed row', () => {
    const first = event('1', 'Work started', { issueId: 'PAN-120' });
    const next = event('2', 'Review started', { issueId: 'PAN-102' });
    const pointer = { pointerId: 7, isPrimary: true, button: 0 };

    beforeEach(() => {
      vi.useFakeTimers();
      seed([first]);
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    it('holds rows during a press and shows the latest distinct events after the click', () => {
      const select = vi.fn();
      const { container } = render(<ActivityFeed onIssueSelect={select} />);
      const title = screen.getByText(first.message);
      fireEvent.pointerDown(title, pointer);
      act(() => seed([next, first]));
      fireEvent.pointerUp(window, { pointerId: 8 });
      fireEvent.pointerCancel(window, { pointerId: 8 });
      act(() => vi.advanceTimersToNextFrame());
      expect(messages(container)).toEqual([first.message]);
      act(() => seed([next, event('3', 'Approved'), next, first]));
      fireEvent.pointerUp(title, pointer);
      expect(messages(container)).toEqual([first.message]);
      expect(select).not.toHaveBeenCalled();
      fireEvent.click(title);
      expect(select.mock.calls).toEqual([['PAN-120']]);
      act(() => vi.advanceTimersToNextFrame());
      expect(messages(container)).toEqual(['Approved', next.message, first.message]);
      expect(screen.getByText(first.message)).toBe(title);
    });

    it.each(['cancel', 'blur', 'outside release'])('releases without opening on %s', (end) => {
      const select = vi.fn();
      const { container } = render(<ActivityFeed onIssueSelect={select} />);
      fireEvent.pointerDown(screen.getByText(first.message), pointer);
      act(() => seed([next, first]));
      expect(messages(container)).toEqual([first.message]);
      if (end === 'blur') fireEvent.blur(window);
      else if (end === 'cancel') fireEvent.pointerCancel(window, pointer);
      else fireEvent.pointerUp(document.body, pointer);
      act(() => vi.advanceTimersToNextFrame());
      expect(messages(container)).toEqual([next.message, first.message]);
      expect(select).not.toHaveBeenCalled();
    });

    it('keeps updating for issue-less rows and secondary presses', () => {
      const select = vi.fn();
      const system = event('3', 'Heartbeat');
      seed([system, first]);
      const { container } = render(<ActivityFeed onIssueSelect={select} />);
      const title = screen.getByText(first.message);
      fireEvent.pointerDown(title, { ...pointer, button: 2 });
      fireEvent.pointerDown(title, { ...pointer, isPrimary: false });
      fireEvent.pointerDown(screen.getByText(system.message), pointer);
      act(() => seed([system, next, first]));
      expect(messages(container)).toEqual([system.message, next.message, first.message]);
      fireEvent.click(screen.getByText(system.message));
      expect(select).not.toHaveBeenCalled();
    });

    it('removes the press listeners on unmount', () => {
      const { unmount } = render(<ActivityFeed />);
      const add = vi.spyOn(window, 'addEventListener');
      const remove = vi.spyOn(window, 'removeEventListener');
      fireEvent.pointerDown(screen.getByText(first.message), pointer);
      unmount();
      for (const type of ['pointerup', 'pointercancel', 'blur']) {
        const listener = add.mock.calls.find(([name]) => name === type);
        expect(listener).toBeDefined();
        expect(remove.mock.calls).toContainEqual(listener);
      }
    });
  });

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
