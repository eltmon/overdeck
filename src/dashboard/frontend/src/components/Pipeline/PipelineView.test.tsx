import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../lib/store';
import type { DerivedIssueState, Issue } from '../../types';
import { DialogProvider } from '../DialogProvider';
import { PipelineView } from './PipelineView';

function renderPipelineView(props: Partial<Parameters<typeof PipelineView>[0]> = {}) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
    },
  });

  return render(
    <QueryClientProvider client={client}>
      <DialogProvider>
        <PipelineView {...props} />
      </DialogProvider>
    </QueryClientProvider>,
  );
}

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

/**
 * PAN-6446: the Pipeline is one virtualized list, so a phase is no longer a
 * DOM section. This gathers copies of the phase's mounted rows (its header
 * wrapper and issue-row wrappers) into one element for `within` queries.
 */
function phaseScope(root: ParentNode, phase: string): HTMLElement {
  const scope = document.createElement('div');
  root.querySelectorAll(`[data-index][data-phase="${phase}"]`).forEach((row) => scope.appendChild(row.cloneNode(true)));
  return scope;
}

describe('PipelineView', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith('/api/costs/stream')) {
        return new Response(JSON.stringify({
          events: [],
          byIssue: {
            'PAN-1': [{ ts: '2026-05-18T00:00:00.000Z', model: 'opus', provider: 'anthropic', cost: 1.25, tokens: 1000 }],
            'PAN-2': [{ ts: '2026-05-18T00:00:00.000Z', model: 'opus', provider: 'anthropic', cost: 0.5, tokens: 500 }],
          },
          count: 2,
        }), { status: 200 });
      }
      if (String(input).startsWith('/api/costs/rolling')) {
        return new Response(JSON.stringify({
          project: null, window: 'day', totalCost: 234.91, totalTokens: 0, entryCount: 2608, byModel: {},
        }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }));
    useDashboardStore.setState({
      drawer: { issueId: null, tab: 'overview' },
      issuesRaw: [
        issue({ identifier: 'PAN-1', title: 'Ready to ship', priority: 1, labels: ['ship'], project: { id: 'pan', name: 'Overdeck', color: '#fff' } }),
        issue({ identifier: 'PAN-2', title: 'Active work', priority: 2, status: 'In Progress', state: 'in_progress', project: { id: 'ops', name: 'Operations', color: '#fff' }, updatedAt: '2026-05-18T02:00:00.000Z' }),
        issue({ identifier: 'PAN-6', title: 'Urgent active work', priority: 1, status: 'In Progress', state: 'in_progress', project: { id: 'ops', name: 'Operations', color: '#fff' }, updatedAt: '2026-05-18T00:30:00.000Z' }),
        issue({ identifier: 'PAN-7', title: 'Newer active work', priority: 2, status: 'In Progress', state: 'in_progress', project: { id: 'ops', name: 'Operations', color: '#fff' }, updatedAt: '2026-05-18T03:00:00.000Z' }),
        issue({ identifier: 'PAN-3', title: 'Planned work', priority: 3, hasPlan: true, hasTasks: true, project: { id: 'pan', name: 'Overdeck', color: '#fff' } }),
        issue({ identifier: 'PAN-4', title: 'Blocked merge', priority: 2, project: { id: 'ops', name: 'Operations', color: '#fff' } }),
        issue({ identifier: 'PAN-5', title: 'Open PR', priority: 2, project: { id: 'ops', name: 'Operations', color: '#fff' } }),
      ],
      derivedIssueStateByIssueId: {
        'PAN-1': {
          issueId: 'PAN-1',
          state: 'ready',
          pr: { url: 'https://example.com/pr/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true },
        },
        'PAN-2': { issueId: 'PAN-2', state: 'working' },
        'PAN-6': { issueId: 'PAN-6', state: 'working' },
        'PAN-7': { issueId: 'PAN-7', state: 'working' },
        'PAN-3': { issueId: 'PAN-3', state: 'planned' },
        // Blocked from merge: approved but the forge reports red checks.
        'PAN-4': {
          issueId: 'PAN-4',
          state: 'in-review',
          pr: { url: 'https://example.com/pr/4', number: 4, reviewState: 'approved', checks: 'red', mergeable: true },
        },
        // An open PR that is not ready yet.
        'PAN-5': {
          issueId: 'PAN-5',
          state: 'in-review',
          pr: { url: 'https://example.com/pr/5', number: 5, reviewState: 'REVIEW_REQUESTED', checks: 'pending', mergeable: true },
        },
      } satisfies Record<string, DerivedIssueState>,
      backendPanesById: {
        'pane-pan-2': { id: 'pane-pan-2', issue: 'PAN-2', role: 'work', harness: 'claude-code', model: 'opus', state: 'working' },
        // PAN-5934: the one running reviewer pane in the default fixture — PAN-4
        // reads REVIEW RUNNING; PAN-5 (an open PR with no pane) reads AWAITING REVIEW.
        'pane-review-pan-4': { id: 'pane-review-pan-4', issue: 'PAN-4', role: 'review', harness: 'claude-code', model: 'opus', state: 'working' },
      },
      agentsById: {
        'agent-pan-2': {
          id: 'agent-pan-2',
          issueId: 'PAN-2',
          role: 'work',
          status: 'running',
          model: 'opus',
          runtime: 'claude-code',
          startedAt: '2026-05-18T01:00:00.000Z',
          consecutiveFailures: 0,
          killCount: 0,
        },
        'review-pan-4': {
          id: 'review-pan-4',
          issueId: 'PAN-4',
          role: 'review',
          status: 'running',
          model: 'opus',
          runtime: 'claude-code',
          startedAt: '2026-05-18T01:00:00.000Z',
          consecutiveFailures: 0,
          killCount: 0,
        },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it('renders the Pipeline shell from existing store state and groups issues by pipeline-state helpers', () => {
    const { container } = renderPipelineView();

    const topBar = container.querySelector('[data-component="top-bar"]');
    const strip = container.querySelector('[data-component="metric-strip"]');
    const shipPhase = phaseScope(container, 'ship');
    const workPhase = phaseScope(container, 'work');
    const planPhase = phaseScope(container, 'plan');

    expect(topBar).toHaveClass('h-[52px]');
    expect(screen.getByRole('heading', { name: 'List' })).toBeInTheDocument();
    expect(strip).toHaveAttribute('data-columns', '5');

    expect(within(shipPhase).getByText('Ready to ship')).toBeTruthy();
    const pan1Row = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-1"]') as HTMLElement;
    expect(pan1Row.querySelector('[data-component="verb-badge"]')).toHaveAttribute('data-variant', 'READY TO MERGE');
    expect(within(workPhase).getByText('Active work')).toBeTruthy();
    expect(within(workPhase).getByText('agent-pan-2')).toBeTruthy();
    expect(within(planPhase).getByText('Planned work')).toBeTruthy();
    expect(container.querySelector('[data-component="phase-header"]')).toHaveClass('sticky', 'top-0');
    expect(container.querySelectorAll('[data-component="phase-header"]')).toHaveLength(5);
  });

  it('renders available post-merge limbo membership in the ship lane', () => {
    useDashboardStore.setState({
      issuesRaw: [issue({
        identifier: 'PAN-10',
        title: 'Merged but still open',
        state: 'in_review',
        pipelineMembership: { available: true, inPipeline: true, bucket: 'post_merge_limbo', labelDrift: null },
      })],
      derivedIssueStateByIssueId: { 'PAN-10': { issueId: 'PAN-10', state: 'merged' } },
      backendPanesById: {},
      agentsById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    const { container } = renderPipelineView();
    const shipPhase = phaseScope(container, 'ship');
    expect(within(shipPhase).getByText('Merged but still open')).toBeTruthy();
    const pan10Row = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-10"]') as HTMLElement;
    expect(pan10Row.querySelector('[data-component="verb-badge"]')).toBeNull();
    expect(pan10Row).toHaveTextContent('Merged');
    expect(within(shipPhase).queryByText('READY TO MERGE')).toBeNull();
  });

  it.each<[string, DerivedIssueState['closeOut'], string]>([
    ['not known', undefined, 'Merged'],
    ['not live', { status: 'not-live' }, 'Merged, waits for a restart'],
    ['scheduled', { status: 'scheduled', closesAt: new Date(Date.now() + 90 * 60_000 + 30_000).toISOString() }, 'Merged, closes by itself in 1h 31m'],
    ['held', { status: 'held', reason: 'it is parked', details: 'Full.' }, 'Merged, not closed: it is parked'],
    ['manual', { status: 'manual', details: 'Off.' }, 'Merged, close it yourself'],
  ])('a merged row whose close-out is %s says what happens next in place of a badge (PAN-7452, PAN-7616)', (_name, closeOut, text) => {
    useDashboardStore.setState({
      issuesRaw: [issue({
        identifier: 'PAN-10', title: 'Merged but still open', state: 'in_review',
        pipelineMembership: { available: true, inPipeline: true, bucket: 'post_merge_limbo', labelDrift: null },
      })],
      derivedIssueStateByIssueId: { 'PAN-10': { issueId: 'PAN-10', state: 'merged', ...(closeOut ? { closeOut } : {}) } },
      backendPanesById: {},
      agentsById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    const { container } = renderPipelineView();
    expect(container.querySelector('[data-issue-id="PAN-10"] [data-component="verb-badge"]')).toBeNull();
    const words = screen.getByTestId('issue-state-words');
    expect(words.textContent).toBe(text);
    expect(words.firstElementChild).toHaveAttribute('title', expect.stringMatching(/\.$/));
  });

  it('excludes open clean-terminal issues before lane derivation and metric counting', () => {
    useDashboardStore.setState({
      issuesRaw: [issue({
        identifier: 'PAN-11',
        title: 'Stale open work',
        state: 'in_progress',
        pipelineMembership: { inPipeline: false, bucket: 'clean_terminal', labelDrift: 'stale_present' },
      })],
      derivedIssueStateByIssueId: { 'PAN-11': { issueId: 'PAN-11', state: 'working' } },
      backendPanesById: {},
      agentsById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    renderPipelineView();

    expect(screen.queryByText('Stale open work')).not.toBeInTheDocument();
    const activeTile = screen.getByText('Active issues').closest('[data-component="metric-tile"]') as HTMLElement;
    expect(activeTile.querySelector('[data-component="metric-tile-value"]')).toHaveTextContent('0');
  });

  it('excludes completed issues when membership is missing', () => {
    useDashboardStore.setState({
      issuesRaw: [issue({ identifier: 'PAN-14', title: 'Completed without residue', state: 'completed' })],
      derivedIssueStateByIssueId: {},
      backendPanesById: {},
      agentsById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    renderPipelineView();

    expect(screen.queryByText('Completed without residue')).not.toBeInTheDocument();
    const activeTile = screen.getByText('Active issues').closest('[data-component="metric-tile"]') as HTMLElement;
    expect(activeTile.querySelector('[data-component="metric-tile-value"]')).toHaveTextContent('0');
  });

  it('falls back to tracker state when membership is unavailable', () => {
    useDashboardStore.setState({
      issuesRaw: [
        issue({
          identifier: 'PAN-15', title: 'Open while unavailable', state: 'in_progress',
          pipelineMembership: { available: false, inPipeline: false, bucket: 'clean_terminal', labelDrift: null },
        }),
        issue({
          identifier: 'PAN-16', title: 'Closed while unavailable', state: 'completed',
          pipelineMembership: { available: false, inPipeline: false, bucket: 'clean_terminal', labelDrift: null },
        }),
      ],
      derivedIssueStateByIssueId: {
        'PAN-15': { issueId: 'PAN-15', state: 'working' },
        'PAN-16': { issueId: 'PAN-16', state: 'working' },
      },
      backendPanesById: {},
      agentsById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    renderPipelineView();

    expect(screen.getByText('Open while unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Closed while unavailable')).not.toBeInTheDocument();
  });

  it('renders an explicitly ready issue admitted by canonical membership in the Ready lane', () => {
    useDashboardStore.setState({
      issuesRaw: [issue({
        identifier: 'PAN-12',
        title: 'Explicitly ready work',
        labels: ['ready'],
        pipelineMembership: { inPipeline: true, bucket: 'planned_backlog', labelDrift: null },
      })],
      derivedIssueStateByIssueId: {},
      backendPanesById: {},
      agentsById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    const { container } = renderPipelineView();
    const readyPhase = phaseScope(container, 'ready');
    expect(within(readyPhase).getByText('Explicitly ready work')).toBeTruthy();
  });

  it('sorts rows within each phase by priority rank then updatedAt descending', () => {
    const { container } = renderPipelineView();
    const workPhase = phaseScope(container, 'work');

    expect(
      within(workPhase)
        .getAllByRole('button')
        .filter((row) => row.getAttribute('data-component') === 'issue-row')
        .map((row) => row.getAttribute('data-issue-id')),
    ).toEqual(['PAN-6', 'PAN-7', 'PAN-2']);
  });

  it('renders reactive metric tiles from store state and the rolling spend total', async () => {
    renderPipelineView();

    const strip = screen.getByText('Active issues').closest('[data-component="metric-strip"]') as HTMLElement;

    expect(within(strip).getByText('Active issues')).toBeInTheDocument();
    expect(within(strip).getByText('Work running')).toBeInTheDocument();
    expect(within(strip).getByText('Review running')).toBeInTheDocument();
    expect(within(strip).getByText('Ship')).toBeInTheDocument();
    expect(within(strip).getByText('Spend')).toBeInTheDocument();
    expect(await within(strip).findByText('$234.91')).toBeInTheDocument();

    const tiles = Array.from(strip.querySelectorAll('[data-component="metric-tile"]'));
    expect(tiles.map((tile) => tile.getAttribute('data-signal'))).toEqual(['info', 'info', 'review', 'success', 'cost']);
    expect(tiles.map((tile) => tile.querySelector('[data-component="metric-tile-value"]')?.textContent)).toEqual([
      // 7 issues in a non-todo derived state, 1 issue with a working work pane
      // (PAN-2's), 1 running reviewer pane (PAN-4's; PAN-5 has an open PR but
      // no pane), 1 ready to merge.
      '7',
      '1',
      '1',
      '1',
      '$234.91',
    ]);
    expect(fetch).toHaveBeenCalledWith('/api/costs/stream?limit=500');
    expect(within(strip).getByText('issues with a working agent')).toBeInTheDocument();
  });

  it('shows an em dash in the Spend tile when the rolling total is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith('/api/costs/stream')) {
        return new Response(JSON.stringify({ events: [], byIssue: {}, count: 0 }), { status: 200 });
      }
      if (String(input).startsWith('/api/costs/rolling')) {
        return new Response(JSON.stringify({ error: 'Internal server error' }), { status: 500 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }));

    renderPipelineView();

    const strip = screen.getByText('Active issues').closest('[data-component="metric-strip"]') as HTMLElement;
    const spendTile = within(strip).getByText('Spend').closest('[data-component="metric-tile"]') as HTMLElement;

    await waitFor(() => {
      expect(spendTile.querySelector('[data-component="metric-tile-value"]')).toHaveTextContent('—');
    });
    expect(screen.queryByText('$0.00')).toBeNull();
  });

  it('an agent record stuck at starting and an idle work pane contribute 0 to the Work running tile (PAN-6067)', () => {
    useDashboardStore.setState({
      backendPanesById: {
        'pane-pan-2': { id: 'pane-pan-2', issue: 'PAN-2', role: 'work', harness: 'claude-code', model: 'opus', state: 'idle' },
      },
      agentsById: {
        'agent-pan-6': {
          id: 'agent-pan-6', issueId: 'PAN-6', role: 'work', status: 'starting', model: 'opus', runtime: 'claude-code',
          startedAt: '2026-05-18T01:00:00.000Z', consecutiveFailures: 0, killCount: 0,
        },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);

    renderPipelineView();

    const strip = screen.getByText('Active issues').closest('[data-component="metric-strip"]') as HTMLElement;
    const tiles = Array.from(strip.querySelectorAll('[data-component="metric-tile"]'));

    expect(tiles.map((tile) => tile.querySelector('[data-component="metric-tile-value"]')?.textContent)[1]).toBe('0');
  });

  it('counts one issue once even with a work pane and a worker pane both working', () => {
    useDashboardStore.setState({
      backendPanesById: {
        'pane-pan-2': { id: 'pane-pan-2', issue: 'PAN-2', role: 'work', harness: 'claude-code', model: 'opus', state: 'working' },
        'pane-pan-2-worker': { id: 'pane-pan-2-worker', issue: 'PAN-2', role: 'worker', harness: 'claude-code', model: 'opus', state: 'working' },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);

    renderPipelineView();

    const strip = screen.getByText('Active issues').closest('[data-component="metric-strip"]') as HTMLElement;
    const tiles = Array.from(strip.querySelectorAll('[data-component="metric-tile"]'));

    expect(tiles.map((tile) => tile.querySelector('[data-component="metric-tile-value"]')?.textContent)[1]).toBe('1');
  });

  it('a review pane in state done contributes 0 to the Review running tile (PAN-5934)', () => {
    useDashboardStore.setState({
      backendPanesById: {
        'pane-review-pan-4': { id: 'pane-review-pan-4', issue: 'PAN-4', role: 'review', harness: 'claude-code', model: 'opus', state: 'done' },
      },
    });

    renderPipelineView();

    const strip = screen.getByText('Active issues').closest('[data-component="metric-strip"]') as HTMLElement;
    const tiles = Array.from(strip.querySelectorAll('[data-component="metric-tile"]'));

    expect(tiles.map((tile) => tile.querySelector('[data-component="metric-tile-value"]')?.textContent)[2]).toBe('0');
  });

  it('derives the lane from the issue state, never from agent status', () => {
    useDashboardStore.setState({
      issuesRaw: [
        issue({ identifier: 'PAN-8', title: 'Errored agent work', hasPlan: true }),
        issue({ identifier: 'PAN-9', title: 'Unknown agent work', hasPlan: true }),
      ],
      agentsById: {
        'agent-pan-8': {
          id: 'agent-pan-8',
          issueId: 'PAN-8',
          role: 'work',
          status: 'error',
          model: 'opus',
          runtime: 'claude-code',
          startedAt: '2026-05-18T01:00:00.000Z',
          consecutiveFailures: 0,
          killCount: 0,
        },
        'agent-pan-9': {
          id: 'agent-pan-9',
          issueId: 'PAN-9',
          role: 'work',
          status: 'unknown',
          model: 'opus',
          runtime: 'claude-code',
          startedAt: '2026-05-18T01:00:00.000Z',
          consecutiveFailures: 0,
          killCount: 0,
        },
      },
      derivedIssueStateByIssueId: {
        'PAN-8': { issueId: 'PAN-8', state: 'planned' },
        'PAN-9': { issueId: 'PAN-9', state: 'planned' },
      },
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    const { container } = renderPipelineView();
    const workPhase = phaseScope(container, 'work');
    const planPhase = phaseScope(container, 'plan');

    expect(within(workPhase).queryByText('Errored agent work')).toBeNull();
    expect(within(workPhase).queryByText('Unknown agent work')).toBeNull();
    expect(within(planPhase).getByText('Errored agent work')).toBeTruthy();
    expect(within(planPhase).getByText('Unknown agent work')).toBeTruthy();
  });

  describe('the review-lane verb (PAN-5934 FR-3)', () => {
    it('renders REVIEW RUNNING only for the issue with a working review pane', () => {
      const { container } = renderPipelineView();
      const pan4 = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-4"]') as HTMLElement;
      const pan5 = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-5"]') as HTMLElement;

      expect(pan4.querySelector('[data-component="verb-badge"]')).toHaveAttribute('data-variant', 'REVIEW RUNNING');
      expect(pan5.querySelector('[data-component="verb-badge"]')).toHaveAttribute('data-variant', 'AWAITING REVIEW');
    });

    it('falls back to AWAITING REVIEW once the review pane is done', () => {
      useDashboardStore.setState({
        backendPanesById: {
          'pane-review-pan-4': { id: 'pane-review-pan-4', issue: 'PAN-4', role: 'review', harness: 'claude-code', model: 'opus', state: 'done' },
        },
      });

      const { container } = renderPipelineView();
      const pan4 = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-4"]') as HTMLElement;

      expect(pan4.querySelector('[data-component="verb-badge"]')).toHaveAttribute('data-variant', 'AWAITING REVIEW');
    });

    it('shows no badge for an approved pull request, unless a reviewer runs (PAN-7616)', () => {
      const approved = { url: 'https://example.com/pr/5', number: 5, reviewState: 'approved', checks: 'pending', mergeable: true, approvedAtHead: true, checksLeft: 2 } as const;
      act(() => useDashboardStore.setState({
        derivedIssueStateByIssueId: { 'PAN-4': { issueId: 'PAN-4', state: 'in-review', pr: approved }, 'PAN-5': { issueId: 'PAN-5', state: 'in-review', pr: approved } },
      }));
      const { container } = renderPipelineView();
      const badge = (id: string) => container.querySelector(`[data-component="issue-row"][data-issue-id="${id}"] [data-component="verb-badge"]`);
      expect(badge('PAN-4')).toHaveAttribute('data-variant', 'REVIEW RUNNING');
      expect(badge('PAN-5')).toBeNull();
      expect(container.querySelector('[data-component="issue-row"][data-issue-id="PAN-5"]')).toHaveTextContent('Approved, 2 tests left');
    });

    it('renders DRAFT PR, PR OUTSIDE PIPELINE and CHANGES REQUESTED from the derived state', () => {
      useDashboardStore.setState({
        backendPanesById: {},
        derivedIssueStateByIssueId: {
          'PAN-4': {
            issueId: 'PAN-4',
            state: 'in-review',
            pr: { url: 'https://example.com/pr/4', number: 4, reviewState: 'none', checks: 'pending', mergeable: null, isDraft: true },
          },
          'PAN-5': {
            issueId: 'PAN-5',
            state: 'in-review',
            pr: { url: 'https://example.com/pr/5', number: 5, reviewState: 'none', checks: 'pending', mergeable: null },
            prOutsidePipeline: { prNumber: 5, fix: 'Run `pan review request PAN-5`.' },
          },
          'PAN-6': { issueId: 'PAN-6', state: 'changes-requested' },
        },
      } as Parameters<typeof useDashboardStore.setState>[0]);

      const { container } = renderPipelineView();
      const pan4 = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-4"]') as HTMLElement;
      const pan5 = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-5"]') as HTMLElement;
      const pan6 = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-6"]') as HTMLElement;

      expect(pan4.querySelector('[data-component="verb-badge"]')).toHaveAttribute('data-variant', 'DRAFT PR');
      expect(pan5.querySelector('[data-component="verb-badge"]')).toHaveAttribute('data-variant', 'PR OUTSIDE PIPELINE');
      expect(pan6.querySelector('[data-component="verb-badge"]')).toHaveAttribute('data-variant', 'CHANGES REQUESTED');
    });
  });

  describe('the work- and plan-lane verb (PAN-6067)', () => {
    function verbFor(container: HTMLElement, issueId: string) {
      return container
        .querySelector(`[data-component="issue-row"][data-issue-id="${issueId}"] [data-component="verb-badge"]`)
        ?.getAttribute('data-variant');
    }

    it('WORK RUNNING for a working work pane, NO AGENT with no pane or record, no verb for a planned issue, whose line says it', () => {
      const { container } = renderPipelineView();

      expect(verbFor(container, 'PAN-2')).toBe('WORK RUNNING');
      expect(verbFor(container, 'PAN-6')).toBe('NO AGENT');
      expect(verbFor(container, 'PAN-3')).toBeUndefined();
    });

    it('no verb for a finished plan with only plan/worker records (PAN-8011), PLAN RELEASED once released', () => {
      useDashboardStore.setState({
        issuesRaw: [
          issue({ identifier: 'PAN-20', title: 'Plan-only branch', status: 'In Progress', state: 'in_progress', planningComplete: true, project: { id: 'ops', name: 'Operations', color: '#fff' } }),
        ],
        derivedIssueStateByIssueId: { 'PAN-20': { issueId: 'PAN-20', state: 'working' } },
        backendPanesById: {},
        agentsById: {
          'planning-pan-20': {
            id: 'planning-pan-20', issueId: 'PAN-20', role: 'plan', status: 'running', model: 'opus', runtime: 'claude-code',
            startedAt: '2026-05-18T01:00:00.000Z', consecutiveFailures: 0, killCount: 0,
          },
          'agent-pan-20-worker-1': {
            id: 'agent-pan-20-worker-1', issueId: 'PAN-20', role: 'worker', status: 'running', model: 'opus', runtime: 'claude-code',
            startedAt: '2026-05-18T01:00:00.000Z', consecutiveFailures: 0, killCount: 0,
          },
        },
      } as Parameters<typeof useDashboardStore.setState>[0]);

      const { container } = renderPipelineView();
      expect(verbFor(container, 'PAN-20')).toBeUndefined();

      useDashboardStore.setState({
        issuesRaw: [
          issue({ identifier: 'PAN-20', title: 'Plan-only branch', status: 'In Progress', state: 'in_progress', planningComplete: true, labels: ['released'], project: { id: 'ops', name: 'Operations', color: '#fff' } }),
        ],
      } as Parameters<typeof useDashboardStore.setState>[0]);

      const { container: container2 } = renderPipelineView();
      expect(verbFor(container2, 'PAN-20')).toBe('PLAN RELEASED');
    });

    it('WORK STOPPED for a dead launch (34h old starting record), WORK STARTING for a fresh one (1min old)', () => {
      useDashboardStore.setState({
        issuesRaw: [
          issue({ identifier: 'PAN-21', title: 'Dead launch', status: 'In Progress', state: 'in_progress', project: { id: 'ops', name: 'Operations', color: '#fff' } }),
        ],
        derivedIssueStateByIssueId: { 'PAN-21': { issueId: 'PAN-21', state: 'working' } },
        backendPanesById: {},
        agentsById: {
          'agent-pan-21': {
            id: 'agent-pan-21', issueId: 'PAN-21', role: 'work', status: 'starting', model: 'opus', runtime: 'claude-code',
            startedAt: new Date(Date.now() - 34 * 60 * 60_000).toISOString(), consecutiveFailures: 0, killCount: 0,
          },
        },
      } as Parameters<typeof useDashboardStore.setState>[0]);

      const { container } = renderPipelineView();
      expect(verbFor(container, 'PAN-21')).toBe('WORK STOPPED');

      useDashboardStore.setState({
        issuesRaw: [
          issue({ identifier: 'PAN-22', title: 'Launching', priority: 3, project: { id: 'pan', name: 'Overdeck', color: '#fff' } }),
        ],
        derivedIssueStateByIssueId: { 'PAN-22': { issueId: 'PAN-22', state: 'planned' } },
        backendPanesById: {},
        agentsById: {
          'agent-pan-22': {
            id: 'agent-pan-22', issueId: 'PAN-22', role: 'work', status: 'starting', model: 'opus', runtime: 'claude-code',
            startedAt: new Date(Date.now() - 60_000).toISOString(), consecutiveFailures: 0, killCount: 0,
          },
        },
      } as Parameters<typeof useDashboardStore.setState>[0]);

      const { container: container2 } = renderPipelineView();
      expect(verbFor(container2, 'PAN-22')).toBe('WORK STARTING');
    });

    it('PLANNING for a live planner pane, AGENT IDLE for an idle work pane', () => {
      useDashboardStore.setState({
        issuesRaw: [
          issue({ identifier: 'PAN-23', title: 'Live planner', status: 'In Progress', state: 'in_progress', project: { id: 'ops', name: 'Operations', color: '#fff' } }),
        ],
        derivedIssueStateByIssueId: { 'PAN-23': { issueId: 'PAN-23', state: 'working' } },
        backendPanesById: {
          'pane-pan-23': { id: 'pane-pan-23', issue: 'PAN-23', role: 'plan', harness: 'claude-code', model: 'opus', state: 'working' },
        },
        agentsById: {},
      } as Parameters<typeof useDashboardStore.setState>[0]);

      const { container } = renderPipelineView();
      expect(verbFor(container, 'PAN-23')).toBe('PLANNING');

      useDashboardStore.setState({
        issuesRaw: [
          issue({ identifier: 'PAN-24', title: 'Idle agent', status: 'In Progress', state: 'in_progress', project: { id: 'ops', name: 'Operations', color: '#fff' } }),
        ],
        derivedIssueStateByIssueId: { 'PAN-24': { issueId: 'PAN-24', state: 'working' } },
        backendPanesById: {
          'pane-pan-24': { id: 'pane-pan-24', issue: 'PAN-24', role: 'work', harness: 'claude-code', model: 'opus', state: 'idle' },
        },
        agentsById: {},
      } as Parameters<typeof useDashboardStore.setState>[0]);

      const { container: container2 } = renderPipelineView();
      expect(verbFor(container2, 'PAN-24')).toBe('AGENT IDLE');
    });
  });

  it('opens an overflow action menu from a Pipeline row trailing slot', () => {
    const { container } = renderPipelineView();
    const row = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-2"]') as HTMLElement;

    fireEvent.click(within(row).getByTestId('issue-action-overflow-button'));

    const menu = screen.getByTestId('issue-action-overflow-menu');
    expect(within(menu).getAllByTestId('issue-action-tell').length).toBeGreaterThan(0);
  });

  it('opens the same Pipeline row action menu on right-click', () => {
    const { container } = renderPipelineView();
    const row = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-3"]') as HTMLElement;

    fireEvent.contextMenu(row);

    const menu = screen.getByTestId('issue-action-overflow-menu');
    expect(within(menu).getByTestId('issue-action-startAgent')).toHaveTextContent('Start work');
  });

  it('opens the issue drawer from a Pipeline row without disturbing scroll position', () => {
    const { container } = renderPipelineView();
    const scroller = container.querySelector('[data-component="pipeline-view"] > .flex-1') as HTMLElement;
    scroller.scrollTop = 160;

    fireEvent.click(screen.getByText('Ready to ship'));

    expect(useDashboardStore.getState().drawer).toEqual({ issueId: 'PAN-1', tab: 'conversation', tabSource: 'pending' });
    expect(window.location.search).toBe('?issue=PAN-1');

    useDashboardStore.getState().closeIssue();

    expect(scroller.scrollTop).toBe(160);
  });

  it('syncs the phase filter to the URL', () => {
    renderPipelineView();

    fireEvent.click(screen.getByRole('button', { name: 'work' }));
    expect(window.location.search).toBe('?phase=work');
    expect(screen.getByText('Active work')).toBeInTheDocument();
    expect(screen.queryByText('Ready to ship')).toBeNull();
  });

  // PAN-6510: Work owns the project and search filters; List only reads them.
  describe('shared Work filters', () => {
    beforeEach(() => {
      const baseFetch = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/registered-projects') {
          return new Response(JSON.stringify([
            { key: 'overdeck', name: 'Overdeck', path: '/p/overdeck', linearTeam: 'PAN' },
            { key: 'ops', name: 'Operations', path: '/p/ops', linearTeam: 'OPS' },
          ]), { status: 200 });
        }
        return baseFetch(input, init);
      });
      useDashboardStore.setState((state) => ({
        issuesRaw: [
          ...state.issuesRaw,
          issue({ identifier: 'OPS-9', title: 'Ops board cleanup', priority: 2, status: 'In Progress', state: 'in_progress' }),
        ],
        derivedIssueStateByIssueId: { ...state.derivedIssueStateByIssueId, 'OPS-9': { issueId: 'OPS-9', state: 'working' } },
      }) as Parameters<typeof useDashboardStore.setState>[0]);
    });

    it('renders only the issues of the shared project and writes no projects key', async () => {
      renderPipelineView({ project: 'ops' });

      expect(await screen.findByText('Ops board cleanup')).toBeInTheDocument();
      expect(screen.queryByText('Active work')).toBeNull();
      expect(screen.queryByText('Ready to ship')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'work' }));
      expect(new URLSearchParams(window.location.search).has('projects')).toBe(false);
      expect(screen.getByText('Ops board cleanup')).toBeInTheDocument();
    });

    it('renders only the issues whose id or title contains the query', () => {
      renderPipelineView({ query: 'BOARD' });

      expect(screen.getByText('Ops board cleanup')).toBeInTheDocument();
      expect(screen.queryByText('Active work')).toBeNull();
      expect(screen.queryByText('Planned work')).toBeNull();
    });

    it('matches the query against the issue id', () => {
      renderPipelineView({ query: 'pan-3' });

      expect(screen.getByText('Planned work')).toBeInTheDocument();
      expect(screen.queryByText('Ops board cleanup')).toBeNull();
    });

    it('renders no project chips and no List | Board | Analytics control', () => {
      const { container } = renderPipelineView({ onSearchOpen: () => {} });

      expect(container.querySelector('[aria-label="Pipeline project filter"]')).toBeNull();
      expect(container.querySelector('[data-component="pipeline-segmented-control"]')).toBeNull();
      expect(screen.getByRole('button', { name: /Start agent/ })).toBeInTheDocument();
    });
  });

  it('maps ship modifiers to the legacy merge subviews', () => {
    const { container, unmount } = renderPipelineView();

    fireEvent.click(screen.getByRole('button', { name: 'Blocked' }));
    expect(new URLSearchParams(window.location.search).get('phase')).toBe('ship');
    expect(new URLSearchParams(window.location.search).has('blocked')).toBe(true);
    expect(screen.getByText('Blocked merge')).toBeInTheDocument();
    expect(screen.queryByText('Ready to ship')).toBeNull();
    // PAN-6349: the Blocked chip forces PAN-4 (an unmerged, red-checks PR)
    // into the ship group for display; it must never read as merged.
    const pan4 = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-4"]') as HTMLElement;
    expect(pan4.querySelector('[data-component="verb-badge"]')).toHaveAttribute('data-variant', 'CI BLOCKED');

    unmount();
    window.history.replaceState(null, '', '/');
    const { container: container2 } = renderPipelineView();

    fireEvent.click(screen.getByRole('button', { name: 'No PR' }));
    expect(new URLSearchParams(window.location.search).get('phase')).toBe('ship');
    expect(new URLSearchParams(window.location.search).has('noPr')).toBe(true);
    expect(screen.getByText('Open PR')).toBeInTheDocument();
    expect(screen.queryByText('Ready to ship')).toBeNull();
    // PAN-6349: the No PR chip forces PAN-5 (an open, not-yet-ready PR) into
    // the ship group for display; it must never read as merged either.
    const pan5 = container2.querySelector('[data-component="issue-row"][data-issue-id="PAN-5"]') as HTMLElement;
    expect(pan5.querySelector('[data-component="verb-badge"]')).toHaveAttribute('data-variant', 'AWAITING REVIEW');
  });

  it('renders ledger runtime for rows with an active agent', () => {
    const { container } = renderPipelineView();
    const pan2Row = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-2"]') as HTMLElement;
    const ledger = pan2Row.querySelector('[data-component="issue-row-ledger"]') as HTMLElement;
    const runtime = within(ledger).getByText(/\d+h? \d+m/);
    expect(runtime).toBeInTheDocument();
    expect(ledger).not.toHaveClass('opacity-55');
  });

  it('renders ledger cost for rows with cost events in the byIssue stream', async () => {
    const { container } = renderPipelineView();

    // Wait for the async cost fetch to resolve and render
    await screen.findByText('$1.25');

    const pan1Row = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-1"]') as HTMLElement;
    const pan1Ledger = pan1Row.querySelector('[data-component="issue-row-ledger"]') as HTMLElement;
    expect(within(pan1Ledger).getByText('$1.25')).toBeInTheDocument();
    expect(pan1Ledger).not.toHaveClass('opacity-55');

    const pan2Row = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-2"]') as HTMLElement;
    const pan2Ledger = pan2Row.querySelector('[data-component="issue-row-ledger"]') as HTMLElement;
    expect(within(pan2Ledger).getByText('$0.50')).toBeInTheDocument();
  });

  it('shows empty ledger styling for rows with no agent and no cost events', () => {
    const { container } = renderPipelineView();
    const pan6Row = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-6"]') as HTMLElement;
    const ledger = pan6Row.querySelector('[data-component="issue-row-ledger"]') as HTMLElement;
    expect(ledger).toHaveClass('opacity-55');
    expect(within(ledger).getAllByText('—')).toHaveLength(2);
  });

  it('renders empty-state card when no issues match the active phase filter', () => {
    // The query keeps only PAN-1 (ship), so the work phase has nothing to show.
    const { container } = renderPipelineView({ query: 'ready to ship' });

    fireEvent.click(screen.getByRole('button', { name: 'work' }));
    const emptyState = container.querySelector('[data-component="pipeline-empty-state"]');
    expect(emptyState).toBeInTheDocument();
    expect(emptyState).toHaveTextContent('No issues match the selected filters.');

    // TopBar, MetricStrip, and filter row are still visible
    expect(container.querySelector('[data-component="top-bar"]')).toBeInTheDocument();
    expect(container.querySelector('[data-component="metric-strip"]')).toBeInTheDocument();
    expect(container.querySelector('[data-component="pipeline-filter-row"]')).toBeInTheDocument();
  });

  it('moves j/k through rows and Enter opens the selected issue', async () => {
    const { container } = renderPipelineView();

    const firstId = container.querySelector('[data-component="issue-row"]')?.getAttribute('data-issue-id');
    expect(firstId).toBeTruthy();

    // j selects the first row.
    fireEvent.keyDown(document, { key: 'j' });
    const firstRow = container.querySelector(`[data-component="issue-row"][data-issue-id="${firstId}"]`) as HTMLElement;
    await waitFor(() => expect(firstRow.className).toContain('ring-primary'));

    // j moves to the next row.
    fireEvent.keyDown(document, { key: 'j' });
    const rows = Array.from(container.querySelectorAll('[data-component="issue-row"]'));
    const selectedIndex = rows.findIndex((row) => row.className.includes('ring-primary'));
    expect(selectedIndex).toBe(1);

    // k wraps back to the first row.
    fireEvent.keyDown(document, { key: 'k' });
    await waitFor(() => expect(firstRow.className).toContain('ring-primary'));

    // Enter opens the focused row.
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(useDashboardStore.getState().drawer).toEqual({ issueId: firstId, tab: 'conversation', tabSource: 'pending' });
  });

  it('does not move row focus when typing inside an input', () => {
    const { container } = renderPipelineView();

    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();

    fireEvent.keyDown(input, { key: 'j' });

    const rows = Array.from(container.querySelectorAll('[data-component="issue-row"]'));
    expect(rows.some((row) => row.className.includes('ring-primary'))).toBe(false);

    document.body.removeChild(input);
  });

  it('surfaces an INPUT verb badge when an agent has an actual pending question (count > 0)', () => {
    useDashboardStore.setState({
      issuesRaw: [
        issue({ identifier: 'PAN-8', title: 'Needs input', status: 'In Progress', state: 'in_progress', project: { id: 'ops', name: 'Operations', color: '#fff' } }),
      ],
      agentsById: {
        'agent-pan-8': {
          id: 'agent-pan-8',
          issueId: 'PAN-8',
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
      derivedIssueStateByIssueId: { 'PAN-8': { issueId: 'PAN-8', state: 'working' } },
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    const { container } = renderPipelineView();
    const row = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-8"]') as HTMLElement;
    const badge = row.querySelector('[data-component="verb-badge"]') as HTMLElement;
    expect(badge).toHaveAttribute('data-variant', 'INPUT');
  });

  it('surfaces an INPUT verb badge when an agent has an actual pending question (prompt)', () => {
    useDashboardStore.setState({
      issuesRaw: [
        issue({ identifier: 'PAN-8b', title: 'Needs input', status: 'In Progress', state: 'in_progress', project: { id: 'ops', name: 'Operations', color: '#fff' } }),
      ],
      agentsById: {
        'agent-pan-8b': {
          id: 'agent-pan-8b',
          issueId: 'PAN-8b',
          role: 'work',
          status: 'running',
          model: 'opus',
          runtime: 'claude-code',
          startedAt: '2026-05-18T01:00:00.000Z',
          consecutiveFailures: 0,
          killCount: 0,
          hasPendingQuestion: true,
          pendingQuestionCount: 0,
          pendingQuestionPrompt: 'Which path?',
        },
      },
      derivedIssueStateByIssueId: { 'PAN-8b': { issueId: 'PAN-8b', state: 'working' } },
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    const { container } = renderPipelineView();
    const row = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-8b"]') as HTMLElement;
    const badge = row.querySelector('[data-component="verb-badge"]') as HTMLElement;
    expect(badge).toHaveAttribute('data-variant', 'INPUT');
  });

  it('does not surface INPUT when hasPendingQuestion is true but count is zero and prompt is empty', () => {
    useDashboardStore.setState({
      issuesRaw: [
        issue({ identifier: 'PAN-9', title: 'Stale flag', status: 'In Progress', state: 'in_progress', project: { id: 'ops', name: 'Operations', color: '#fff' } }),
      ],
      agentsById: {
        'agent-pan-9': {
          id: 'agent-pan-9',
          issueId: 'PAN-9',
          role: 'work',
          status: 'running',
          model: 'opus',
          runtime: 'claude-code',
          startedAt: '2026-05-18T01:00:00.000Z',
          consecutiveFailures: 0,
          killCount: 0,
          hasPendingQuestion: true,
          pendingQuestionCount: 0,
        },
      },
      derivedIssueStateByIssueId: { 'PAN-9': { issueId: 'PAN-9', state: 'working' } },
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    const { container } = renderPipelineView();
    const row = container.querySelector('[data-component="issue-row"][data-issue-id="PAN-9"]') as HTMLElement;
    const badge = row.querySelector('[data-component="verb-badge"]') as HTMLElement;
    expect(badge).not.toHaveAttribute('data-variant', 'INPUT');
  });

  it('does not move row focus when keyboardShortcutsDisabled is true', () => {
    const { container } = renderPipelineView({ keyboardShortcutsDisabled: true });

    fireEvent.keyDown(document, { key: 'j' });

    const rows = Array.from(container.querySelectorAll('[data-component="issue-row"]'));
    expect(rows.some((row) => row.className.includes('ring-primary'))).toBe(false);
  });

  describe('virtualized rows (PAN-6446)', () => {
    function seedWorkIssues(count: number) {
      const issues = Array.from({ length: count }, (_, n) => issue({
        identifier: `PAN-${1000 + n}`,
        title: `Work item ${n}`,
        priority: 2,
        status: 'In Progress',
        state: 'in_progress',
        updatedAt: new Date(Date.UTC(2026, 4, 18, 0, 0, count - n)).toISOString(),
      }));
      useDashboardStore.setState({
        issuesRaw: issues,
        derivedIssueStateByIssueId: Object.fromEntries(issues.map((item) => [item.identifier, { issueId: item.identifier, state: 'working' }])),
        backendPanesById: {},
        agentsById: {},
      } as Parameters<typeof useDashboardStore.setState>[0]);
      return issues;
    }

    function scroller(container: HTMLElement): HTMLElement {
      return container.querySelector('[data-component="pipeline-view"] > .flex-1') as HTMLElement;
    }

    function layoutScrollers(contentHeight: number) {
      // happy-dom does no layout: give scrollers a browser-like scrollable
      // height so virtual-core does not clamp scroll targets to 0.
      vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(contentHeight);
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('mounts fewer than 40 rows for 300 issues and tags each row wrapper with its phase', () => {
      seedWorkIssues(300);
      const { container } = renderPipelineView();

      const rows = container.querySelectorAll('[data-component="issue-row"]');
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.length).toBeLessThan(40);
      for (const row of rows) expect(row.closest('[data-index]')).toHaveAttribute('data-phase', 'work');
      expect(container.querySelector('[data-component="phase-header"]')).toHaveClass('sticky', 'top-0');
    });

    it('brings a j/k selection outside the window into view', () => {
      const issues = seedWorkIssues(300);
      layoutScrollers(300 * 62 + 40);
      const { container } = renderPipelineView();
      const last = issues[issues.length - 1]!.identifier;
      expect(container.querySelector(`[data-component="issue-row"][data-issue-id="${last}"]`)).toBeNull();

      // k with no selection picks the first row; k again wraps to the last.
      fireEvent.keyDown(document, { key: 'k' });
      fireEvent.keyDown(document, { key: 'k' });
      const el = scroller(container);
      expect(el.scrollTop).toBeGreaterThan(0);
      act(() => {
        fireEvent.scroll(el);
      });

      expect(container.querySelector(`[data-component="issue-row"][data-issue-id="${last}"]`)).not.toBeNull();
    });

    it('scrolls to the chosen phase header when a phase pill is clicked', () => {
      seedWorkIssues(300);
      layoutScrollers(300 * 62 + 40);
      const { container } = renderPipelineView();
      const el = scroller(container);
      act(() => {
        el.scrollTop = 6000;
        fireEvent.scroll(el);
      });
      expect(container.querySelector('[data-component="issue-row"][data-issue-id="PAN-1000"]')).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'work' }));

      expect(el.scrollTop).toBe(0);
      act(() => {
        fireEvent.scroll(el);
      });
      expect(container.querySelector('[data-component="phase-header"][data-phase="work"]')).not.toBeNull();
      expect(container.querySelector('[data-component="issue-row"][data-issue-id="PAN-1000"]')).not.toBeNull();
    });

    it('makes the header of the phase at the top of the viewport the sticky one', () => {
      const work = Array.from({ length: 3 }, (_, n) => issue({
        identifier: `PAN-${2000 + n}`, title: `Work ${n}`, status: 'In Progress', state: 'in_progress',
      }));
      const plan = Array.from({ length: 300 }, (_, n) => issue({
        identifier: `PAN-${3000 + n}`, title: `Plan ${n}`, hasPlan: true, hasTasks: true,
      }));
      useDashboardStore.setState({
        issuesRaw: [...work, ...plan],
        derivedIssueStateByIssueId: Object.fromEntries([
          ...work.map((item) => [item.identifier, { issueId: item.identifier, state: 'working' }]),
          ...plan.map((item) => [item.identifier, { issueId: item.identifier, state: 'planned' }]),
        ]),
        backendPanesById: {},
        agentsById: {},
      } as Parameters<typeof useDashboardStore.setState>[0]);
      layoutScrollers(303 * 62 + 80);
      const { container } = renderPipelineView();
      const el = scroller(container);

      // Work header (40) + 3 work rows (62 each) + plan header (40) + 5 plan rows.
      act(() => {
        el.scrollTop = 40 + 3 * 62 + 40 + 5 * 62;
        fireEvent.scroll(el);
      });

      const sticky = Array.from(container.querySelectorAll<HTMLElement>('[data-component="pipeline-phase"]'))
        .filter((wrapper) => wrapper.style.position === 'sticky');
      expect(sticky.map((wrapper) => wrapper.getAttribute('data-phase'))).toEqual(['plan']);
    });
  });
});
