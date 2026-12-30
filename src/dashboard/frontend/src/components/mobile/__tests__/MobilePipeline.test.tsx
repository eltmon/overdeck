import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useConnectionState } from '../../../lib/connectionState';
import { useDashboardStore } from '../../../lib/store';
import type { DerivedIssueState, Issue } from '../../../types';
import { MobilePipeline } from '../MobilePipeline';

function issue(overrides: Partial<Issue>): Issue {
  return {
    id: overrides.identifier ?? 'PAN-0',
    identifier: overrides.identifier ?? 'PAN-0',
    title: overrides.title ?? 'Issue title',
    status: overrides.status ?? 'Todo',
    priority: overrides.priority ?? 4,
    labels: overrides.labels ?? [],
    url: `https://example.com/${overrides.identifier ?? 'PAN-0'}`,
    createdAt: '2026-05-18T00:00:00.000Z',
    updatedAt: '2026-05-18T00:00:00.000Z',
    ...overrides,
  };
}

describe('MobilePipeline', () => {
  beforeEach(() => {
    useDashboardStore.setState({
      issuesRaw: [],
      derivedIssueStateByIssueId: {},
      agentsById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useConnectionState.setState({ hasSnapshot: false, liveSnapshot: false });
  });

  it('renders the skeleton (aria-busy, text Loading pipeline…) when hasSnapshot is false', () => {
    const { container } = render(<MobilePipeline onOpen={vi.fn()} />);
    const skeleton = container.querySelector('[data-component="mobile-pipeline-skeleton"]');
    expect(skeleton).toBeInTheDocument();
    expect(skeleton?.getAttribute('aria-busy')).toBe('true');
    expect(screen.getByText('Loading pipeline…')).toBeInTheDocument();
  });

  it('renders the skeleton, not "No active issues.", for a cached snapshot with no issues before a live snapshot', () => {
    useConnectionState.setState({ hasSnapshot: true, liveSnapshot: false });
    const { container } = render(<MobilePipeline onOpen={vi.fn()} />);
    expect(container.querySelector('[data-component="mobile-pipeline-skeleton"]')).toBeInTheDocument();
    expect(screen.queryByText('No active issues.')).not.toBeInTheDocument();
  });

  it('renders "No active issues." after a live snapshot with no active issues', () => {
    useConnectionState.setState({ hasSnapshot: true, liveSnapshot: true });
    const { container } = render(<MobilePipeline onOpen={vi.fn()} />);
    expect(screen.getByText('No active issues.')).toBeInTheDocument();
    expect(container.querySelector('[data-component="mobile-empty-state"]')?.textContent).toContain('No active issues.');
    expect(container.querySelector('[data-component="mobile-pipeline-skeleton"]')).not.toBeInTheDocument();
  });

  it('renders cached issues before the live snapshot when the cache has active issues', () => {
    useConnectionState.setState({ hasSnapshot: true, liveSnapshot: false });
    useDashboardStore.setState({
      issuesRaw: [issue({ identifier: 'PAN-40', title: 'Cached work' })],
      derivedIssueStateByIssueId: {
        'PAN-40': { issueId: 'PAN-40', state: 'working' },
      } satisfies Record<string, DerivedIssueState>,
      agentsById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    render(<MobilePipeline onOpen={vi.fn()} />);
    expect(document.querySelector('[data-issue-id="PAN-40"]')).toBeInTheDocument();
  });

  it('renders the live issues after a stripped cache is replaced by a live snapshot', () => {
    useConnectionState.setState({ hasSnapshot: true, liveSnapshot: true });
    useDashboardStore.setState({
      issuesRaw: [issue({ identifier: 'PAN-41', title: 'Live work' })],
      derivedIssueStateByIssueId: {
        'PAN-41': { issueId: 'PAN-41', state: 'working' },
      } satisfies Record<string, DerivedIssueState>,
      agentsById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    render(<MobilePipeline onOpen={vi.fn()} />);
    expect(document.querySelector('[data-issue-id="PAN-41"]')).toBeInTheDocument();
  });

  it('shows the project, the state words, the time in the state and the time open, and no time of the last change (PAN-7616)', () => {
    const now = Date.parse('2026-12-27T12:00:00Z');
    vi.useFakeTimers({ now });
    try {
      useConnectionState.setState({ hasSnapshot: true, liveSnapshot: true });
      useDashboardStore.setState({
        issuesRaw: [issue({
          identifier: 'PAN-30', title: 'With project', project: { id: 'p', name: 'overdeck', color: '' },
          createdAt: new Date(now - 28 * 3_600_000).toISOString(), updatedAt: new Date(now - 5 * 60_000).toISOString(),
          pipelineMembership: { available: true, inPipeline: true, bucket: 'post_merge_limbo', labelDrift: null },
        })],
        derivedIssueStateByIssueId: {
          'PAN-30': { issueId: 'PAN-30', state: 'merged', closeOut: { status: 'not-live' }, times: { spans: [{ step: 'restart', from: now - 187 * 60_000 }] } },
        } satisfies Record<string, DerivedIssueState>,
        agentsById: {},
      } as Parameters<typeof useDashboardStore.setState>[0]);

      render(<MobilePipeline onOpen={vi.fn()} />);
      const row = document.querySelector('[data-issue-id="PAN-30"]') as HTMLElement;
      expect(row.textContent).toContain('overdeck');
      expect(within(row).getByTestId('issue-state-words').textContent).toBe('Merged, waits for a restart');
      expect(within(row).getByTestId('issue-state-time')).toHaveTextContent(/^3h 7m$/);
      expect(within(row).getByTestId('issue-open-time')).toHaveTextContent(/^open 1d 4h$/);
      expect(row.textContent).not.toMatch(/ago/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders non-empty board phases in order and omits the closed issue and the empty ready section', () => {
    useConnectionState.setState({ hasSnapshot: true });
    useDashboardStore.setState({
      issuesRaw: [
        issue({ identifier: 'PAN-1', title: 'Active work' }),
        issue({ identifier: 'PAN-2', title: 'In review' }),
        issue({ identifier: 'PAN-3', title: 'Ready to ship' }),
        issue({ identifier: 'PAN-4', title: 'Planned work' }),
        issue({ identifier: 'PAN-5', title: 'Closed work', stateType: 'completed' }),
      ],
      derivedIssueStateByIssueId: {
        'PAN-1': { issueId: 'PAN-1', state: 'working' },
        'PAN-2': { issueId: 'PAN-2', state: 'in-review' },
        'PAN-3': { issueId: 'PAN-3', state: 'ready' },
        'PAN-4': { issueId: 'PAN-4', state: 'planned' },
      } satisfies Record<string, DerivedIssueState>,
      agentsById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    render(<MobilePipeline onOpen={vi.fn()} />);

    const phaseSections = Array.from(document.querySelectorAll('section[data-phase]'));
    expect(phaseSections.map((el) => el.getAttribute('data-phase'))).toEqual(['ship', 'review', 'work', 'plan']);
    expect(screen.queryByText('Closed work')).not.toBeInTheDocument();
  });

  it('says "Needs you" once: as the word of a needs-attention row, as a mark while only the agent asks (PAN-8028)', () => {
    useConnectionState.setState({ hasSnapshot: true });
    useDashboardStore.setState({
      issuesRaw: [
        issue({ identifier: 'PAN-10', title: 'Needs attention' }),
        issue({ identifier: 'PAN-11', title: 'Agent waiting' }),
        issue({ identifier: 'PAN-12', title: 'Plain working' }),
      ],
      derivedIssueStateByIssueId: {
        'PAN-10': { issueId: 'PAN-10', state: 'working', attention: 'needs-you' },
        'PAN-11': { issueId: 'PAN-11', state: 'working' },
        'PAN-12': { issueId: 'PAN-12', state: 'working' },
      } satisfies Record<string, DerivedIssueState>,
      agentsById: {
        'agent-11': {
          id: 'agent-11',
          issueId: 'PAN-11',
          role: 'work',
          status: 'running',
          model: 'opus',
          runtime: 'claude-code',
          startedAt: '2026-05-18T01:00:00.000Z',
          consecutiveFailures: 0,
          killCount: 0,
          hasPendingQuestion: true,
          pendingQuestionCount: 1,
        },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);

    render(<MobilePipeline onOpen={vi.fn()} />);

    const row10 = document.querySelector('[data-issue-id="PAN-10"]') as HTMLElement;
    const row11 = document.querySelector('[data-issue-id="PAN-11"]') as HTMLElement;
    const row12 = document.querySelector('[data-issue-id="PAN-12"]') as HTMLElement;
    expect(within(row10).getAllByText('Needs you')).toHaveLength(1);
    expect(within(row10).getByTestId('issue-state-words')).toHaveTextContent(/^Needs you$/);
    expect(within(row11).getAllByText('Needs you')).toHaveLength(1);
    expect(within(row11).getByTestId('issue-state-words')).toHaveTextContent(/^Building$/);
    expect(within(row12).queryByText('Needs you')).not.toBeInTheDocument();
  });

  it('calls onOpen with the tapped issue identifier', () => {
    useConnectionState.setState({ hasSnapshot: true });
    useDashboardStore.setState({
      issuesRaw: [issue({ identifier: 'PAN-20', title: 'Tap me' })],
      derivedIssueStateByIssueId: {
        'PAN-20': { issueId: 'PAN-20', state: 'working' },
      } satisfies Record<string, DerivedIssueState>,
      agentsById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    const onOpen = vi.fn();
    render(<MobilePipeline onOpen={onOpen} />);

    fireEvent.click(screen.getByText('Tap me'));
    expect(onOpen).toHaveBeenCalledWith('PAN-20');
  });
});
