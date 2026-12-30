/** PAN-7616: Home, Backlog and Work say the same of one issue, and keep the order by time while the clock moves. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Command } from 'cmdk';
import { ISSUE_WORDS, type DerivedIssueState } from '@overdeck/contracts';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConnectionState } from '../../lib/connectionState';
import { useIssueBuilders } from '../../lib/issueBuilders';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import { useHomeDerivations } from '../../lib/simple/useHomeDerivations';
import { useDashboardStore } from '../../lib/store';
import type { Issue } from '../../types';
import { IssueFeedRow } from '../activityFeed/IssueFeedRow';
import { DirectoryIssueLine } from '../Agents/directory/DirectoryIssueLine';
import { BACKLOG_ORDERS, type IssueSort } from '../backlog/list/backlogRows';
import { IssueRow } from '../backlog/list/IssueRow';
import { backlogRowStatus } from '../backlog/list/rowStatus';
import { FeatureMetaWords } from '../CommandDeck/ProjectTree/FeatureMetaWords';
import { PipelineSection } from '../CommandDeck/PipelineSection';
import type { ProjectFeature } from '../CommandDeck/ProjectTree/feature-types';
import { DialogProvider } from '../DialogProvider';
import { epicOf, ticket as epicTicket } from '../epics/__tests__/epicFixtures';
import { EpicWorkList } from '../epics/EpicWorkList';
import { useTicketWordOf } from '../frame/useTicketWordOf';
import { OrbTooltip } from '../GodView/confluence/OrbTooltip';
import type { ConfluenceOrb } from '../GodView/confluence/useConfluenceData';
import { IssuePeek } from '../issue-detail/IssuePeek';
import { IssueStateBadge } from '../issue-view/IssueHeaderFacts';
import { IssueCard } from '../KanbanBoard/cards/KanbanCards';
import { NeedsYouRow } from '../KanbanBoard/NeedsYouStrip';
import { MobileIssueSheet } from '../mobile/MobileIssueSheet';
import { MobilePipeline } from '../mobile/MobilePipeline';
import { BookIssueList } from '../orders/BookIssueList';
import type { OrderBookView } from '../orders/types';
import { StacksSection } from '../resources/StacksSection';
import { SearchResults } from '../search/SearchResults';
import { SimpleIssuePage } from '../simple/SimpleIssuePage';
import { WorkIssues } from '../work/WorkIssues';
import { useIssueNarrative } from '../Stage/cockpit/StatusNarrative';
import { StartIssueSearch } from '../Stage/HomePane/StartIssueSearch';
import { IssueStateLine } from './IssueStateLine';
import { useStandingOf, useWordsOf } from './useWordsOf';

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

// Work loads its List lazily. After the first time it renders at once.
beforeAll(async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
  const { unmount } = wrap(<WorkIssues layout="list" />);
  await waitFor(() => expect(rows('[data-component="pipeline-view"]')).toHaveLength(1), { timeout: 10_000 });
  unmount();
  vi.unstubAllGlobals();
});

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
    wrap(<><Table sort={{ key: 'rank', desc: false }} /><WorkIssues layout="list" /></>);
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
    wrap(<WorkIssues layout="list" />);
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

/** PAN-8028: one issue in each state, on every surface that says how an issue stands. */
describe('every surface says the word of the table', () => {
  const at = (minutes: number) => new Date(NOW - minutes * MIN).toISOString();
  const agent = { id: 'agent-pan-1', issueId: 'PAN-1', role: 'work', status: 'running', model: 'm', runtime: 'claude-code', startedAt: at(20), lastActivity: at(1), consecutiveFailures: 0, killCount: 0 };
  const pane = { id: 'pane-1', issue: 'PAN-1', role: 'work', harness: 'claude-code', model: 'm', state: 'working' };
  const pr = { url: 'https://example.com/pull/8', number: 8, reviewState: 'none', checks: 'pending', mergeable: true } as const;
  const conversation = {
    id: 7, name: 'fix-login', title: 'Fix login', status: 'active', sessionAlive: true, isWorking: true, issueId: 'PAN-1', createdAt: at(30), lastActivityAt: at(1),
    workedIssues: [{ issueId: 'PAN-1', at: at(1), by: 'commit' }],
  };

  interface State { name: string; word: string; derived: Omit<DerivedIssueState, 'issueId'>; issue?: object; agents?: object[]; panes?: object[]; conversations?: object[] }
  const STATES: readonly State[] = [
    { name: 'backlog', word: 'Not started', derived: { state: 'backlog' }, issue: { status: 'Todo', state: 'todo', hasPlan: false } },
    { name: 'parked', word: 'Parked', derived: { state: 'parked' }, issue: { status: 'Todo', state: 'todo', labels: ['parked'] } },
    { name: 'planned', word: 'Planned, not started', derived: { state: 'planned', branch: { exists: true, aheadOfMain: 1, committedAt: at(60) } } },
    { name: 'planning', word: 'Planning', derived: { state: 'working', plan: 'planning' }, issue: { hasPlan: false }, agents: [{ ...agent, id: 'planning-pan-1', role: 'plan' }], panes: [{ ...pane, role: 'plan' }] },
    { name: 'working with an agent', word: 'Building', derived: { state: 'working', agentLive: true }, agents: [agent], panes: [pane] },
    { name: 'working without an agent', word: 'Building', derived: { state: 'working' }, agents: [{ ...agent, status: 'stopped' }] },
    { name: 'built by a conversation', word: 'Building: Fix login', derived: { state: 'working' }, conversations: [conversation] },
    { name: 'in review', word: 'In review', derived: { state: 'in-review', pr } },
    { name: 'changes requested', word: 'Changes requested', derived: { state: 'changes-requested', pr: { ...pr, reviewState: 'changes-requested' } } },
    { name: 'ready', word: 'Approved, waits for the merge', derived: { state: 'ready', pr: { ...pr, reviewState: 'approved', checks: 'green', approvedAtHead: true } } },
    { name: 'merged', word: 'Merged', derived: { state: 'merged', pr: { ...pr, merged: true } } },
    { name: 'closed', word: 'Closed', derived: { state: 'closed' }, issue: { status: 'Done', state: 'done' } },
    { name: 'needs you', word: 'Needs you', derived: { state: 'working', attention: 'needs-you', agentLive: true }, agents: [{ ...agent, hasPendingQuestion: true, pendingQuestionCount: 1 }], panes: [{ ...pane, state: 'blocked' }] },
  ];

  /** Every word of the table and every retired one, the longest first, so that "In review, a test failed" is not "In review". */
  const KNOWN = [...new Set([
    ...Object.values(ISSUE_WORDS), ...STATES.map(({ word }) => word),
    'Writing code', 'Paused mid-work', 'Being checked', 'Problems found', 'Almost there', 'Set aside', 'Unmerged commits', 'Agent working', 'Ready to merge',
  ])].sort((a, b) => b.length - a.length);
  function wordsIn(text: string): string[] {
    const found: string[] = [];
    for (const word of KNOWN) {
      const parts = text.split(word);
      found.push(...parts.slice(1).map(() => word));
      text = parts.join('|');
    }
    return found;
  }

  const FEATURE = { issueId: 'PAN-1', title: 'Fix the login', projectName: 'o', branch: 'b', status: 'open', stateLabel: 'Open', agentStatus: null, createdAt: at(300), hasPlanning: false, hasPrd: false, hasState: false, isShadow: false, sessions: [] } as ProjectFeature;
  const ORB = { id: 'PAN-1', project: 'o', role: 'work', stage: 'WORK', title: 'Fix the login', state: 'active', labels: [], yieldReason: null, warn: null, broken: false } as unknown as ConfluenceOrb;
  const state = () => useDashboardStore.getState();
  const derivedNow = () => state().derivedIssueStateByIssueId['PAN-1']!;
  const issueNow = () => state().issuesRaw[0] as Issue;

  function RowLine() { return <IssueStateLine issueId="PAN-1" standing={useStandingOf()('PAN-1')} />; }
  function LeftRow() { return <FeatureMetaWords issueId="PAN-1" state={undefined} opened={{}} standing={useStandingOf()('PAN-1')} lead={null} />; }
  function HomeRow() { return <p>{useHomeDerivations().byIdentifier.get('pan-1')!.display.title}</p>; }
  function Lanes() {
    const { builders } = useIssueBuilders();
    return <PipelineSection entries={[{ feature: FEATURE, derived: derivedNow(), phase: 'work', builder: builders['PAN-1'] }]} issueCosts={{}} agentsPending={false} filter="" sort={{ key: 'rank', desc: false }} nodeById={new Map()} onOpenIssue={() => undefined} />;
  }
  function BacklogRow() {
    const facts = { ready: true, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: true, objection: false, gate: 'auto', epic: false } as const;
    const { status } = backlogRowStatus({ facts, words: useWordsOf()('PAN-1'), autoPickupBacklog: false, activeBookName: null });
    return <IssueRow testId="backlog-row" issueId="PAN-1" title="Fix the login" filter="" status={status} opened={{}} onOpen={() => undefined} onContextMenuOpen={() => undefined} />;
  }
  function Card() { return <IssueCard issue={issueNow()} standing={useStandingOf()('PAN-1')} isSelected={false} onSelect={() => undefined} />; }
  function FeedRowOf() { return <IssueFeedRow row={{ kind: 'issue', key: 'issue:PAN-1', issueId: 'PAN-1', projectKey: 'o', title: 'Fix the login', stage: 'notice', summary: 'Something happened.', at: at(3), trail: [], needsYou: false, prNumber: null, retry: null, link: null }} now={new Date(NOW)} standing={useStandingOf()('PAN-1')} />; }
  function TicketRow() {
    const wordOf = useTicketWordOf();
    return <p>{wordOf({ id: 'w', projectId: 'o', kind: 'issue', origin: 'pipeline', name: 'w', issueId: 'PAN-1', isFavorite: false, isArchived: false, title: null, lastAccessedAt: 0, pipeline: { state: derivedNow().state } })}</p>;
  }
  const bookOf = (): OrderBookView => ({
    id: 'b', name: 'Book', status: 'ready', phase: 'active', queuePosition: 1, finished: false, settings: { laneAConcurrency: 2, posture: 'open' }, createdAt: at(9), updatedAt: at(9),
    items: [{ issue: 'PAN-1', lane: 'A', order: 1, prereqs: [], reVerify: false, addedAt: at(9), addedBy: 'operator' }],
    progress: { total: 1, landed: 0, drained: false, items: [{ issue: 'PAN-1', closed: false, parked: false, terminal: false }] }, prerequisiteTerminal: {},
  });

  /** [name, what to render, where the issue's own words stand, the states that the surface leaves out] */
  const SIMPLE_PAGE = '[data-component="simple-issue-page"]';
  type Surface = [name: string, ui: () => React.ReactElement, scope: string, leavesOut?: readonly string[]];
  const SURFACES: Surface[] = [
    ['the line of a row', () => <RowLine />, '[data-testid="issue-state-words"]'],
    ['the left list', () => <LeftRow />, '[data-testid="issue-state-words"]'],
    ['the lanes of Home', () => <Lanes />, '[data-testid="pipeline-row"] [data-cell="status"]'],
    ['Work', () => <WorkIssues layout="list" />, WORK],
    ['a card of the Board', () => <Card />, '[data-testid="issue-card-PAN-1"]'],
    ['a row of Backlog', () => <BacklogRow />, '[data-cell="status"]'],
    ['an order book', () => <BookIssueList book={bookOf()} />, '[data-issue="PAN-1"]'],
    ['a row of Home', () => <HomeRow />, 'p'],
    ['the badge in the header', () => <IssueStateBadge issueId="PAN-1" agents={[]} />, '[data-testid="drawer-state-badge"]'],
    ['the hover card', () => <IssuePeek issueId="PAN-1"><div data-testid="row">row</div></IssuePeek>, '[data-testid="issue-peek-state"]'],
    ['the Simple page', () => <SimpleIssuePage issueId="PAN-1" />, SIMPLE_PAGE],
    ['Activity', () => <FeedRowOf />, '[data-testid="feed-badge"]'],
    ['an agent of the Agents page', () => <DirectoryIssueLine entry={{ issueId: 'PAN-1', issueTitle: 'Fix the login', parentId: null } as never} parent={undefined} onSelectEntry={() => undefined} />, '[data-component="directory-issue-line"]'],
    ['the tooltip of God View', () => <OrbTooltip orb={ORB} anchor={{ x: 0, y: 0, canvasWidth: 900 }} hookRate={0} eventsFired={0} />, '.confluence-tooltip-chips'],
    ['the search', () => <Command><SearchResults groupedResults={{ github: [{ issue: { ...issueNow(), source: 'github' }, score: 1, matchType: 'title' }] } as never} onSelect={() => undefined} onExternalLink={() => undefined} /></Command>, '[cmdk-item]'],
    ['Start an issue', () => <StartIssueSearch query="" onQueryChange={() => undefined} placeholder="" options={[{ issueId: 'PAN-1', title: 'Fix the login', state: null, outcome: 'start', loaded: true } as never]} hidden={0} onChoose={() => undefined} tracker={undefined} projectName="o" createLabel="" onCreate={() => undefined} onLeave={() => undefined} />, '[role="option"]'],
    ['a stack of the machine', () => <StacksSection stacks={[{ id: 's', issueId: 'PAN-1', issueTitle: 'Fix the login', composeProject: 'c', serviceCount: 0, services: [], aggregates: { cpuPercent: 1, memoryBytes: 1, diskBytes: 1 }, state: 'backlog' }]} filter="" groupBy="workspace" />, '[data-testid="stack-card"]'],
    ['a ticket workspace', () => <TicketRow />, 'p'],
    ['a ticket of an epic', () => <EpicWorkList epic={epicOf([epicTicket('PAN-1', 'in-progress', { stateText: 'In QA' })])} conversations={[]} />, '[data-testid="epic-row-PAN-1"]'],
  ];
  /** The phone does not name the conversation. */
  const PHONE: Surface[] = [
    ['the phone list', () => <MobilePipeline onOpen={() => undefined} />, 'li[data-issue-id]', ['backlog', 'parked', 'closed']],
    ['the phone sheet', () => <MobileIssueSheet issueId="PAN-1" onBack={() => undefined} />, '[data-testid="mobile-issue-state"] dd'],
  ];

  function show(ui: () => React.ReactElement, { derived, issue, agents = [], panes = [], conversations = [] }: State) {
    useDashboardStore.setState({
      agentsById: Object.fromEntries(agents.map((entry) => [(entry as { id: string }).id, entry])), backendPanesById: Object.fromEntries(panes.map((entry) => [(entry as { id: string }).id, entry])),
      bootstrapComplete: true, derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', ...derived } },
      issuesRaw: [{
        id: 'PAN-1', identifier: 'PAN-1', title: 'Fix the login', status: 'In Progress', state: 'in_progress', priority: 2, labels: [], url: 'https://example.com/1', hasPlan: true,
        taskCounts: { completed: 0, total: 7 }, createdAt: at(300), updatedAt: at(5), ...issue,
      }],
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(['command-deck-projects'], []);
    client.setQueryData(['conversations'], conversations);
    const view = render(<QueryClientProvider client={client}><DialogProvider>{ui()}</DialogProvider></QueryClientProvider>);
    const row = screen.queryByTestId('row');
    if (row) {
      fireEvent.mouseEnter(row);
      act(() => { vi.advanceTimersByTime(400); });
    }
    return view;
  }

  /** The words that a surface shows for each state; null where it does not show the issue. */
  function shown([, ui, scope]: Surface) {
    return Object.fromEntries(STATES.map((entry) => {
      const view = show(ui, entry);
      const found = document.querySelector(scope);
      // The track of the Simple page names every step, also the ones to come.
      found?.querySelectorAll('[role="list"]').forEach((track) => track.replaceChildren());
      const words = found && wordsIn(found.textContent ?? '');
      view.unmount();
      // A sentence of the Simple page may start with the word of its title.
      return [entry.name, words && scope === SIMPLE_PAGE ? [...new Set(words)] : words];
    }));
  }
  const expected = (leavesOut: readonly string[] = [], wordOf = ({ word }: State) => word) => Object.fromEntries(
    STATES.map((entry) => [entry.name, leavesOut.includes(entry.name) ? null : [wordOf(entry)]]),
  );

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    window.history.replaceState(null, '', '/');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
    useConnectionState.setState({ hasSnapshot: true, liveSnapshot: true });
  });
  // The card of the Board asks for the models after its first answer.
  afterEach(async () => { await vi.advanceTimersByTimeAsync(0); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('has the word of issueStateWords for each issue of the table', () => {
    function Words() { return <p>{useWordsOf()('PAN-1').text}</p>; }
    expect(shown(['', () => <Words />, 'p'])).toEqual(expected());
  });

  it.each(SURFACES)('%s', (...surface) => {
    expect(shown(surface)).toEqual(expected(surface[3]));
  });

  it.each(PHONE)('%s', (...surface) => {
    expect(shown(surface)).toEqual(expected(surface[3], ({ word }) => word.split(':')[0]!));
  });

  it('a row of the Needs you strip', () => {
    const ASKS = { key: 'issue:PAN-1', kind: 'pending-input', title: 'Fix the login', ask: 'Which path?', issueId: 'PAN-1', open: () => undefined } as NeedsYouItem;
    function StripRow() {
      return <NeedsYouRow item={useHomeDerivations().byIdentifier.get('pan-1')!} kind="question" asks={ASKS} onOpen={() => undefined} />;
    }
    expect(shown(['', () => <StripRow />, '[data-needs-you="PAN-1"]'])).toEqual(expected());
  });

  it('the top of an issue has the headline of the table, which names no other state', () => {
    const Headline = ({ workRunning }: { workRunning: boolean }) => <h3>{useIssueNarrative('PAN-1', workRunning).headline}</h3>;
    for (const entry of STATES) {
      const view = show(() => <Headline workRunning={entry.panes?.[0] === pane} />, entry);
      const text = screen.getByRole('heading', { level: 3 }).textContent!;
      expect([entry.name, ...wordsIn(text).filter((word) => word !== entry.word && word !== 'Ready to merge')]).toEqual([entry.name]);
      view.unmount();
    }
  });

  it('a start that was accepted and has no agent says so beside the word', () => {
    const planned = STATES.find(({ name }) => name === 'planned')!;
    show(() => <IssueStateBadge issueId="PAN-1" agents={[]} />, { ...planned, derived: { ...planned.derived, workStart: { status: 'not-started', at: at(0), error: 'gave up' } } });
    expect(screen.getByTestId('drawer-state-badge')).toHaveTextContent(/^Planned, not started$/);
    expect(screen.getByTestId('issue-state-note')).toHaveTextContent('Work agent not started');
  });
});
