import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlywheelInFlightRow, FlywheelLastTick } from '@overdeck/contracts';

import { EMPTY_QUESTION_FEED, type AgentQuestion } from '../../../lib/agentQuestions';
import { useDashboardStore } from '../../../lib/store';
import { FlywheelNeedsYouCards } from '../FlywheelNeedsYouCards';
import { LONG_TICK_ITEM, LONG_TICK_OLD_CONTEXT } from '../../../../tests/fixtures/flywheel-long-tick';
import { DialogProvider } from '../../DialogProvider';
import { StartWaitDialogHost } from '../../StartWaitDialogHost';
import { pickupStateAnswer } from '../../../test-utils/pickupStateAnswer';
import { renderWithQuery as renderBare, stubFetch } from './fixtures';
import { OWN_ISSUE_URL, renderWithDrawer } from '../../issue-link/__tests__/drawerWindow';

const renderWithQuery = (ui: ReactElement) => renderBare(<DialogProvider>{ui}<StartWaitDialogHost /></DialogProvider>);

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'test' }),
}));

const NOW = new Date(2026, 10, 14, 14, 21).getTime();
const raisedAt = new Date(2026, 10, 14, 14, 12).toISOString();

function tick(needsYouItems: NonNullable<FlywheelLastTick['needsYouItems']>): FlywheelLastTick {
  return {
    tick: 41, pick: null, phase: 'watch', inFlight: [], needsYou: needsYouItems.map((item) => item.text).join('; '),
    at: new Date(NOW).toISOString(), needsYouItems,
  };
}

function row(issueId: string, action?: NonNullable<FlywheelInFlightRow['blocker']>['action']): FlywheelInFlightRow {
  return {
    issueId, title: issueId, state: 'working', liveAgents: 0, inTick: true, lastJournal: null,
    ...(action ? { blocker: { kind: 'start-failed', severity: 'needs-you', text: 'auto-start failed: no work agent came up', action } } : {}),
  };
}

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn(), loading: vi.fn(), info: vi.fn(), dismiss: vi.fn() } }));
vi.mock('../../../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));

const seedPlanned = () => useDashboardStore.setState({
  issuesRaw: [{ id: '1', identifier: 'PAN-5300', title: 'Do it', labels: [], hasPlan: true }], derivedIssueStateByIssueId: {},
} as unknown as Parameters<typeof useDashboardStore.setState>[0]);

afterEach(() => vi.unstubAllGlobals());

describe('FlywheelNeedsYouCards (PAN-5283 FR-8)', () => {
  it('a free-text item gets jump and link but no action button', () => {
    stubFetch(() => undefined);
    const onNeedsYouClick = vi.fn();
    renderWithQuery(
      <FlywheelNeedsYouCards
        tick={tick([{ text: 'Approve the Fly image <https://fly.io/x>', firstRaisedTick: 35, firstRaisedAt: raisedAt, firstRaisedMessageId: 'm35' }])}
        inFlight={[]}
        nowMs={NOW}
        onNeedsYouClick={onNeedsYouClick}
      />,
    );
    expect(screen.getByTestId('flywheel-needs-you-link')).toHaveAttribute('href', 'https://fly.io/x');
    fireEvent.click(screen.getByTestId('flywheel-needs-you-jump'));
    expect(onNeedsYouClick).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'm35', label: 'Approve the Fly image' }));
    expect(screen.queryByTestId('flywheel-needs-you-start')).toBeNull();
    expect(screen.queryByTestId('flywheel-needs-you-open')).toBeNull();
    expect(screen.queryByTestId('flywheel-needs-you-waiver')).toBeNull();
  });

  it('PAN-8088: the title of a card about an own issue opens the drawer, and the card does not jump', () => {
    stubFetch(() => undefined);
    const onNeedsYouClick = vi.fn();
    const openIssue = renderWithDrawer(
      <DialogProvider>
        <FlywheelNeedsYouCards
          tick={tick([{ text: `Approve the plan <${OWN_ISSUE_URL}>`, firstRaisedTick: 35, firstRaisedAt: raisedAt, firstRaisedMessageId: 'm35' }])}
          inFlight={[]}
          nowMs={NOW}
          onNeedsYouClick={onNeedsYouClick}
        />
      </DialogProvider>,
    );
    const link = screen.getByTestId('flywheel-needs-you-link');
    expect(fireEvent.click(link)).toBe(false);
    expect(openIssue).toHaveBeenCalledExactlyOnceWith('PAN-8020', undefined, OWN_ISSUE_URL, undefined);
    expect(onNeedsYouClick).not.toHaveBeenCalled();
  });

  it('PAN-8088: a pull request target stays a link, and the card does not jump', () => {
    stubFetch(() => undefined);
    const onNeedsYouClick = vi.fn();
    const openIssue = renderWithDrawer(
      <DialogProvider>
        <FlywheelNeedsYouCards
          tick={tick([{ text: 'Look at the PR <https://github.com/eltmon/overdeck/pull/1>', firstRaisedTick: 35, firstRaisedAt: raisedAt, firstRaisedMessageId: 'm35' }])}
          inFlight={[]}
          nowMs={NOW}
          onNeedsYouClick={onNeedsYouClick}
        />
      </DialogProvider>,
    );
    expect(fireEvent.click(screen.getByTestId('flywheel-needs-you-link'))).toBe(true);
    expect(openIssue).not.toHaveBeenCalled();
    expect(onNeedsYouClick).not.toHaveBeenCalled();
  });

  it('shows the hover card on an own issue, in the words and as the target, and none on a pull request (PAN-8072)', () => {
    vi.useFakeTimers();
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList);
    const requests: string[] = [];
    stubFetch((url) => { requests.push(url); return undefined; });
    useDashboardStore.setState({ issuesRaw: [{ id: '1', identifier: 'PAN-8020', title: 'Do it', labels: [] }], derivedIssueStateByIssueId: {} } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    renderWithDrawer(
      <DialogProvider>
        <FlywheelNeedsYouCards
          tick={tick([
            { text: `Approve the plan <${OWN_ISSUE_URL}>`, firstRaisedTick: 35, firstRaisedAt: raisedAt },
            { text: 'Look at the PR <https://github.com/eltmon/overdeck/pull/1>', firstRaisedTick: 35, firstRaisedAt: raisedAt },
            { text: 'Merge PAN-8020', firstRaisedTick: 35, firstRaisedAt: raisedAt },
          ])}
          inFlight={[]}
          nowMs={NOW}
        />
      </DialogProvider>,
    );
    const [target, pullRequest] = screen.getAllByTestId('flywheel-needs-you-link');
    const segment = screen.getByTestId('flywheel-needs-you-issue');
    expect(segment).toHaveAttribute('href', '/issues/PAN-8020');
    // The cards read what the main layout holds; the open hover card reads its own state.
    expect(requests.filter((url) => /registered-projects|issue-homes/.test(url))).toEqual([]);
    const before = requests.length;
    const cardOn = (element: HTMLElement) => {
      fireEvent.mouseEnter(element);
      act(() => { vi.advanceTimersByTime(400); });
      const shown = document.querySelector('[data-component="issue-peek"]') !== null;
      fireEvent.keyDown(window, { key: 'Escape' });
      return shown;
    };
    expect(cardOn(pullRequest!)).toBe(false);
    expect(requests).toHaveLength(before);
    expect(cardOn(target!)).toBe(true);
    expect(cardOn(segment)).toBe(true);
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('card shows why and since', () => {
    stubFetch(() => undefined);
    renderWithQuery(
      <FlywheelNeedsYouCards
        tick={tick([{ text: 'Fix main', firstRaisedTick: 12, firstRaisedAt: raisedAt, context: 'CI is red on main.' }])}
        inFlight={[]}
        nowMs={NOW}
      />,
    );
    expect(screen.getByTestId('flywheel-needs-you-why')).toHaveTextContent('CI is red on main.');
    expect(screen.getByTestId('flywheel-needs-you-since')).toHaveTextContent('tick 12 · 14:12 · 9m ago');
  });

  it('renders bold text and links, and a click on a link does not jump (PAN-7710)', () => {
    stubFetch(() => undefined);
    const onNeedsYouClick = vi.fn();
    renderWithQuery(
      <FlywheelNeedsYouCards
        tick={tick([{
          text: LONG_TICK_ITEM, firstRaisedTick: 1199, firstRaisedAt: raisedAt, firstRaisedMessageId: 'm1199',
          context: `${LONG_TICK_OLD_CONTEXT} <img src=x onerror=alert(1)>`,
        }])}
        inFlight={[]}
        nowMs={NOW}
        onNeedsYouClick={onNeedsYouClick}
      />,
    );
    const text = screen.getByTestId('flywheel-needs-you-why');
    expect(text.querySelector('strong')).toHaveTextContent('Deleting an account');
    expect(text.textContent).not.toMatch(/\*\*|\]\(/);
    // Raw HTML stays text.
    expect(text.querySelector('img')).toBeNull();
    expect(text).toHaveTextContent('<img src=x onerror=alert(1)>');
    const link = within(text).getByRole('link', { name: 'PAN-9101' });
    expect(link).toHaveAttribute('href', 'https://github.com/eltmon/overdeck/issues/9101');
    expect(link).toHaveAttribute('target', '_blank');
    fireEvent.click(link);
    expect(onNeedsYouClick).not.toHaveBeenCalled();
    fireEvent.click(text.querySelector('strong')!);
    expect(onNeedsYouClick).toHaveBeenCalledTimes(1);
  });

  it('start button asks for confirmation before posting /api/agents', async () => {
    const fetchMock = stubFetch((url) => (url === '/api/agents' ? Response.json({ success: true }) : undefined));
    seedPlanned();
    renderWithQuery(
      <FlywheelNeedsYouCards tick={tick([{ text: 'Start PAN-5300', firstRaisedTick: 40, firstRaisedAt: raisedAt }])} inFlight={[row('PAN-5300', 'start-issue')]} nowMs={NOW} />,
    );
    const start = screen.getByTestId('flywheel-needs-you-start');
    expect(start).toHaveTextContent('Start PAN-5300');
    fireEvent.click(start);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(start).toHaveTextContent('Confirm start');
    fireEvent.click(start);
    // Before the start it reads what the issue waits for (PAN-8032).
    const starts = () => fetchMock.mock.calls.filter(([url]) => String(url) === '/api/agents');
    await waitFor(() => expect(starts()).toHaveLength(1));
    const [, init] = starts()[0]!;
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ issueId: 'PAN-5300' });
    expect(await screen.findByText('Start requested')).toBeInTheDocument();
  });

  it('a refused start says why in the shared toast and offers the button again (PAN-8025)', async () => {
    const fetchMock = stubFetch((url) => (url === '/api/agents' ? Response.json({ error: 'Spawn failed' }, { status: 500 }) : undefined));
    seedPlanned();
    renderWithQuery(
      <FlywheelNeedsYouCards tick={tick([{ text: 'Start PAN-5300', firstRaisedTick: 40, firstRaisedAt: raisedAt }])} inFlight={[row('PAN-5300', 'start-issue')]} nowMs={NOW} />,
    );
    fireEvent.click(screen.getByTestId('flywheel-needs-you-start'));
    fireEvent.click(screen.getByTestId('flywheel-needs-you-start'));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringContaining('PAN-5300 did not start: '), expect.objectContaining({ id: 'start-PAN-5300' })));
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === '/api/agents')).toHaveLength(1);
    await waitFor(() => expect(screen.getByTestId('flywheel-needs-you-start')).toHaveTextContent('Start PAN-5300'));
    expect(screen.queryByText('Start requested')).toBeNull();
  });

  it('asks once before it starts a parked issue, and Cancel sends nothing (PAN-8078)', async () => {
    const fetchMock = stubFetch((url) => (url.startsWith('/api/backlog/issue-state') ? pickupStateAnswer({}, { parked: true }) : undefined));
    seedPlanned();
    renderWithQuery(
      <FlywheelNeedsYouCards tick={tick([{ text: 'Start PAN-5300', firstRaisedTick: 40, firstRaisedAt: raisedAt }])} inFlight={[row('PAN-5300', 'start-issue')]} nowMs={NOW} />,
    );
    fireEvent.click(screen.getByTestId('flywheel-needs-you-start'));
    fireEvent.click(screen.getByTestId('flywheel-needs-you-start'));
    const question = await screen.findByRole('alertdialog', { name: 'Start PAN-5300?' });
    expect(question).toHaveTextContent('It was set aside, so nothing starts it by itself. It keeps that mark.');
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByTestId('flywheel-needs-you-start')).toHaveTextContent('Start PAN-5300'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === '/api/agents')).toEqual([]);
  });

  it('waiver action renders the test-removal waiver control', async () => {
    stubFetch((url) => (url.includes('/test-removal-waiver') ? Response.json({ waiver: null }) : undefined));
    renderWithQuery(
      <FlywheelNeedsYouCards
        tick={tick([{ text: 'Waive the test removal on PAN-5095', firstRaisedTick: 38, firstRaisedAt: raisedAt }])}
        inFlight={[{ ...row('PAN-5095'), blocker: { kind: 'test-removal-waiver', severity: 'needs-you', text: 'x', action: 'waive-test-removal' } }]}
        nowMs={NOW}
      />,
    );
    expect(screen.getAllByTestId('flywheel-needs-you-item')).toHaveLength(1);
    expect(screen.getByTestId('flywheel-needs-you-waiver')).toBeInTheDocument();
  });

  it('answer-agent opens the issue', () => {
    stubFetch(() => undefined);
    const onNavigateIssue = vi.fn();
    renderWithQuery(
      <FlywheelNeedsYouCards tick={null} inFlight={[row('PAN-7', 'answer-agent')]} nowMs={NOW} onNavigateIssue={onNavigateIssue} />,
    );
    fireEvent.click(screen.getByTestId('flywheel-needs-you-open'));
    expect(onNavigateIssue).toHaveBeenCalledWith('PAN-7');
  });

  it('clicking an inner link does not jump', () => {
    stubFetch(() => undefined);
    const onNeedsYouClick = vi.fn();
    const onNavigateIssue = vi.fn();
    renderWithQuery(
      <FlywheelNeedsYouCards
        tick={tick([{ text: 'Merge eltmon/overdeck#5127 for PAN-5095', firstRaisedTick: 3, firstRaisedAt: raisedAt, firstRaisedMessageId: 'm3' }])}
        inFlight={[row('PAN-5095')]}
        nowMs={NOW}
        onNeedsYouClick={onNeedsYouClick}
        onNavigateIssue={onNavigateIssue}
      />,
    );
    fireEvent.click(screen.getByTestId('flywheel-needs-you-pr'));
    fireEvent.click(screen.getByTestId('flywheel-needs-you-issue'));
    expect(onNavigateIssue).toHaveBeenCalledWith('PAN-5095');
    expect(onNeedsYouClick).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('flywheel-needs-you-item'));
    expect(onNeedsYouClick).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'm3', label: 'Merge eltmon/overdeck#5127 for PAN-5095' }));
  });

  it('an item of the tick has an answer line, a card of an in-flight row has none (PAN-7710)', () => {
    stubFetch(() => undefined);
    renderWithQuery(
      <FlywheelNeedsYouCards tick={tick([{ text: 'Which name?', firstRaisedTick: 3, firstRaisedAt: raisedAt }])} inFlight={[row('PAN-7', 'answer-agent')]} nowMs={NOW} />,
    );
    const [asked, blocked] = screen.getAllByTestId('flywheel-needs-you-item');
    expect(within(asked!).getByRole('textbox', { name: 'Your answer to the Flywheel' })).toBeInTheDocument();
    expect(within(blocked!).queryByRole('textbox')).toBeNull();
  });

  it('a question of the loop starts open, so its choices show at once (PAN-7710)', () => {
    stubFetch(() => undefined);
    const question: AgentQuestion = {
      id: 'q-0000000a', title: 'Close epic PAN-5848?', askerKind: 'conversation', askerId: 'conv-flywheel', askerLabel: 'Flywheel', askerEnded: false,
      issueId: null, context: 'All of its items shipped.', choices: [{ label: 'Close it', effect: 'I close it.' }, { label: 'Keep it', effect: 'It stays.' }],
      recommended: 0, careful: false, link: null, allowFreeAnswer: true, askedAt: raisedAt, status: 'open', answer: null, lastError: null,
    };
    renderWithQuery(<FlywheelNeedsYouCards tick={null} inFlight={[]} nowMs={NOW} feed={{ ...EMPTY_QUESTION_FEED, questions: [question] }} />);
    expect(screen.getAllByTestId('agent-question-choice')).toHaveLength(2);
  });

  it('says on its own card how a jump stands, and that an item of the run before has no message (PAN-7710)', () => {
    stubFetch(() => undefined);
    const items = [
      { text: 'which name?', firstRaisedTick: 3, firstRaisedAt: raisedAt, firstRaisedMessageId: 'm3' },
      { text: 'which address?', firstRaisedTick: 3, firstRaisedAt: raisedAt, firstRaisedMessageId: 'm3' },
      { text: 'from before', firstRaisedTick: 2, firstRaisedAt: raisedAt },
    ];
    const lines = (state: 'looking' | 'done' | 'message-only' | 'missing') => {
      const { unmount } = renderWithQuery(<FlywheelNeedsYouCards tick={tick(items)} inFlight={[]} nowMs={NOW} jump={{ key: 'which name?', state }} />);
      const text = screen.getAllByTestId('flywheel-needs-you-item').map((card) => within(card).queryByTestId('flywheel-needs-you-jump-status')?.textContent ?? null);
      expect(within(screen.getAllByTestId('flywheel-needs-you-item')[2]!).queryByTestId('flywheel-needs-you-jump')).toBeNull();
      unmount();
      return text;
    };
    const before = 'The message that raised this is not in this conversation.';
    expect(lines('looking')).toEqual(['Looking for the message…', null, before]);
    expect(lines('done')).toEqual([null, null, before]);
    expect(lines('message-only')).toEqual(['The message is open, but no paragraph in it matches this item.', null, before]);
    expect(lines('missing')).toEqual(['This message could not be found in the conversation.', null, before]);
  });

  it('renders nothing when there is nothing to ask', () => {
    stubFetch(() => undefined);
    const { container } = renderWithQuery(<FlywheelNeedsYouCards tick={null} inFlight={[row('PAN-1')]} nowMs={NOW} />);
    expect(container).toBeEmptyDOMElement();
  });
});
