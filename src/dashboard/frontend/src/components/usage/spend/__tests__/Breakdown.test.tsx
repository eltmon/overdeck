import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { registerDrawerHost } from '../../../../lib/openIssue';
import { useDashboardStore } from '../../../../lib/store';
import { spendAnswer } from '../../__tests__/spendFixture';
import type { UsageSpendAnswer } from '../../usageTypes';
import { Breakdown, type BreakdownProps } from '../Breakdown';

// PAN-6056 WI-20: the breakdown tables.

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

function show(props: Partial<BreakdownProps> = {}, data: UsageSpendAnswer = spendAnswer()) {
  return render(
    <Breakdown data={data} metric="cost" hourly={false} breakdown="model" focus={null} onBreakdown={vi.fn()} {...props} />,
  );
}

describe('Breakdown', () => {
  it('preselects the URL tab and highlights the focused row', () => {
    show({ breakdown: 'issue', focus: 'PAN-123' });
    expect(within(screen.getByRole('tablist', { name: 'Breakdown' })).getByRole('tab', { name: 'Issue' }).getAttribute('aria-selected')).toBe('true');
    const row = screen.getByTestId('breakdown-issue-PAN-123');
    expect(row.getAttribute('data-focused')).toBe('true');
    expect(row.className).toContain('bg-accent');
    expect(screen.getByTestId('breakdown-issue-CONVERSATIONS').getAttribute('data-focused')).toBeNull();
  });

  it('opens the drawer over the page from the ID and from the title (PAN-8027)', () => {
    const unregister = registerDrawerHost();
    window.history.replaceState(null, '', '/usage');
    useDashboardStore.setState({ issuesRaw: [{ id: 'PAN-123', identifier: 'PAN-123', title: 'The costly one' }] });
    show({ breakdown: 'issue' });
    for (const name of ['PAN-123', 'The costly one']) {
      fireEvent.click(within(screen.getByTestId('breakdown-issue-PAN-123')).getByRole('button', { name }));
      expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-123');
      expect(window.location.pathname).toBe('/usage');
      act(() => useDashboardStore.getState().closeIssue());
    }
    act(() => useDashboardStore.setState({ issuesRaw: [] }));
    unregister();
  });

  it('shows PLAN, PLAN N% or no badge from the plan share', () => {
    const data = spendAnswer();
    data.breakdowns.project = [
      { project: 'all-plan', cost: 3, tokens: 1, share: 0.5, weekCost: 1, planShare: 1, prefixes: [] },
      { project: 'part-plan', cost: 2, tokens: 1, share: 0.3, weekCost: 1, planShare: 0.4, prefixes: [] },
      { project: 'api-only', cost: 1, tokens: 1, share: 0.2, weekCost: 1, planShare: 0, prefixes: [] },
    ];
    show({ breakdown: 'project' }, data);
    const badge = (project: string) => within(screen.getByTestId(`breakdown-project-${project}`)).queryByTestId('plan-badge')?.textContent ?? null;
    expect(badge('all-plan')).toBe('PLAN');
    expect(badge('part-plan')).toBe('PLAN 40%');
    expect(badge('api-only')).toBeNull();
  });

  it('labels the last tab Hour for 24h and switches tabs through the callback', () => {
    const onBreakdown = vi.fn();
    show({ hourly: true, onBreakdown });
    const tabs = within(screen.getByRole('tablist', { name: 'Breakdown' })).getAllByRole('tab').map((tab) => tab.textContent);
    expect(tabs).toEqual(['Model', 'Project', 'Issue', 'Hour']);
    fireEvent.click(screen.getByRole('tab', { name: 'Hour' }));
    expect(onBreakdown).toHaveBeenCalledWith('bucket');
  });

  it('marks unpriced and inferred models and opens a model', () => {
    const onModel = vi.fn();
    show({ onModel });
    const row = screen.getByTestId('breakdown-model-future-model-x');
    expect(row.textContent).toContain('inferred');
    expect(row.textContent).toContain('*');
    fireEvent.click(row);
    expect(onModel).toHaveBeenCalledWith('future-model-x');
  });

  it('focuses a project row by one of its issue prefixes', () => {
    show({ breakdown: 'project', focus: 'PAN' });
    expect(screen.getByTestId('breakdown-project-overdeck').getAttribute('data-focused')).toBe('true');
    expect(screen.getByTestId('breakdown-project-myn').getAttribute('data-focused')).toBeNull();
  });

  it('shows advisor calls on a model as a row of their own (PAN-7459)', () => {
    const data = spendAnswer();
    const [request] = data.breakdowns.model;
    data.breakdowns.model = [{ ...request!, cost: 300 }, { ...request!, rank: 2, advisor: true, cost: 195 }];
    show({}, data);
    expect(screen.getByTestId('breakdown-model-claude-sonnet-4-6').textContent).not.toContain('advisor');
    expect(screen.getByTestId('breakdown-model-claude-sonnet-4-6').textContent).toContain('300');
    const advisor = screen.getByTestId('breakdown-model-claude-sonnet-4-6-advisor');
    expect(within(advisor).getByText('advisor')).toBeTruthy();
    expect(advisor.textContent).toContain('195');
  });

  it('marks only a day whose cost is a lower bound, and only on Cost (PAN-7459)', () => {
    const data = spendAnswer();
    data.breakdowns.bucket = data.breakdowns.bucket.map((bucket, i) => (i === 1 ? { ...bucket, total: { ...bucket.total, unknownCacheWrite: 1_500_000 } } : bucket));
    const { unmount } = show({ breakdown: 'bucket' }, data);
    const marked = screen.getAllByText(/≥/);
    expect(marked).toHaveLength(1);
    expect(marked[0]!.getAttribute('title')).toBe('At least this much: 1.5M cache-write tokens have no recorded duration, so they count at the lower 5-minute price.');
    unmount();
    show({ breakdown: 'bucket', metric: 'tokens' }, data);
    expect(screen.queryByText(/≥/)).toBeNull();
  });
});
