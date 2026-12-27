/** PAN-7616: Home, Backlog and Work say the same of one issue, and keep the order by time while the clock moves. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DerivedIssueState } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDashboardStore } from '../../lib/store';
import { BACKLOG_ORDERS, type IssueSort } from '../backlog/list/backlogRows';
import { PipelineSection } from '../CommandDeck/PipelineSection';
import type { ProjectFeature } from '../CommandDeck/ProjectTree/feature-types';
import { DialogProvider } from '../DialogProvider';
import { PipelineView } from '../Pipeline/PipelineView';

const NOW = Date.parse('2026-12-27T12:00:00Z');
const MIN = 60_000;

/** [issue, minutes in its state, minutes open]; null is not known. */
const ISSUES: ReadonlyArray<[string, number | null, number]> = [['PAN-1', 5, 300], ['PAN-2', 95, 60], ['PAN-3', null, 900], ['PAN-4', 40, 1690]];
const derivedOf = (issueId: string, minutes: number | null): DerivedIssueState => ({
  issueId, state: 'in-review',
  pr: { url: 'u', number: 8, reviewState: 'approved', checks: 'pending', mergeable: true, approvedAtHead: true, checksLeft: 2 },
  times: { spans: [{ step: 'tests', from: minutes === null ? null : NOW - minutes * MIN }] },
});
const DERIVED = Object.fromEntries(ISSUES.map(([id, minutes]) => [id, derivedOf(id, minutes)]));

function Table({ sort }: { sort: IssueSort }) {
  const entries = ISSUES.map(([issueId, , open]) => ({
    feature: { issueId, title: issueId, projectName: 'o', branch: 'b', status: 'in_review', stateLabel: 'In Review', agentStatus: null, createdAt: new Date(NOW - open * MIN).toISOString(), hasPlanning: false, hasPrd: false, hasState: false, isShadow: false, sessions: [] } as ProjectFeature,
    derived: DERIVED[issueId], phase: 'review' as const,
  }));
  return <PipelineSection entries={entries} issueCosts={{}} agentsPending={false} filter="" sort={sort} nodeById={new Map()} onOpenIssue={() => undefined} />;
}
const wrap = (ui: React.ReactElement) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><DialogProvider>{ui}</DialogProvider></QueryClientProvider>,
);
const rows = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const HOME = '[data-testid="pipeline-row"]';
const WORK = '[data-component="issue-row"]';
const idsOf = (selector: string) => rows(selector).map((row) => row.dataset.issueId);

describe('the tables and the Work list (PAN-7616)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    window.history.replaceState(null, '', '/');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
    useDashboardStore.setState({
      agentsById: {}, backendPanesById: {}, derivedIssueStateByIssueId: DERIVED,
      issuesRaw: ISSUES.map(([identifier, , open], priority) => ({
        id: identifier, identifier, title: identifier, status: 'In Review', state: 'in_review', priority, labels: [], url: '',
        createdAt: new Date(NOW - open * MIN).toISOString(), updatedAt: new Date(NOW).toISOString(),
      })),
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('say the same words and the same times of an approved issue with 2 tests left', () => {
    wrap(<><Table sort={{ key: 'rank', desc: false }} /><PipelineView /></>);
    for (const selector of [HOME, WORK]) {
      const row = rows(selector).find((element) => element.dataset.issueId === 'PAN-4')!;
      expect(row).toHaveTextContent('Approved, 2 tests left');
      expect(row.querySelector('[data-testid="issue-state-time"]')).toHaveTextContent(/^40m$/);
      expect(row.querySelector('[data-testid="issue-open-time"]')).toHaveTextContent(/^(open )?1d 4h$/);
    }
  });

  it.each([
    ['Longest in this state', ['PAN-2', 'PAN-4', 'PAN-1', 'PAN-3']],
    ['Open the longest', ['PAN-4', 'PAN-3', 'PAN-1', 'PAN-2']],
    ['Newest first', ['PAN-2', 'PAN-1', 'PAN-3', 'PAN-4']],
  ])('"%s" orders the rows of a phase, also 10 minutes later', (label, order) => {
    wrap(<PipelineView />);
    fireEvent.change(screen.getByTestId('work-sort-select'), { target: { value: screen.getByRole<HTMLOptionElement>('option', { name: label }).value } });
    expect(idsOf(WORK)).toEqual(order);
    act(() => { vi.advanceTimersByTime(10 * MIN); });
    expect(idsOf(WORK)).toEqual(order);
    expect(new URLSearchParams(window.location.search).has('sort')).toBe(true);
  });

  it.each([
    ['Longest in this state', ['PAN-2', 'PAN-4', 'PAN-1', 'PAN-3']],
    ['Open the longest', ['PAN-4', 'PAN-3', 'PAN-1', 'PAN-2']],
    // The issue number, as the column header sorts it.
    ['Newest first', ['PAN-4', 'PAN-3', 'PAN-2', 'PAN-1']],
  ])('"%s" orders the rows of a lane, also 10 minutes later', (label, order) => {
    wrap(<Table sort={BACKLOG_ORDERS.find((entry) => entry.label === label)!.sort} />);
    expect(idsOf(HOME)).toEqual(order);
    act(() => { vi.advanceTimersByTime(10 * MIN); });
    expect(idsOf(HOME)).toEqual(order);
    expect(rows(HOME).find((row) => row.dataset.issueId === 'PAN-4')!.querySelector('[data-testid="issue-state-time"]')).toHaveTextContent(/^50m$/);
  });

  it('Home has the open times and their order from its own list while the store has no issues (PAN-7647)', () => {
    useDashboardStore.setState({ issuesRaw: [] } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    wrap(<Table sort={BACKLOG_ORDERS.find((entry) => entry.label === 'Open the longest')!.sort} />);
    expect(idsOf(HOME)).toEqual(['PAN-4', 'PAN-3', 'PAN-1', 'PAN-2']);
    expect(rows(HOME).map((row) => row.querySelector('[data-cell="age"]')!.textContent)).toEqual(['1d 4h', '15h 0m', '5h 0m', '1h 0m']);
    expect(document.body).not.toHaveTextContent('not known');
  });
});
