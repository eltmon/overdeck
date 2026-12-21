/**
 * PAN-6956: the startable-item watch. Fake timers drive the clock: each
 * `patrol()` is one deacon-lite tick, and `vi.advanceTimersByTime` moves the
 * host clock between ticks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn() }));
vi.mock('../../../../src/lib/agents/delivery.js', () => ({ deliverAgentMessage: vi.fn() }));

import {
  __resetStartableWatchStateForTests,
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
  tell: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
  patrol: () => Promise<string[]>;
}

function harness(initial: Partial<StartableStatusRead> = {}): Harness {
  const h: Harness = {
    status: { run: 'running', lastTickAt: new Date(START).toISOString(), startable: ['PAN-6395'], onBoard: new Set(), ...initial },
    handoffs: new Set(),
    tell: vi.fn(async () => {}),
    log: vi.fn(),
    patrol: async () => [],
  };
  const deps: Partial<StartableWatchDeps> = {
    readStatus: async () => h.status,
    hasActiveHandoff: async (issueId) => h.handoffs.has(issueId),
    tellFlywheel: h.tell,
    log: h.log,
    now: () => Date.now(),
  };
  h.patrol = () => watchStartableOrderItems(deps);
  return h;
}

/** A newer tick marker, as the loop writes one at the end of a tick. */
function tick(h: Harness): void {
  h.status = { ...h.status, lastTickAt: new Date(Date.now()).toISOString() };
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

    // The loop ticks again and still does not start it: the second miss.
    tick(h);
    vi.advanceTimersByTime(1 * MIN);
    await h.patrol();
    expect(h.tell).toHaveBeenCalledTimes(1);
    expect(needsYouRows(h)).toHaveLength(1);
    expect(needsYouRows(h)[0]![2]).toEqual({ id: 'flywheel-startable:PAN-6395', audience: 'feed', needsYou: true });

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
    await h.patrol();
    expect(needsYouRows(h)).toHaveLength(1);

    h.status = { ...h.status, onBoard: new Set(['PAN-6395']) };
    await h.patrol();
    const last = h.log.mock.calls.at(-1)!;
    expect(last[2]).toEqual({ id: 'flywheel-startable:PAN-6395', audience: 'diagnostic' });

    // Back in the list (the workspace went away): a fresh 30 minutes before any message.
    h.status = { ...h.status, onBoard: new Set() };
    await h.patrol();
    vi.advanceTimersByTime(10 * MIN);
    await h.patrol();
    expect(h.tell).toHaveBeenCalledTimes(1);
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
