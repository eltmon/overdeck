import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DerivedIssueState } from '@overdeck/contracts';
import { useDashboardStore } from '../../lib/store';
import { IssueStateLine } from './IssueStateLine';

const NOW = Date.parse('2026-12-27T12:00:00Z');
const MIN = 60_000;

function seed(derived: Partial<DerivedIssueState> | null, createdAt: string | null = new Date(NOW - 28 * 60 * MIN).toISOString(), status = 'In Progress') {
  useDashboardStore.setState({
    derivedIssueStateByIssueId: derived ? { 'PAN-1': { issueId: 'PAN-1', state: 'in-review', ...derived } } : {},
    issuesRaw: createdAt === null ? [] : [{ id: '1', identifier: 'PAN-1', title: 'T', status, priority: 0, labels: [], url: '', createdAt, updatedAt: createdAt }],
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
}
const APPROVED = { url: 'u', number: 8, reviewState: 'approved', checks: 'pending', mergeable: true, approvedAtHead: true, checksLeft: 2 } as const;
const inTests = (minutes: number | null, usual?: number): Partial<DerivedIssueState> => ({
  pr: APPROVED, times: { spans: [{ step: 'tests', from: minutes === null ? null : NOW - minutes * MIN }], ...(usual ? { usual: { tests: usual * MIN } } : {}) },
});
const time = () => screen.getByTestId('issue-state-time');

describe('IssueStateLine (PAN-7616)', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  it('says the state, the time in it and how long the issue is open; a time is never cut', () => {
    seed(inTests(12));
    render(<IssueStateLine issueId="PAN-1" standing={null} extra={['opus-5-5']} />);
    const words = screen.getByTestId('issue-state-words');
    expect(words).toHaveTextContent(/^Approved, 2 tests left$/);
    expect(screen.getByTestId('issue-state-extra')).toHaveTextContent(/^opus-5-5$/);
    expect(words).toHaveClass('truncate', 'min-w-0');
    expect(time()).toHaveTextContent(/^12m$/);
    expect(screen.getByTestId('issue-open-time')).toHaveTextContent(/^open 1d 4h$/);
    expect(time().parentElement).toBe(screen.getByTestId('issue-open-time').parentElement);
    expect(time().parentElement).toHaveClass('shrink-0', 'whitespace-nowrap');
  });

  it('follows the clock by itself', () => {
    seed(inTests(12));
    render(<IssueStateLine issueId="PAN-1" standing={null} />);
    act(() => { vi.advanceTimersByTime(MIN); });
    expect(time()).toHaveTextContent(/^13m$/);
  });

  it('leaves out a time nobody knows (PAN-7647)', () => {
    seed(inTests(null), null);
    const { container, unmount } = render(<IssueStateLine issueId="PAN-1" standing={null} />);
    expect(container.textContent).toBe('Approved, 2 tests left');
    expect(screen.queryByTestId('issue-state-time')).toBeNull();
    expect(screen.queryByTestId('issue-open-time')).toBeNull();
    unmount();
    seed(inTests(null));
    render(<IssueStateLine issueId="PAN-1" standing={null} />);
    expect(screen.queryByTestId('issue-state-time')).toBeNull();
    expect(screen.getByTestId('issue-open-time')).toHaveTextContent(/^open 1d 4h$/);
  });

  it('has a dot before the open time only where no time in the state stands between (PAN-7647)', () => {
    const dotted = () => screen.getByTestId('issue-open-time').parentElement!.className.includes('dotted');
    seed(inTests(12));
    const { unmount } = render(<IssueStateLine issueId="PAN-1" standing={null} />);
    expect(dotted()).toBe(false);
    unmount();
    seed(inTests(null));
    render(<IssueStateLine issueId="PAN-1" standing={null} />);
    expect(dotted()).toBe(true);
  });

  it('takes the open time from the list of the row while the store has no such issue (PAN-7647)', () => {
    const opened = { createdAt: new Date(NOW - 264 * 24 * 60 * MIN).toISOString() };
    seed({ state: 'planned' }, null);
    const { unmount } = render(<IssueStateLine issueId="PAN-1" standing={null} opened={opened} />);
    expect(screen.getByTestId('issue-open-time')).toHaveTextContent(/^open 264d 0h$/);
    unmount();
    seed({ state: 'planned' });
    render(<IssueStateLine issueId="PAN-1" standing={null} opened={opened} />);
    expect(screen.getByTestId('issue-open-time')).toHaveTextContent(/^open 1d 4h$/);
  });

  it.each([[25, 12, true], [23, 12, false], [2500, undefined, false]])('%d minutes with a usual time of %s: strong %s, without a signal color', (minutes, usual, strong) => {
    seed(inTests(minutes, usual));
    render(<IssueStateLine issueId="PAN-1" standing={null} />);
    expect(time().className.includes('--thread-strong-weight')).toBe(strong);
    expect(time().classList.contains('text-foreground')).toBe(strong);
    expect(time().className).not.toMatch(/state-|warning|destructive|activity|success/);
  });

  it('says "Needs you" when somebody asks, with the state as its hover text', () => {
    seed({ ...inTests(12), attention: 'needs-you' });
    render(<IssueStateLine issueId="PAN-1" standing={null} lead={<b>PAN-1</b>} />);
    const first = screen.getByText('Needs you');
    expect(first).toHaveClass('text-state-needs-you');
    expect(first).toHaveAttribute('title', 'Approved, 2 tests left');
    expect(time()).toHaveTextContent('12m');
  });

  it('has no time in this state for an issue in the backlog, nor for a closed one', () => {
    seed({ state: 'backlog' }, undefined, 'Todo');
    const { unmount } = render(<IssueStateLine issueId="PAN-1" standing={null} />);
    expect(screen.getByTestId('issue-state-words')).toHaveTextContent(/^Not started$/);
    expect(screen.queryByTestId('issue-state-time')).toBeNull();
    unmount();
    seed({ state: 'closed' });
    render(<IssueStateLine issueId="PAN-1" standing={null} />);
    expect(screen.queryByTestId('issue-state-time')).toBeNull();
    expect(screen.queryByTestId('issue-open-time')).toBeNull();
  });
});
