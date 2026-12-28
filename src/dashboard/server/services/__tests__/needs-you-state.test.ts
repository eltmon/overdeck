/** PAN-7177: one check for all tabs, and an event whenever any of the nine feeds changes. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type IssueStateGaps, issueStateGaps, noteCheckedProjects, resetIssueStatesKnownForTests } from '../issue-states-known.js';
import { createNeedsYouState, NEEDS_YOU_FEEDS, type NeedsYouFeedName } from '../needs-you-state.js';
import { CHECK_INTERVAL_MS, EMIT_DELAY_MS, READ_WAIT_MS, SOURCE_LIMIT_MS, WAKE_DELAY_MS } from '../watched-reads.js';

function setup() {
  const answers = Object.fromEntries(NEEDS_YOU_FEEDS.map((name) => [name, { rows: [] as unknown[] }])) as Record<NeedsYouFeedName, unknown>;
  const reads = Object.fromEntries(NEEDS_YOU_FEEDS.map((name) => [name, vi.fn(() => answers[name])])) as Record<NeedsYouFeedName, ReturnType<typeof vi.fn>>;
  const emit = vi.fn();
  return { answers, reads, emit, state: createNeedsYouState(reads, emit) };
}

/** A state whose first answers are read and announced, with one page watching. */
async function watched() {
  const made = setup();
  const release = made.state.retain();
  await made.state.read();
  await vi.advanceTimersByTimeAsync(EMIT_DELAY_MS);
  made.emit.mockClear();
  return { ...made, release };
}

const nextCheck = () => vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS + EMIT_DELAY_MS);

describe('needs-you state (PAN-7177)', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it.each(NEEDS_YOU_FEEDS)('sends one event when %s changes, and the read it names holds the change', async (name) => {
    const { answers, reads, emit, state } = await watched();
    await nextCheck();
    expect(emit).not.toHaveBeenCalled();

    answers[name] = { rows: ['new'] };
    await nextCheck();
    expect(emit).toHaveBeenCalledTimes(1);

    const revision = emit.mock.calls[0]![0] as number;
    const readsBefore = reads[name].mock.calls.length;
    const tabs = await Promise.all([state.read(revision), state.read(revision)]);
    expect(tabs.map((tab) => tab.feeds[name])).toEqual([{ rows: ['new'] }, { rows: ['new'] }]);
    expect(reads[name].mock.calls.length).toBe(readsBefore);
  });

  it('names the projects without issue states, and sends an event when that changes (PAN-7255)', async () => {
    const [a, b] = [{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }];
    let gaps: IssueStateGaps = { waiting: [a, b], failed: [], old: [], unreadable: [] };
    const { reads } = setup();
    const emit = vi.fn();
    const state = createNeedsYouState(reads, emit, () => gaps);
    state.retain();
    expect((await state.read()).issueStateGaps).toEqual({ waiting: [a, b], failed: [], old: [], unreadable: [] });
    await nextCheck();
    emit.mockClear();
    await nextCheck();
    expect(emit).not.toHaveBeenCalled();

    gaps = { waiting: [], failed: [b], old: [], unreadable: [] };
    await nextCheck();
    expect(emit).toHaveBeenCalledTimes(1);
    expect((await state.read(emit.mock.calls[0]![0] as number)).issueStateGaps).toEqual({ waiting: [], failed: [b], old: [], unreadable: [] });
    emit.mockClear();

    gaps = { waiting: [], failed: [], old: [], unreadable: [] };
    await nextCheck();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(await state.read(emit.mock.calls[0]![0] as number)).not.toHaveProperty('issueStateGaps');
  });

  it('sends an event when a project becomes old, and none while it only gets older (PAN-7680)', async () => {
    const emit = vi.fn();
    const state = createNeedsYouState(setup().reads, emit, () => issueStateGaps([{ key: 'a', config: { name: 'A' } }]));
    state.retain();
    await state.read();
    await nextCheck();
    emit.mockClear();
    noteCheckedProjects({ old: ['a'], unreadable: [] });
    await nextCheck();
    expect(emit).toHaveBeenCalledTimes(1);
    expect((await state.read(emit.mock.calls[0]![0] as number)).issueStateGaps).toMatchObject({ old: [{ key: 'a', name: 'A' }], unreadable: [] });
    // Each minute the look names it again.
    noteCheckedProjects({ old: ['a'], unreadable: [] });
    await nextCheck();
    expect(emit).toHaveBeenCalledTimes(1);
    resetIssueStatesKnownForTests();
  });

  it('sends an event when a question is answered elsewhere, too', async () => {
    const { answers, emit } = await watched();
    answers.pendingInput = [{ name: 'conv-a' }];
    await nextCheck();
    answers.pendingInput = [];
    await nextCheck();
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it('does not take moving free memory for a change, but takes its band', async () => {
    const { answers, emit } = await watched();
    answers.backendRestart = { run: null, pressure: { band: 'ok', availableBytes: 1 } };
    await nextCheck();
    emit.mockClear();
    answers.backendRestart = { run: null, pressure: { band: 'ok', availableBytes: 2 } };
    await nextCheck();
    expect(emit).not.toHaveBeenCalled();
    answers.backendRestart = { run: null, pressure: { band: 'hard', availableBytes: 2 } };
    await nextCheck();
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('checks once for all pages, and stops when the last one leaves', async () => {
    const { reads, state, release } = await watched();
    const second = state.retain();
    reads.fleet.mockClear();
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(reads.fleet).toHaveBeenCalledTimes(1);
    release();
    release();
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(reads.fleet).toHaveBeenCalledTimes(2);
    second();
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 3);
    expect(reads.fleet).toHaveBeenCalledTimes(2);
  });

  it('checks the conversations soon after a hook, and not at all without a page', async () => {
    const { answers, emit, state, release } = await watched();
    answers.pendingInput = [{ name: 'conv-a' }];
    state.wake();
    await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS + EMIT_DELAY_MS);
    expect(emit).toHaveBeenCalledTimes(1);

    release();
    answers.pendingInput = [];
    state.wake();
    await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS + EMIT_DELAY_MS);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('checks every feed that was named in one wake, and only those', async () => {
    const { answers, reads, emit, state } = await watched();
    for (const read of Object.values(reads)) read.mockClear();
    answers.agentRequests = { requests: ['secret'] };
    state.wake('agentRequests');
    state.wake('fleet');
    await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS + EMIT_DELAY_MS);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(NEEDS_YOU_FEEDS.filter((name) => reads[name].mock.calls.length > 0)).toEqual(['agentRequests', 'fleet']);
  });

  it('gives a read without a revision an answer that is not older than the read', async () => {
    const { state, reads } = setup();
    let finish: (data: unknown) => void = () => {};
    reads.pendingInput.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const early = state.read();
    const late = state.read();
    reads.pendingInput.mockImplementation(() => ['after']);
    finish(['before']);
    expect((await late).feeds.pendingInput).toEqual(['after']);
    await early;
    expect(reads.pendingInput).toHaveBeenCalledTimes(2);
  });

  it('names a feed that fails instead of its old answer, announces it, and takes it back', async () => {
    const { answers, reads, emit, state } = await watched();
    reads.budgetHolds.mockImplementation(() => { throw new Error('busy'); });
    answers.fleet = { machines: ['desk'] };
    await nextCheck();
    expect(emit).toHaveBeenCalledTimes(1);
    const failing = await state.read();
    expect(failing.feeds).not.toHaveProperty('budgetHolds');
    expect(failing.unanswered).toEqual(['budgetHolds']);
    expect(failing.feeds.fleet).toEqual({ machines: ['desk'] });
    await nextCheck();
    expect(emit).toHaveBeenCalledTimes(1);

    reads.budgetHolds.mockImplementation(() => ({ rows: [] }));
    await nextCheck();
    expect(emit).toHaveBeenCalledTimes(2);
    expect((await state.read()).unanswered).toEqual([]);
  });

  it('never waits long for a feed that hangs, never holds up the others, and reads it again later', async () => {
    const { answers, reads, emit, state } = await watched();
    reads.fleet.mockImplementation(() => new Promise(() => {}));
    await nextCheck();
    answers.agentRequests = { requests: ['secret'] };
    await nextCheck();
    expect(emit).toHaveBeenCalledTimes(1);

    const answer = state.read();
    await vi.advanceTimersByTimeAsync(READ_WAIT_MS);
    expect((await answer).feeds.fleet).toEqual({ rows: [] });

    reads.fleet.mockImplementation(() => ({ machines: ['desk'] }));
    await vi.advanceTimersByTimeAsync(SOURCE_LIMIT_MS + CHECK_INTERVAL_MS);
    expect((await state.read()).feeds.fleet).toEqual({ machines: ['desk'] });
  });

  it('never repeats a revision after a restart, and reads anew for one from before it', async () => {
    const before = await watched();
    before.answers.fleet = { machines: ['desk'] };
    await nextCheck();
    const old = before.emit.mock.calls.at(-1)![0] as number;

    const after = await watched();
    expect((await after.state.read()).revision).toBeGreaterThan(old);
    after.answers.fleet = { machines: ['laptop'] };
    expect((await after.state.read(old)).feeds.fleet).toEqual({ machines: ['laptop'] });
  });

  it('leaves out a feed that has never answered', async () => {
    const { state, reads } = setup();
    reads.usageLimitHold.mockImplementation(() => { throw new Error('not ready'); });
    const { feeds, unanswered } = await state.read();
    expect(unanswered).toEqual(['usageLimitHold']);
    expect(feeds).not.toHaveProperty('usageLimitHold');
    expect(Object.keys(feeds)).toHaveLength(NEEDS_YOU_FEEDS.length - 1);
  });
});
