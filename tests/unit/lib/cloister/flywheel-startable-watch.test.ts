/**
 * PAN-6956: the startable-item watch. Fake timers drive the clock: each
 * `patrol()` is one deacon-lite tick, and `vi.advanceTimersByTime` moves the
 * host clock between ticks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn() }));
vi.mock('../../../../src/lib/agents/delivery.js', () => ({ deliverAgentMessage: vi.fn() }));

import type { FlywheelDerivedStatus } from '@overdeck/contracts';

import {
  __resetStartableWatchStateForTests,
  parseOpenStartableRows,
  parseStartableStatus,
  STARTABLE_GRACE_MS,
  watchStartableOrderItems,
  type StartableStatusRead,
  type StartableWatchDeps,
} from '../../../../src/lib/cloister/flywheel-startable-watch.js';

const MIN = 60_000;
const START = Date.parse('2026-12-21T09:00:00Z');

interface Harness {
  status: StartableStatusRead;
  handoffs: Set<string>;
  agents: Set<string>;
  pullRequests: Set<string>;
  openRows: string[] | null;
  tell: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
  patrol: () => Promise<string[]>;
}

function harness(initial: Partial<StartableStatusRead> = {}): Harness {
  const h: Harness = {
    status: { run: 'running', lastTick: { tick: 40, at: new Date(START).toISOString() }, startable: ['PAN-6395'], onBoard: new Set(), ...initial },
    handoffs: new Set(),
    agents: new Set(),
    pullRequests: new Set(),
    openRows: [],
    tell: vi.fn(async () => {}),
    log: vi.fn(),
    patrol: async () => [],
  };
  const deps: Partial<StartableWatchDeps> = {
    readStatus: async () => h.status,
    hasActiveHandoff: async (issueId) => h.handoffs.has(issueId),
    hasLiveAgent: async (issueId) => h.agents.has(issueId),
    hasOpenPullRequest: async (issueId) => h.pullRequests.has(issueId),
    readOpenRows: async () => h.openRows,
    tellFlywheel: h.tell,
    log: h.log,
    now: () => Date.now(),
  };
  h.patrol = () => watchStartableOrderItems(deps);
  return h;
}

/** The next tick marker, as the loop writes one at the end of a tick. */
function tick(h: Harness): void {
  h.status = { ...h.status, lastTick: { tick: (h.status.lastTick?.tick ?? 0) + 1, at: new Date(Date.now()).toISOString() } };
}

const needsYouRows = (h: Harness) => h.log.mock.calls.filter(([, , row]) => (row as { needsYou?: boolean }).needsYou === true);

describe('watchStartableOrderItems (PAN-6956)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    __resetStartableWatchStateForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('tells the Flywheel once about an item startable for 31 minutes with no launch, then raises a needs-you row on the next missed tick', async () => {
    const h = harness();
    await h.patrol();
    vi.advanceTimersByTime(30 * MIN);
    await h.patrol();
    expect(h.tell).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1 * MIN);
    const actions = await h.patrol();
    expect(h.tell).toHaveBeenCalledTimes(1);
    expect(h.tell.mock.calls[0]![0]).toContain('PAN-6395');
    expect(h.tell.mock.calls[0]![0]).toContain('31 min');
    expect(actions).toEqual([expect.stringContaining('told the Flywheel to start PAN-6395')]);

    // Later patrols with no new tick send nothing more and raise nothing.
    vi.advanceTimersByTime(5 * MIN);
    await h.patrol();
    expect(h.tell).toHaveBeenCalledTimes(1);
    expect(needsYouRows(h)).toHaveLength(0);

    // The tick that was already running when the message landed does not count.
    tick(h);
    vi.advanceTimersByTime(1 * MIN);
    await h.patrol();
    expect(needsYouRows(h)).toHaveLength(0);

    // A tick that started after the message still does not start it: the second miss.
    tick(h);
    vi.advanceTimersByTime(1 * MIN);
    await h.patrol();
    expect(h.tell).toHaveBeenCalledTimes(1);
    expect(needsYouRows(h)).toHaveLength(1);
    expect(needsYouRows(h)[0]![2]).toEqual({ id: 'flywheel-startable:PAN-6395', audience: 'feed', needsYou: true, issueId: 'PAN-6395' });

    // One row per item: more ticks do not repeat it.
    tick(h);
    vi.advanceTimersByTime(1 * MIN);
    await h.patrol();
    expect(needsYouRows(h)).toHaveLength(1);
  });

  it('names every overdue item in one message', async () => {
    const h = harness({ startable: ['PAN-6395', 'PAN-6397'] });
    await h.patrol();
    vi.advanceTimersByTime(STARTABLE_GRACE_MS + MIN);
    await h.patrol();
    expect(h.tell).toHaveBeenCalledTimes(1);
    expect(h.tell.mock.calls[0]![0]).toContain('PAN-6395, PAN-6397');
  });

  it('never counts an item with a workspace, a tick entry or an active handoff', async () => {
    const h = harness({ startable: ['PAN-1', 'PAN-2', 'PAN-3'], onBoard: new Set(['PAN-1']) });
    h.handoffs.add('PAN-2');
    await h.patrol();
    vi.advanceTimersByTime(STARTABLE_GRACE_MS + MIN);
    await h.patrol();
    expect(h.tell).toHaveBeenCalledTimes(1);
    expect(h.tell.mock.calls[0]![0]).toContain('PAN-3');
    expect(h.tell.mock.calls[0]![0]).not.toContain('PAN-1');
    expect(h.tell.mock.calls[0]![0]).not.toContain('PAN-2');
  });

  it('restarts the clock when the item starts, and replaces an open needs-you row', async () => {
    const h = harness();
    await h.patrol();
    vi.advanceTimersByTime(STARTABLE_GRACE_MS + MIN);
    await h.patrol();
    tick(h);
    tick(h);
    await h.patrol();
    expect(needsYouRows(h)).toHaveLength(1);

    h.status = { ...h.status, onBoard: new Set(['PAN-6395']) };
    await h.patrol();
    const last = h.log.mock.calls.at(-1)!;
    expect(last[2]).toEqual({ id: 'flywheel-startable:PAN-6395', audience: 'diagnostic', issueId: 'PAN-6395' });

    // Back in the list (the workspace went away): a fresh 30 minutes before any message.
    h.status = { ...h.status, onBoard: new Set() };
    await h.patrol();
    vi.advanceTimersByTime(10 * MIN);
    await h.patrol();
    expect(h.tell).toHaveBeenCalledTimes(1);
  });

  it('replaces an open needs-you row when the item leaves the list because it was parked (PAN-7962)', async () => {
    const h = harness();
    await h.patrol();
    vi.advanceTimersByTime(STARTABLE_GRACE_MS + MIN);
    await h.patrol();
    tick(h);
    tick(h);
    await h.patrol();
    expect(needsYouRows(h)).toHaveLength(1);

    h.status = { ...h.status, startable: [] };
    await h.patrol();
    expect(h.log.mock.calls.at(-1)![2]).toEqual({ id: 'flywheel-startable:PAN-6395', audience: 'diagnostic', issueId: 'PAN-6395' });
  });

  it('does nothing while the loop is not running, and forgets what it tracked', async () => {
    const h = harness();
    await h.patrol();
    vi.advanceTimersByTime(20 * MIN);
    h.status = { ...h.status, run: 'paused' };
    await h.patrol();
    vi.advanceTimersByTime(20 * MIN);
    h.status = { ...h.status, run: 'running' };
    await h.patrol();
    expect(h.tell).not.toHaveBeenCalled();
  });

  it('keeps quiet when the status has no startable list', async () => {
    const h = harness({ startable: null });
    await h.patrol();
    vi.advanceTimersByTime(STARTABLE_GRACE_MS + MIN);
    expect(await h.patrol()).toEqual([]);
    expect(h.tell).not.toHaveBeenCalled();
  });

  it('reports a failed delivery and does not retry it every patrol', async () => {
    const h = harness();
    h.tell.mockRejectedValue(new Error('pane gone'));
    await h.patrol();
    vi.advanceTimersByTime(STARTABLE_GRACE_MS + MIN);
    expect(await h.patrol()).toEqual([expect.stringContaining('could not tell the Flywheel about PAN-6395 — pane gone')]);
    vi.advanceTimersByTime(MIN);
    await h.patrol();
    expect(h.tell).toHaveBeenCalledTimes(1);
  });
});

describe('a row that outlived the deacon that raised it (PAN-7274)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    __resetStartableWatchStateForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const cleared = (h: Harness) => h.log.mock.calls.filter(([, , row]) => (row as { audience?: string }).audience === 'diagnostic').map(([, , row]) => row);
  const bothForms = [
    { id: 'flywheel-startable:PAN-7134', audience: 'diagnostic', issueId: 'PAN-7134' },
    { id: 'flywheel-startable:PAN-7134', audience: 'diagnostic' },
  ];

  it('PAN-7134: is cleared when the issue started, in the form of either build', async () => {
    const h = harness({ startable: [], onBoard: new Set(['PAN-7134']) });
    h.openRows = ['PAN-7134'];
    await h.patrol();
    expect(cleared(h)).toEqual(bothForms);
    await h.patrol();
    expect(cleared(h)).toHaveLength(2);
  });

  it.each([
    ['a live agent', (h: Harness) => h.agents.add('PAN-7134')],
    ['an open pull request', (h: Harness) => h.pullRequests.add('PAN-7134')],
    ['an active handoff', (h: Harness) => h.handoffs.add('PAN-7134')],
  ])('goes away with %s, also while the order-book list is unknown', async (_name, start) => {
    for (const startable of [['PAN-7134'], null]) {
      __resetStartableWatchStateForTests();
      const h = harness({ startable });
      h.openRows = ['PAN-7134'];
      await h.patrol();
      expect(cleared(h)).toEqual([]);
      start(h);
      await h.patrol();
      expect(cleared(h)).toEqual(bothForms);
    }
  });

  it('stays while the item still waits, and is not raised a second time', async () => {
    const h = harness({ startable: ['PAN-7134'] });
    h.openRows = ['PAN-7134'];
    await h.patrol();
    vi.advanceTimersByTime(STARTABLE_GRACE_MS + MIN);
    tick(h);
    tick(h);
    await h.patrol();
    expect(h.log).not.toHaveBeenCalled();
  });

  it('is looked for again when the dashboard does not answer the first time', async () => {
    const h = harness({ startable: [] });
    h.openRows = null;
    await h.patrol();
    expect(h.log).not.toHaveBeenCalled();
    h.openRows = ['PAN-7134'];
    await h.patrol();
    expect(cleared(h)).toEqual(bothForms);
  });

  it('is read from the feed as an issue row or, from an older build, as an entry', () => {
    expect(parseOpenStartableRows({ rows: [
      { kind: 'issue', key: 'issue:PAN-1', alertId: 'flywheel-startable:PAN-1' },
      { kind: 'entry', key: 'entry:flywheel-startable:PAN-2' },
      { kind: 'issue', key: 'issue:PAN-3' },
      { kind: 'entry', key: 'entry:disk-alert:/' },
    ] })).toEqual(['PAN-1', 'PAN-2']);
    expect(parseOpenStartableRows({ error: 'nope' })).toBeNull();
    expect(parseOpenStartableRows(null)).toBeNull();
  });
});

describe('parseStartableStatus (PAN-6956)', () => {
  it('reads the run, the newest tick, the startable list and the board ids from a status body', () => {
    const body: Pick<FlywheelDerivedStatus, 'run' | 'lastTick' | 'orderBook' | 'inFlight'> = {
      run: 'running',
      lastTick: { tick: 7, pick: null, phase: 'watch', inFlight: [], needsYou: null, at: '2026-12-21T09:00:00.000Z' },
      orderBook: { id: 'dec', name: 'December', status: 'active', landed: 152, total: 165, startable: ['pan-6395', 'PAN-6397'] },
      inFlight: [{ issueId: 'pan-6944' } as FlywheelDerivedStatus['inFlight'][number]],
    };
    const parsed = parseStartableStatus(body);
    expect(parsed).toEqual({
      run: 'running',
      lastTick: { tick: 7, at: '2026-12-21T09:00:00.000Z' },
      startable: ['PAN-6395', 'PAN-6397'],
      onBoard: new Set(['PAN-6944']),
    });
  });

  it('reads a book with no startable list as unknown, and refuses a body that is not a status', () => {
    const parsed = parseStartableStatus({ run: 'running', lastTick: null, orderBook: { id: 'dec', name: 'D', status: 'active', landed: 0, total: 1 }, inFlight: [] });
    expect(parsed?.startable).toBeNull();
    expect(parsed?.lastTick).toBeNull();
    expect(parseStartableStatus({ error: 'nope' })).toBeNull();
    expect(parseStartableStatus(null)).toBeNull();
  });
});
