import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlywheelDerivedStatus } from '@overdeck/contracts';
import { needsYouItemKey } from '@overdeck/contracts';

vi.mock('../../components/flywheel/FlywheelConversationPane', () => ({
  FlywheelConversationPane: ({ target, onTargetHandled }: { target?: { messageId: string; nonce: number } | null; onTargetHandled?: () => void }) => (
    <div data-testid="flywheel-conversation-pane" data-target={target ? `${target.messageId}#${target.nonce}` : ''}>
      <button type="button" data-testid="mock-target-handled" onClick={onTargetHandled}>handled</button>
    </div>
  ),
}));
vi.mock('../../components/flywheel/FlywheelOrderBookCard', () => ({ FlywheelOrderBookCard: () => null }));
// Both have their own tests and their own network; here only their presence
// in the page matters, and an unmocked one leaks fetches past the test body.
vi.mock('../../components/flywheel/FlywheelHeadlineStrip', () => ({
  FlywheelHeadlineStrip: () => <section aria-label="Flywheel headline" />,
}));
// PAN-4753 WI-11: the component's own tests cover the cards; here only its placement matters.
vi.mock('../../components/merge-train/train/MergeTrain', () => ({
  MergeTrain: ({ placement, onOpenProject }: { placement: string; onOpenProject?: (deckKey: string) => void }) => (
    <div data-testid="merge-train-component" data-placement={placement}>
      <button type="button" data-testid="mock-open-project" onClick={() => onOpenProject?.('mind-your-now')}>open</button>
    </div>
  ),
}));

import { GitHubRateLimitBanner } from '../../components/GitHubRateLimitBanner';
import { useDashboardStore } from '../../lib/store';
import { FLYWHEEL_SPLIT_STORAGE_KEY, FlywheelPage } from '../FlywheelPage';
import { flywheelStatus, renderWithQuery, stubFetch } from '../../components/flywheel/__tests__/fixtures';
import { consumePendingReveal, requestRevealNeedsYou } from '../../lib/flywheelReveal';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { consumeNeedsYouPassage, reportNeedsYouMessageMissing } from '../../lib/needsYouPassage';

const config = { auto_pickup_backlog: false, require_uat_before_merge: true, merge_train_enabled: true, batch_size: 3, batch_wait_minutes: 30 };

const BOARD = {
  masterEnabled: true,
  projects: [{
    projectKey: 'overdeck', projectName: 'overdeck', repo: 'eltmon/overdeck', forge: 'github', polyrepo: null,
    enabled: true, override: null, mode: 'auto', cooldownMinutes: 5, window: null, strikes: [], recent: [], batches: [],
    cars: [
      { issueId: 'PAN-1', state: 'cooldown', liveBatch: null },
      { issueId: 'PAN-2', state: 'held', liveBatch: null },
    ],
  }],
};

// The Stats tab and the headline strip share the ['flywheel','stats',30] query.
const STATS = {
  window: { days: 30, since: '2026-08-24T00:00:00.000Z', until: '2026-09-23T00:00:00.000Z' },
  generatedAt: '2026-09-23T10:00:00.000Z',
  criteria: {
    c1_bugRate: { value: 0.25, count: 3, denominator: 12, status: 'yellow', trend: 'flat', dataSufficient: true },
    c2_p0Bugs: { value: 0, status: 'green', trend: 'flat', dataSufficient: true },
  },
  bugs: [],
};

function setup(status: FlywheelDerivedStatus | 'unreachable', opts: { pendingInput?: unknown[] } = {}) {
  return stubFetch((url, init) => {
    if (url === '/api/flywheel/status') {
      return status === 'unreachable' ? new Response('{}', { status: 503 }) : Response.json(status);
    }
    if (url === '/api/merge-train/config' && init?.method === 'POST') {
      return Response.json({ ...config, ...(JSON.parse(String(init.body)) as object) });
    }
    if (url === '/api/merge-train/config') return Response.json(config);
    if (url.startsWith('/api/merge-train/board')) return Response.json(BOARD);
    if (url === '/api/flywheel/state') return Response.json({ exists: false, path: '.pan/flywheel/state.md', content: null, lastModified: null });
    if (url === '/api/flywheel/report') return Response.json({ exists: false, path: '.pan/flywheel/report.md', content: null, lastModified: null });
    if (url.startsWith('/api/flywheel/stats')) return Response.json(STATS);
    if (url === '/api/conversations/pending-input') return Response.json(opts.pendingInput ?? []);
    return undefined;
  });
}

const paneTarget = () => screen.getByTestId('flywheel-conversation-pane').dataset.target;

describe('FlywheelPage (PAN-3964 FR-8)', () => {
  // The reveal flag is module state: clear it so one test cannot steer the next.
  beforeEach(() => { consumePendingReveal(); });
  beforeEach(() => {
    useAskUserQuestionUiStore.setState({ reopenId: null, reopenNonce: 0, answeredToolUseIds: new Set() });
  });
  afterEach(() => vi.useRealTimers());
  afterEach(() => { vi.unstubAllGlobals(); consumePendingReveal(); });
  afterEach(() => useDashboardStore.setState({ githubQuota: null }));

  it('mounts the merge train in the left rail even when idle (PAN-4199 ac3, PAN-4753 WI-11)', async () => {
    setup(flywheelStatus({ run: 'idle', conversation: null, lastTick: null, freshness: null }));
    renderWithQuery(<FlywheelPage />);
    await screen.findByTestId('flywheel-run-chip');
    expect(screen.getByRole('region', { name: 'Merge train' })).toBeInTheDocument();
    expect(screen.getByTestId('merge-train-component')).toBeInTheDocument();
  });

  it('passes onOpenProject through the rail to the merge train (PAN-5679)', async () => {
    setup(flywheelStatus({ run: 'idle', conversation: null, lastTick: null, freshness: null }));
    const onOpenProject = vi.fn();
    renderWithQuery(<FlywheelPage onOpenProject={onOpenProject} />);
    await screen.findByTestId('flywheel-run-chip');
    fireEvent.click(screen.getByTestId('mock-open-project'));
    expect(onOpenProject).toHaveBeenCalledTimes(1);
    expect(onOpenProject).toHaveBeenCalledWith('mind-your-now');
  });

  it.each([
    [flywheelStatus(), 'running · tick 3', 'info'],
    [flywheelStatus({ run: 'paused' }), 'paused', 'warning'],
    [flywheelStatus({ run: 'idle', conversation: null, lastTick: null, freshness: null }), 'idle', 'neutral'],
  ] as const)('header run chip for %#', async (status, label, tone) => {
    setup(status);
    renderWithQuery(<FlywheelPage />);
    const chip = await screen.findByTestId('flywheel-run-chip');
    expect(chip).toHaveTextContent(label);
    expect(chip).toHaveAttribute('data-tone', tone);
    expect(screen.getByTestId('flywheel-inflight-count')).toHaveTextContent(`${status.inFlight.length} in flight · 0 shipped today`);
  });

  it.each([
    ['live', '2026-09-23T09:59:40.000Z'],
    ['breathing', '2026-09-23T09:50:00.000Z'],
  ] as const)('the run chip is the only toned badge while the loop ticks (%s)', async (freshness, at) => {
    setup(flywheelStatus({ freshness, lastTick: { ...flywheelStatus().lastTick!, at } }));
    renderWithQuery(<FlywheelPage />);
    const chip = await screen.findByTestId('flywheel-run-chip');
    const header = chip.closest('header')!;
    expect(header.querySelector('[data-testid="flywheel-freshness"]')).not.toBeNull();
    expect([...header.querySelectorAll('[data-tone]')]).toEqual([chip]);
  });

  it('a stalled loop puts its red badge before the run chip', async () => {
    setup(flywheelStatus({ freshness: 'stalled', lastTick: { ...flywheelStatus().lastTick!, at: '2026-09-23T09:00:00.000Z' } }));
    renderWithQuery(<FlywheelPage />);
    const chip = await screen.findByTestId('flywheel-run-chip');
    const freshness = chip.closest('header')!.querySelector('[data-testid="flywheel-freshness"]')!;
    expect(freshness.querySelector('[data-tone="destructive"]')).toHaveTextContent(/^stalled — last tick /);
    expect(freshness.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows the retry copy, never idle, when the status read fails', async () => {
    setup('unreachable');
    renderWithQuery(<FlywheelPage />);
    expect(await screen.findByText("Can't reach the server — retrying")).toBeInTheDocument();
    expect(screen.getByTestId('flywheel-run-chip')).toHaveTextContent('unreachable');
    expect(screen.queryByText(/No flywheel running/)).toBeNull();
  });

  it('policy switches POST /api/merge-train/config', async () => {
    const fetchMock = setup(flywheelStatus());
    renderWithQuery(<FlywheelPage />);
    const autoPickup = await screen.findByRole('switch', { name: 'Auto-pickup' });
    await waitFor(() => expect(autoPickup).toBeEnabled());
    fireEvent.click(autoPickup);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/merge-train/config', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ auto_pickup_backlog: true }),
    })));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Require UAT' })).toBeEnabled());
    fireEvent.click(screen.getByRole('switch', { name: 'Require UAT' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/merge-train/config', expect.objectContaining({
      body: JSON.stringify({ require_uat_before_merge: false }),
    })));
  });

  it('the merge train header switch shows the setting and writes merge_train_enabled (PAN-4753 WI-11)', async () => {
    const fetchMock = setup(flywheelStatus());
    renderWithQuery(<FlywheelPage />);
    const mergeTrain = await screen.findByRole('switch', { name: 'Merge train' });
    await waitFor(() => expect(mergeTrain).toBeEnabled());
    expect(mergeTrain).toHaveAttribute('aria-checked', 'true');
    expect(mergeTrain).toHaveAttribute('data-testid', 'flywheel-merge-train-switch');
    fireEvent.click(mergeTrain);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/merge-train/config', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ merge_train_enabled: false }),
    })));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Merge train' })).toHaveAttribute('aria-checked', 'false'));
  });

  it('the Merge train switch names the manual-merge exception (PAN-5965)', async () => {
    setup(flywheelStatus());
    renderWithQuery(<FlywheelPage />);
    const mergeTrain = await screen.findByRole('switch', { name: 'Merge train' });
    const title = mergeTrain.getAttribute('title') ?? '';
    expect(title).toContain('never merge on their own');
    expect(title).toContain('Single-repo GitLab projects');
    expect(title).toContain('projects spanning several repos that do not set auto_merge_polyrepo: true');
    expect(title.indexOf('Off: every ready PR merges on its own.')).toBeLessThan(title.indexOf('never merge on their own'));
    expect(title.indexOf('never merge on their own')).toBeLessThan(title.indexOf('Batch size and wait are in Settings.'));
  });

  it('the rail shows the all-projects merge train with its summary, not the old cards (PAN-4753 WI-11)', async () => {
    setup(flywheelStatus());
    renderWithQuery(<FlywheelPage />);
    const rail = await screen.findByRole('region', { name: 'Flywheel control rail' });
    expect(await screen.findByTestId('merge-train-component')).toHaveAttribute('data-placement', 'all-projects');
    await waitFor(() => expect(screen.getByTestId('flywheel-merge-train-summary')).toHaveTextContent('2 waiting · 0 batches ready to test'));
    expect(rail).not.toHaveTextContent('UAT batches');
    expect(screen.queryByRole('region', { name: 'Pending auto-merges' })).toBeNull();
  });

  it('the header counts every in-flight card, tick-named or not (PAN-4199 ac3, PAN-5283 D17)', async () => {
    const base = flywheelStatus();
    setup(flywheelStatus({
      inFlightSource: 'tick',
      inFlight: [
        { ...base.inFlight[0]!, issueId: 'PAN-1', inTick: true },
        { ...base.inFlight[0]!, issueId: 'PAN-2', inTick: true },
        { ...base.inFlight[0]!, issueId: 'PAN-3', inTick: false },
      ],
    }));
    renderWithQuery(<FlywheelPage />);
    expect(await screen.findByTestId('flywheel-inflight-count')).toHaveTextContent('3 in flight · 0 shipped today');
  });

  it('the header counts census rows the same way when no tick named them (PAN-4199 ac4, PAN-5283 D17)', async () => {
    const base = flywheelStatus();
    setup(flywheelStatus({
      inFlightSource: 'census',
      inFlight: ['PAN-1', 'PAN-2', 'PAN-3'].map((issueId) => ({ ...base.inFlight[0]!, issueId, inTick: false })),
    }));
    renderWithQuery(<FlywheelPage />);
    expect(await screen.findByTestId('flywheel-inflight-count')).toHaveTextContent('3 in flight · 0 shipped today');
  });

  it('the header counts the in-flight issues; their cards are in Work (PAN-8035)', async () => {
    const base = flywheelStatus();
    const merge = (sha: string, prNumber: number) => ({
      sha: sha.repeat(40), at: '2026-09-23T09:00:00.000Z', subject: `feat: x (#${prNumber})`, prNumber, prUrl: null, issueId: null, title: null, deployed: true,
    });
    setup(flywheelStatus({
      inFlight: ['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4', 'PAN-5', 'PAN-6', 'PAN-7'].map((issueId, i) => ({ ...base.inFlight[1]!, issueId, inTick: i < 5 })),
      shipped: { merges: [merge('a', 1), merge('b', 2)], events: [] },
    }));
    renderWithQuery(<FlywheelPage />);
    expect(await screen.findByTestId('flywheel-inflight-count')).toHaveTextContent('7 in flight · 2 shipped today');
    expect(screen.getByTestId('flywheel-board-count')).toHaveTextContent('7 in flight · 2 shipped today');
    expect(document.querySelectorAll('[data-testid^="flywheel-card-PAN-"], [data-testid^="flywheel-lane-"]')).toHaveLength(0);
  });

  it('shows how long the run has been up, and only while it runs (PAN-4199 ac2, ac3)', async () => {
    const now = Date.parse('2026-09-23T10:00:00.000Z');
    vi.setSystemTime(now);
    const base = flywheelStatus();
    setup(flywheelStatus({ conversation: { ...base.conversation!, createdAt: '2026-09-23T08:00:00.000Z' } }));
    const { unmount } = renderWithQuery(<FlywheelPage />);
    expect(await screen.findByTestId('flywheel-elapsed')).toHaveTextContent('running 2h 0m');
    unmount();

    setup(flywheelStatus({ run: 'paused' }));
    renderWithQuery(<FlywheelPage />);
    await screen.findByTestId('flywheel-run-chip');
    expect(screen.queryByTestId('flywheel-elapsed')).toBeNull();
    vi.useRealTimers();
  });

  it('a pending reveal selects the Status tab (PAN-4199 ac4)', async () => {
    setup(flywheelStatus());
    renderWithQuery(<FlywheelPage />);
    fireEvent.click(await screen.findByRole('tab', { name: 'state' }));
    expect(await screen.findByText('No flywheel state yet.')).toBeInTheDocument();

    requestRevealNeedsYou();
    await waitFor(() => expect(screen.getByRole('tab', { name: 'status' })).toHaveAttribute('aria-selected', 'true'));
    expect(screen.getByTestId('flywheel-status-pane')).toBeInTheDocument();
  });

  it('a reveal naming a row scrolls to and marks that needs-you card', async () => {
    const scrolled: Element[] = [];
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { scrolled.push(this); });
    const text = "install socat: run '! sudo apt-get install socat'";
    setup(flywheelStatus({
      lastTick: {
        tick: 4, pick: null, phase: 'park', inFlight: [], needsYou: `decide the scope; ${text}`, at: '2026-09-23T09:59:50.000Z',
        needsYouItems: [{ text: 'decide the scope' }, { text }],
      },
    }));
    renderWithQuery(<FlywheelPage />);
    await screen.findAllByTestId('flywheel-needs-you-item');

    requestRevealNeedsYou(needsYouItemKey(text));
    const card = screen.getAllByTestId('flywheel-needs-you-item')[1]!;
    await waitFor(() => expect(card).toHaveAttribute('data-revealed', 'true'));
    expect(scrolled).toContain(card);
    expect(screen.getAllByTestId('flywheel-needs-you-item')[0]).not.toHaveAttribute('data-revealed');
    scrollSpy.mockRestore();
  });

  it('a reveal without a needs-you card scrolls to the link to the steps in Work (PAN-8035)', async () => {
    const scrolled: Element[] = [];
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { scrolled.push(this); });
    setup(flywheelStatus());
    renderWithQuery(<FlywheelPage />);
    const link = await screen.findByTestId('flywheel-work-link');
    requestRevealNeedsYou();
    await waitFor(() => expect(scrolled).toContain(link));
    scrollSpy.mockRestore();
  });

  it('tabs switch between Status, State, Report, and Stats (PAN-4199 ac3)', async () => {
    setup(flywheelStatus());
    renderWithQuery(<FlywheelPage />);
    expect(await screen.findByTestId('flywheel-status-pane')).toBeInTheDocument();
    const tabs = screen.getAllByRole('tab').map((tab) => tab.textContent);
    expect(tabs).toEqual(['status', 'state', 'report', 'stats']);
    fireEvent.click(screen.getByRole('tab', { name: 'state' }));
    expect(await screen.findByText('No flywheel state yet.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'report' }));
    expect(await screen.findByText('No report yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'stats' }));
    expect(screen.getByRole('group', { name: 'Stats window' })).toBeInTheDocument();
    expect(screen.getByTestId('flywheel-conversation-pane')).toBeInTheDocument();
  });

  it('clicking NEEDS YOU reopens the pending question when one is open (PAN-4751 ac1)', async () => {
    const status = flywheelStatus({
      lastTick: {
        tick: 4, pick: null, phase: 'park', inFlight: [], needsYou: 'decide the scope', at: '2026-09-23T09:59:50.000Z',
        needsYouItems: [{ text: 'decide the scope', firstRaisedTick: 4, firstRaisedAt: '2026-09-23T09:59:50.000Z', firstRaisedMessageId: 'msg-9' }],
      },
    });
    setup(status, { pendingInput: [{ name: 'conv-flywheel', pendingAskUserQuestion: { toolUseId: 'tu-1', askedAt: '2026-09-23T09:59:00.000Z', questions: [] } }] });
    const { client } = renderWithQuery(<FlywheelPage />);
    const jump = (await screen.findAllByTestId('flywheel-needs-you-jump'))[0]!;
    await waitFor(() => expect(client.getQueryData(['conv-ask-user-question'])).toBeDefined());

    fireEvent.click(jump);
    expect(useAskUserQuestionUiStore.getState().reopenId).toBe('conv-flywheel');
    expect(useAskUserQuestionUiStore.getState().reopenNonce).toBe(1);
    expect(paneTarget()).toBe('');
  });

  it('a jump stays on the page, hands the first-raised message and its paragraph on, and the card says how it ended (PAN-7710)', async () => {
    const status = flywheelStatus({
      lastTick: {
        tick: 4, pick: null, phase: 'park', inFlight: [], needsYou: 'decide the scope', at: '2026-09-23T09:59:50.000Z', messageId: 'msg-9',
        needsYouItems: [{
          text: 'decide the scope', firstRaisedTick: 2, firstRaisedAt: '2026-09-23T09:40:00.000Z', firstRaisedMessageId: 'msg-2',
          context: '**Decide the scope** of PAN-1, please.',
        }],
      },
    });
    setup(status, { pendingInput: [] });
    window.history.replaceState(null, '', '/flywheel?subagent=abc');
    const { client } = renderWithQuery(<FlywheelPage />);
    const jump = (await screen.findAllByTestId('flywheel-needs-you-jump'))[0]!;
    await waitFor(() => expect(client.getQueryData(['conv-ask-user-question'])).toBeDefined());

    fireEvent.click(jump);
    expect(paneTarget()).toBe('msg-2#1');
    expect(window.location.pathname + window.location.search).toBe('/flywheel');
    expect(useAskUserQuestionUiStore.getState().reopenNonce).toBe(0);
    expect(screen.getByTestId('flywheel-needs-you-jump-status')).toHaveTextContent('Looking for the message…');
    act(() => reportNeedsYouMessageMissing('msg-2'));
    expect(screen.getByTestId('flywheel-needs-you-jump-status')).toHaveTextContent('This message could not be found in the conversation.');
    const older = consumeNeedsYouPassage('msg-2')!;
    expect(older.passage).toBe('**Decide the scope** of PAN-1, please.');

    fireEvent.click(jump);
    expect(paneTarget()).toBe('msg-2#2');
    fireEvent.click(screen.getByTestId('mock-target-handled'));
    expect(paneTarget()).toBe('');
    expect(screen.queryByTestId('flywheel-needs-you-jump-status')).toBeNull();
    // A late report of the first click says nothing about the second.
    act(() => older.onOutcome('missing'));
    expect(screen.queryByTestId('flywheel-needs-you-jump-status')).toBeNull();
    act(() => consumeNeedsYouPassage('msg-2')!.onOutcome('message-only'));
    expect(screen.getByTestId('flywheel-needs-you-jump-status')).toHaveTextContent('The message is open, but no paragraph in it matches this item.');
  });

  it('a needs-you row reopens the pending question instead of jumping to its first-raised message (PAN-5198)', async () => {
    const status = flywheelStatus({
      lastTick: {
        tick: 4, pick: null, phase: 'park', inFlight: [], needsYou: 'decide the scope', at: '2026-09-23T09:59:50.000Z', messageId: 'msg-9',
        needsYouItems: [{ text: 'decide the scope', firstRaisedTick: 2, firstRaisedAt: '2026-09-23T09:40:00.000Z', firstRaisedMessageId: 'msg-2' }],
      },
    });
    setup(status, { pendingInput: [{ name: 'conv-flywheel', pendingAskUserQuestion: { toolUseId: 'tu-1', askedAt: '2026-09-23T09:59:00.000Z', questions: [] } }] });
    const { client } = renderWithQuery(<FlywheelPage />);
    const jump = (await screen.findAllByTestId('flywheel-needs-you-jump'))[0]!;
    await waitFor(() => expect(client.getQueryData(['conv-ask-user-question'])).toBeDefined());

    fireEvent.click(jump);
    expect(useAskUserQuestionUiStore.getState().reopenNonce).toBe(1);
    expect(paneTarget()).toBe('');
    expect(consumeNeedsYouPassage('msg-2')).toBeNull();
  });

  it("a drag starts from the rail's rendered width and leaves the conversation 420 px", async () => {
    window.localStorage.setItem(FLYWHEEL_SPLIT_STORAGE_KEY, '560');
    setup(flywheelStatus({ run: 'idle', conversation: null, lastTick: null, freshness: null }));
    renderWithQuery(<FlywheelPage />);
    await screen.findByTestId('flywheel-run-chip');

    const page = screen.getByLabelText('Flywheel page');
    const rail = screen.getByLabelText('Flywheel control rail');
    page.getBoundingClientRect = () => ({ width: 900 }) as DOMRect;
    rail.getBoundingClientRect = () => ({ width: 474 }) as DOMRect;

    const separator = screen.getByRole('separator', { name: 'Resize flywheel panes' });
    fireEvent.pointerDown(separator, { clientX: 474 });
    fireEvent.pointerMove(document, { clientX: 454 });
    expect(window.localStorage.getItem(FLYWHEEL_SPLIT_STORAGE_KEY)).toBe('454');
    fireEvent.pointerMove(document, { clientX: 900 });
    expect(window.localStorage.getItem(FLYWHEEL_SPLIT_STORAGE_KEY)).toBe('474');
    window.localStorage.removeItem(FLYWHEEL_SPLIT_STORAGE_KEY);
  });

  it('the arrow keys on the handle save a step, and End leaves the conversation 420 px (PAN-8431)', async () => {
    window.localStorage.setItem(FLYWHEEL_SPLIT_STORAGE_KEY, '560');
    setup(flywheelStatus({ run: 'idle', conversation: null, lastTick: null, freshness: null }));
    renderWithQuery(<FlywheelPage />);
    await screen.findByTestId('flywheel-run-chip');
    screen.getByLabelText('Flywheel page').getBoundingClientRect = () => ({ width: 900 }) as DOMRect;
    screen.getByLabelText('Flywheel control rail').getBoundingClientRect = () => ({ width: 440 }) as DOMRect;

    const separator = screen.getByRole('separator', { name: 'Resize flywheel panes' });
    expect(separator.tabIndex).toBe(0);
    fireEvent.keyDown(separator, { key: 'ArrowRight' });
    expect(window.localStorage.getItem(FLYWHEEL_SPLIT_STORAGE_KEY)).toBe('456');
    fireEvent.keyDown(separator, { key: 'End' });
    expect(window.localStorage.getItem(FLYWHEEL_SPLIT_STORAGE_KEY)).toBe('474');
    window.localStorage.removeItem(FLYWHEEL_SPLIT_STORAGE_KEY);
  });

  // PAN-7626: the page's own statement and the app banner read one store value.
  const pausedQuota = () => {
    // From the real clock: the page hides a pause whose end has passed.
    const until = new Date(Date.now() + 10 * 60_000);
    const quota = {
      generatedAt: new Date().toISOString(),
      login: 'octo-login',
      callers: [],
      samples: [],
      pauses: [{
        pool: 'user' as const, bucket: 'rest' as const, family: 'actions' as const, kind: 'secondary' as const, caller: 'agent' as const,
        since: new Date().toISOString(), until: until.toISOString(),
      }],
      ownUsageLow: false,
      unattributed: 0,
      refusals: { primary: 0, secondary: 1 },
    };
    const clock = `${String(until.getHours()).padStart(2, '0')}:${String(until.getMinutes()).padStart(2, '0')}`;
    return { quota, clock };
  };

  it('says when GitHub asked for a pause, beside the banner, and drops it when the pause goes (PAN-7626)', async () => {
    setup(flywheelStatus());
    const { quota, clock } = pausedQuota();
    // A second pause that ends sooner: both must still name the later end.
    const sooner = { ...quota.pauses[0]!, family: 'search' as const, until: new Date(Date.now() + 2 * 60_000).toISOString() };
    useDashboardStore.setState({ githubQuota: { ...quota, pauses: [sooner, ...quota.pauses] } });
    renderWithQuery(<><GitHubRateLimitBanner /><FlywheelPage /></>);
    await screen.findByTestId('flywheel-run-chip');

    expect(screen.getAllByText(/GitHub secondary rate limit for octo-login on actions calls/)).toHaveLength(1);
    expect(screen.getByTestId('github-rate-limit-banner')).toHaveTextContent(`paused until ${clock}`);
    expect(screen.getAllByText(`GitHub asked for a pause on actions calls, which ends at ${clock}`)).toHaveLength(1);

    act(() => {
      useDashboardStore.getState().applyEvent({
        type: 'github_quota.changed', sequence: 1_000_000, timestamp: new Date().toISOString(), payload: { ...quota, pauses: [] },
      });
    });
    expect(screen.queryByTestId('github-rate-limit-banner')).toBeNull();
    expect(screen.queryByTestId('flywheel-github-pause')).toBeNull();
  });

  it('states the pause on every tab and when the status read fails (PAN-7626)', async () => {
    setup('unreachable');
    const { quota, clock } = pausedQuota();
    useDashboardStore.setState({ githubQuota: quota });
    renderWithQuery(<FlywheelPage />);
    expect(await screen.findByText("Can't reach the server — retrying")).toBeInTheDocument();
    const statement = `GitHub asked for a pause on actions calls, which ends at ${clock}`;
    expect(screen.getByTestId('flywheel-github-pause')).toHaveTextContent(statement);

    for (const name of ['state', 'report', 'stats']) {
      fireEvent.click(screen.getByRole('tab', { name }));
      expect(screen.getByRole('tabpanel', { name: `Flywheel ${name}` })).toBeInTheDocument();
      expect(screen.getByTestId('flywheel-github-pause')).toHaveTextContent(statement);
    }
  });
});
