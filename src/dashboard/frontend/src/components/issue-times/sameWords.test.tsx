/** PAN-7616: Home, Backlog and Work say the same of one issue, and keep the order by time while the clock moves. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DerivedIssueState } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConnectionState } from '../../lib/connectionState';
import { PLANNED_NOT_STARTED } from '../../lib/issueStateWords';
import { useDashboardStore } from '../../lib/store';
import { BACKLOG_ORDERS, type IssueSort } from '../backlog/list/backlogRows';
import { PipelineSection } from '../CommandDeck/PipelineSection';
import type { ProjectFeature } from '../CommandDeck/ProjectTree/feature-types';
import { DialogProvider } from '../DialogProvider';
import { IssuePeek } from '../issue-detail/IssuePeek';
import { IssueStateBadge } from '../issue-view/IssueHeaderFacts';
import { NeedsYouStrip } from '../KanbanBoard/NeedsYouStrip';
import { MobileIssueSheet } from '../mobile/MobileIssueSheet';
import { MobilePipeline } from '../mobile/MobilePipeline';
import { PipelineView } from '../Pipeline/PipelineView';
import { SimpleIssuePage } from '../simple/SimpleIssuePage';
import { StatusNarrative } from '../Stage/cockpit/StatusNarrative';
import { IssueStateLine } from './IssueStateLine';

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

/** PAN-8011: the tracker says "in progress" and the branch has the commit of the plan, as for every planned issue. */
describe('an issue whose work nobody started, and one that was started', () => {
  const PLANNED: DerivedIssueState = { issueId: 'PAN-1', state: 'planned', branch: { exists: true, aheadOfMain: 1, committedAt: new Date(NOW - 60 * MIN).toISOString() } };
  const OTHER_WORDS = /Building|Paused mid-work|writing code|Unmerged commits|Stalled|Waiting to start/i;

  function show(ui: React.ReactElement, derived: DerivedIssueState, agentsById: object = {}) {
    useDashboardStore.setState({
      agentsById, backendPanesById: {}, bootstrapComplete: true, derivedIssueStateByIssueId: { 'PAN-1': derived },
      issuesRaw: [{
        id: 'PAN-1', identifier: 'PAN-1', title: 'Fix the login', status: 'In Progress', state: 'in_progress', priority: 2, labels: [], url: '', hasPlan: true, taskCounts: { completed: 0, total: 7 },
        createdAt: new Date(NOW - 300 * MIN).toISOString(), updatedAt: new Date(NOW).toISOString(),
      }],
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(['command-deck-projects'], []);
    client.setQueryData(['conversations'], []);
    return render(<QueryClientProvider client={client}><DialogProvider>{ui}</DialogProvider></QueryClientProvider>);
  }

  const SURFACES: Array<[string, React.ReactElement]> = [
    ['the line of a row', <IssueStateLine issueId="PAN-1" />],
    ['the Work list', <PipelineView />],
    ['the badge in the header', <IssueStateBadge issueId="PAN-1" agents={[]} />],
    ['the status headline', <StatusNarrative issueId="PAN-1" workRunning={false} hasPlan />],
    ['the hover card', <IssuePeek issueId="PAN-1"><div data-testid="row">row</div></IssuePeek>],
    ['the phone sheet', <MobileIssueSheet issueId="PAN-1" onBack={() => undefined} />],
    ['the phone list', <MobilePipeline onOpen={() => undefined} />],
    ['the Simple page', <SimpleIssuePage issueId="PAN-1" />],
    ['the Needs you strip', <NeedsYouStrip onOpenIssue={() => undefined} />],
  ];

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    window.history.replaceState(null, '', '/');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
    useConnectionState.setState({ hasSnapshot: true, liveSnapshot: true });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it.each(SURFACES)('a planned issue reads the same everywhere: %s', (_name, ui) => {
    show(ui, PLANNED);
    const row = screen.queryByTestId('row');
    if (row) {
      fireEvent.mouseEnter(row);
      act(() => { vi.advanceTimersByTime(400); });
    }
    expect(screen.getAllByText(PLANNED_NOT_STARTED).length).toBeGreaterThan(0);
    // The track of the Simple page names every step, also the ones to come.
    document.querySelectorAll('[role="list"]').forEach((track) => track.remove());
    expect(document.body.textContent).not.toMatch(OTHER_WORDS);
  });

  it('a started issue without an agent keeps its words', () => {
    show(<><IssueStateLine issueId="PAN-1" /><SimpleIssuePage issueId="PAN-1" /></>, { ...PLANNED, state: 'working' },
      { 'agent-pan-1': { id: 'agent-pan-1', issueId: 'PAN-1', role: 'work', status: 'stopped' } });
    expect(screen.getByTestId('issue-state-words')).toHaveTextContent(/^Building$/);
    expect(screen.getByText('Paused mid-work')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(PLANNED_NOT_STARTED);
  });

  it('a start that was accepted and has no agent says so', () => {
    show(<IssueStateBadge issueId="PAN-1" agents={[]} />, { ...PLANNED, workStart: { status: 'not-started', at: new Date(NOW).toISOString(), error: 'gave up' } });
    expect(screen.getByTestId('drawer-state-badge')).toHaveTextContent(/^Work agent not started$/);
  });
});
