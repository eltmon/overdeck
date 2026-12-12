/**
 * PAN-6440: buildNeedsYou() and the push service share one pending-input conversation read.
 * A pending read is shared whatever its age, a settled success is reused for 5 s, and a failed
 * read (status set) is never reused.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getConversationsPendingInputFeed: vi.fn() }));

vi.mock('../../../../lib/overdeck/conversation-reads.js', () => ({
  getConversationsPendingInputFeed: mocks.getConversationsPendingInputFeed,
}));
vi.mock('../../routes/conversations.js', () => ({ conversationReadDependencies: {} }));
vi.mock('../agent-snapshots-access.js', () => ({ readAgentSnapshots: vi.fn(async () => []) }));

const feed = await import('../needs-you-feed.js');

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('shared Needs-You conversation read (PAN-6440)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.getConversationsPendingInputFeed.mockReset();
    feed._resetNeedsYouForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('serves buildNeedsYou() and a direct read within 5 s from one read', async () => {
    mocks.getConversationsPendingInputFeed.mockResolvedValue({ body: [] });
    await feed.buildNeedsYou();
    await feed.readConversationsPendingInputShared();
    expect(mocks.getConversationsPendingInputFeed).toHaveBeenCalledTimes(1);
  });

  it('returns a failed read as is and reads again on the next call', async () => {
    const failed = { body: { error: 'x' }, status: 500 };
    mocks.getConversationsPendingInputFeed.mockResolvedValue(failed);
    expect(await feed.readConversationsPendingInputShared()).toEqual(failed);
    await feed.readConversationsPendingInputShared();
    expect(mocks.getConversationsPendingInputFeed).toHaveBeenCalledTimes(2);
  });

  it('reads again after invalidation and after 5 s', async () => {
    mocks.getConversationsPendingInputFeed.mockResolvedValue({ body: [] });
    await feed.readConversationsPendingInputShared();
    feed.invalidateConversationsPendingInputShared();
    await feed.readConversationsPendingInputShared();
    expect(mocks.getConversationsPendingInputFeed).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5_000);
    await feed.readConversationsPendingInputShared();
    expect(mocks.getConversationsPendingInputFeed).toHaveBeenCalledTimes(3);
  });

  it('shares a read that is still pending after 5 s', async () => {
    const slow = deferred<{ body: unknown[] }>();
    mocks.getConversationsPendingInputFeed.mockReturnValue(slow.promise);
    const first = feed.readConversationsPendingInputShared();
    await vi.waitFor(() => expect(mocks.getConversationsPendingInputFeed).toHaveBeenCalledTimes(1));
    vi.advanceTimersByTime(6_000);
    const second = feed.readConversationsPendingInputShared();
    expect(mocks.getConversationsPendingInputFeed).toHaveBeenCalledTimes(1);
    slow.resolve({ body: [] });
    expect(await second).toEqual(await first);
  });

  it('lists the conversations of a successful read, which carries no status', async () => {
    const row = { name: 'my-conv', pendingAskUserQuestion: { toolUseId: 't1' } };
    mocks.getConversationsPendingInputFeed.mockResolvedValue({ body: [row] });
    const built = await feed.buildNeedsYou();
    expect(built.conversations).toEqual([row]);
    expect(built.hash).not.toBe(feed.needsYouHash({ conversations: [], agents: [] }));
  });

  it('lists no conversations for a failed read', async () => {
    mocks.getConversationsPendingInputFeed.mockResolvedValue({ body: { error: 'x' }, status: 500 });
    expect((await feed.buildNeedsYou()).conversations).toEqual([]);
  });
});
