/**
 * PAN-5048: buildNeedsYou() keeps the last successful conversation list while
 * the shared read fails. A failed read is no evidence that any question was
 * answered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getConversationsPendingInputFeed: vi.fn() }));

vi.mock('../../../../lib/overdeck/conversation-reads.js', () => ({
  getConversationsPendingInputFeed: mocks.getConversationsPendingInputFeed,
}));
vi.mock('../../routes/conversations.js', () => ({ conversationReadDependencies: {} }));
vi.mock('../agent-snapshots-access.js', () => ({ readAgentSnapshots: vi.fn(async () => []) }));

const feed = await import('../needs-you-feed.js');

// buildNeedsYou's default `now` is bound to Date.now at module load, before
// vi.useFakeTimers() runs, so it never tracks the faked clock; pass a
// controllable clock instead so advancing past the 5 s build cache is deterministic.
let clock = 0;
function deps() {
  return { ...feed.defaultNeedsYouDeps, now: () => clock };
}

describe('Needs-You keeps its last conversation list on a failed read (PAN-5048)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.getConversationsPendingInputFeed.mockReset();
    feed._resetNeedsYouForTests();
    clock = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the last conversations when a later read fails', async () => {
    mocks.getConversationsPendingInputFeed.mockResolvedValueOnce({ body: [{ name: 'conv-a' }] });
    const first = await feed.buildNeedsYou(deps());
    expect(first.conversations).toEqual([{ name: 'conv-a' }]);

    clock += 5_000;
    vi.advanceTimersByTime(5_000);
    mocks.getConversationsPendingInputFeed.mockResolvedValueOnce({
      body: { error: 'Conversation liveness is unknown', code: 'liveness-unknown' },
      status: 503,
    });
    const second = await feed.buildNeedsYou(deps());

    expect(second.conversations).toEqual([{ name: 'conv-a' }]);
    expect(second.hash).toBe(first.hash);
  });

  it('returns [] when no read has succeeded yet', async () => {
    mocks.getConversationsPendingInputFeed.mockResolvedValueOnce({ body: { error: 'x' }, status: 500 });
    const built = await feed.buildNeedsYou(deps());
    expect(built.conversations).toEqual([]);
  });

  it('replaces the list with a later empty success', async () => {
    mocks.getConversationsPendingInputFeed.mockResolvedValueOnce({ body: [{ name: 'conv-a' }] });
    await feed.buildNeedsYou(deps());

    clock += 5_000;
    vi.advanceTimersByTime(5_000);
    mocks.getConversationsPendingInputFeed.mockResolvedValueOnce({ body: [] });
    const built = await feed.buildNeedsYou(deps());

    expect(built.conversations).toEqual([]);
  });
});
