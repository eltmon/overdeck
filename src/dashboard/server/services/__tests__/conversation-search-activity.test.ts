import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ConversationSearchActivitySnapshot } from '@overdeck/contracts';
import type { TranscriptDirectoryResolver } from '../../../../lib/conversation-search/transcript-directory.js';

const mocks = vi.hoisted(() => ({ emitOnly: vi.fn() }));
vi.mock('../../event-store.js', () => ({ getEventStore: () => ({ emitOnly: mocks.emitOnly }) }));

import {
  ACTIVITY_EMIT_THROTTLE_MS,
  conversationSearchActivity,
  createConversationSearchActivityTracker,
  republishConversationSearchActivity,
  toLegacyReindexProgress,
} from '../conversation-search-activity.js';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** A controllable directory resolver double for PAN-5930 WI-3 tests. */
function fakeDirectoryResolver(): TranscriptDirectoryResolver & {
  resolveCalls: string[];
  settle(path: string, directory: string): void;
} {
  const dirs = new Map<string, string>();
  const pending = new Map<string, () => void>();
  const resolveCalls: string[] = [];
  return {
    peek: (path) => dirs.get(path),
    needsResolve: (path) => !dirs.has(path) && !pending.has(path),
    resolve: (path) => {
      resolveCalls.push(path);
      return new Promise<void>((res) => {
        pending.set(path, () => {
          pending.delete(path);
          res();
        });
      });
    },
    resolveCalls,
    settle(path, directory) {
      dirs.set(path, directory);
      pending.get(path)?.();
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('createConversationSearchActivityTracker (PAN-5609 WI-2)', () => {
  it('emits at once for beginBatch, then throttles rapid progress to one trailing emit with the latest counts', () => {
    const emit = vi.fn();
    const tracker = createConversationSearchActivityTracker({ emit });
    const handle = tracker.beginBatch('startup');
    expect(emit).toHaveBeenCalledTimes(1);

    for (let i = 1; i <= 10; i++) {
      vi.advanceTimersByTime(40)
      handle.progress({ filesScanned: i, filesIndexed: i, chunksIndexed: i * 2 })
    }
    expect(emit).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(100)
    expect(emit).toHaveBeenCalledTimes(2)
    expect(emit).toHaveBeenLastCalledWith(
      expect.objectContaining({ active: true, kind: 'startup', filesScanned: 10, filesIndexed: 10, chunksIndexed: 20 }),
    )
  })

  it('end() emits immediately, bypassing the throttle, with active:false and endedAt set (CodeRabbit)', () => {
    const emit = vi.fn()
    const tracker = createConversationSearchActivityTracker({ emit })
    const handle = tracker.beginBatch('full-reindex')
    vi.advanceTimersByTime(10)
    handle.progress({ filesScanned: 5, filesIndexed: 2, chunksIndexed: 9 })
    vi.advanceTimersByTime(10)
    handle.end()
    // A run ending is a discrete, low-frequency event: it must reach
    // subscribers at once, not wait out the 500ms progress throttle (a
    // delayed terminal emit can otherwise let a stale "still active"
    // snapshot satisfy the frontend's 3s show gate after the run is over).
    expect(emit).toHaveBeenCalledTimes(2)
    const snapshot = emit.mock.calls[1]![0] as ConversationSearchActivitySnapshot
    expect(snapshot.active).toBe(false)
    expect(snapshot.endedAt).not.toBeNull()
    expect(snapshot.filesIndexed).toBe(2)

    // No further emit is pending for this already-delivered terminal state.
    vi.advanceTimersByTime(500)
    expect(emit).toHaveBeenCalledTimes(2)
  })

  it('a stale handle is a no-op', () => {
    const tracker = createConversationSearchActivityTracker({ emit: vi.fn() })
    const first = tracker.beginBatch('startup')
    tracker.beginBatch('catch-up')
    first.progress({ filesScanned: 9, filesIndexed: 9, chunksIndexed: 9 })
    first.end()

    const snapshot = tracker.getSnapshot()
    expect(snapshot.kind).toBe('catch-up')
    expect(snapshot.active).toBe(true)
    expect(snapshot.filesIndexed).toBe(0)
  })

  it('tracks an incremental burst and ends it when the queue drains', () => {
    const tracker = createConversationSearchActivityTracker({ emit: vi.fn() })
    tracker.setQueue(1, 0)
    let snapshot = tracker.getSnapshot()
    expect(snapshot.active).toBe(true)
    expect(snapshot.kind).toBe('incremental')

    tracker.setQueue(0, 1, '/x/a.jsonl')
    snapshot = tracker.getSnapshot()
    expect(snapshot.currentFile).toBe('a.jsonl')
    expect(snapshot.currentDirectory).toBe('/x')
    expect(snapshot.filesScanned).toBe(snapshot.filesIndexed + snapshot.queued + snapshot.inFlight)

    tracker.recordIncrementalFile(4)
    tracker.setQueue(0, 0)
    snapshot = tracker.getSnapshot()
    expect(snapshot).toMatchObject({ active: false, kind: 'incremental', filesIndexed: 1, chunksIndexed: 4, currentFile: null })
  })

  it('a burst ending (queue drains to 0) emits immediately, bypassing the throttle (CodeRabbit)', () => {
    const emit = vi.fn()
    const tracker = createConversationSearchActivityTracker({ emit })
    tracker.setQueue(1, 0)
    expect(emit).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(10)
    tracker.setQueue(0, 0)
    expect(emit).toHaveBeenCalledTimes(2)
    const snapshot = emit.mock.calls[1]![0] as ConversationSearchActivitySnapshot
    expect(snapshot.active).toBe(false)
  })

  it('shows queue counts during a batch without changing its kind', () => {
    const tracker = createConversationSearchActivityTracker({ emit: vi.fn() })
    tracker.beginBatch('full-reindex')
    tracker.setQueue(3, 2)
    const snapshot = tracker.getSnapshot()
    expect(snapshot.kind).toBe('full-reindex')
    expect(snapshot.queued).toBe(3)
    expect(snapshot.inFlight).toBe(2)
  })

  it('a batch ending with a nonempty queue starts a burst at the end time, not the batch start time', () => {
    const tracker = createConversationSearchActivityTracker({ emit: vi.fn() })
    const handle = tracker.beginBatch('catch-up')
    vi.advanceTimersByTime(1000)
    tracker.setQueue(2, 0)
    const batchStartedAt = tracker.getSnapshot().startedAt

    vi.advanceTimersByTime(500)
    handle.end()
    const snapshot = tracker.getSnapshot()
    expect(snapshot.active).toBe(true)
    expect(snapshot.kind).toBe('incremental')
    expect(snapshot.startedAt).not.toBe(batchStartedAt)
  })

  it('derives currentDirectory from the directory resolver during a burst, once it settles, and emits it (PAN-5930)', async () => {
    const emit = vi.fn()
    const resolver = fakeDirectoryResolver()
    const tracker = createConversationSearchActivityTracker({ emit, directoryResolver: resolver })
    const path = '/r/projects/-home-u-app/s.jsonl'

    tracker.setQueue(0, 1, path)
    expect(tracker.getSnapshot().currentDirectory).toBeNull()

    resolver.settle(path, '/home/u/app')
    expect(tracker.getSnapshot().currentDirectory).toBe('/home/u/app')

    await flushMicrotasks()
    vi.advanceTimersByTime(ACTIVITY_EMIT_THROTTLE_MS)
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ currentDirectory: '/home/u/app' }))
  })

  it('derives currentDirectory from the directory resolver during a batch, once it settles, and emits it (PAN-5930)', async () => {
    const emit = vi.fn()
    const resolver = fakeDirectoryResolver()
    const tracker = createConversationSearchActivityTracker({ emit, directoryResolver: resolver })
    const path = '/r/projects/-home-u-app/s.jsonl'
    const handle = tracker.beginBatch('full-reindex')

    handle.progress({ filesScanned: 1, filesIndexed: 0, chunksIndexed: 0, currentFile: 's.jsonl', currentPath: path })
    expect(tracker.getSnapshot().currentDirectory).toBeNull()

    resolver.settle(path, '/home/u/app')
    expect(tracker.getSnapshot().currentDirectory).toBe('/home/u/app')

    await flushMicrotasks()
    vi.advanceTimersByTime(ACTIVITY_EMIT_THROTTLE_MS)
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ currentDirectory: '/home/u/app' }))
  })

  it('starts at most one resolve at a time; once it settles, the next resolve targets the path that is current then (PAN-5930)', async () => {
    const resolver = fakeDirectoryResolver()
    const tracker = createConversationSearchActivityTracker({ emit: vi.fn(), directoryResolver: resolver })

    tracker.setQueue(0, 1, '/r/projects/-a/s.jsonl')
    tracker.setQueue(0, 1, '/r/projects/-b/s.jsonl')
    tracker.setQueue(0, 1, '/r/projects/-c/s.jsonl')

    expect(resolver.resolveCalls).toEqual(['/r/projects/-a/s.jsonl'])

    resolver.settle('/r/projects/-a/s.jsonl', '/a')
    await flushMicrotasks()

    expect(resolver.resolveCalls).toEqual(['/r/projects/-a/s.jsonl', '/r/projects/-c/s.jsonl'])
  })

  it('a burst or batch that ends returns currentDirectory null (PAN-5930)', async () => {
    const resolver = fakeDirectoryResolver()
    const tracker = createConversationSearchActivityTracker({ emit: vi.fn(), directoryResolver: resolver })

    tracker.setQueue(0, 1, '/r/projects/-a/s.jsonl')
    resolver.settle('/r/projects/-a/s.jsonl', '/a')
    expect(tracker.getSnapshot().currentDirectory).toBe('/a')
    tracker.setQueue(0, 0)
    expect(tracker.getSnapshot().currentDirectory).toBeNull()

    const handle = tracker.beginBatch('full-reindex')
    handle.progress({ filesScanned: 1, filesIndexed: 0, chunksIndexed: 0, currentFile: 's.jsonl', currentPath: '/r/projects/-b/s.jsonl' })
    resolver.settle('/r/projects/-b/s.jsonl', '/b')
    expect(tracker.getSnapshot().currentDirectory).toBe('/b')
    handle.end()
    expect(tracker.getSnapshot().currentDirectory).toBeNull()
  })
})

describe('toLegacyReindexProgress (PAN-5609 D-6)', () => {
  it('maps a full-reindex snapshot to the legacy shape', () => {
    const snapshot: ConversationSearchActivitySnapshot = {
      active: true,
      kind: 'full-reindex',
      filesScanned: 10,
      filesIndexed: 4,
      chunksIndexed: 12,
      currentFile: 'x.jsonl',
      currentDirectory: null,
      queued: 0,
      inFlight: 0,
      startedAt: '2026-11-15T20:00:00.000Z',
      endedAt: null,
      lastError: null,
      lastErrorAt: null,
    }
    expect(toLegacyReindexProgress(snapshot)).toEqual({
      active: true,
      filesScanned: 10,
      filesIndexed: 4,
      chunksIndexed: 12,
      currentFile: 'x.jsonl',
      startedAt: Date.parse('2026-11-15T20:00:00.000Z'),
    })
  })

  it('omits a null currentFile and startedAt', () => {
    const snapshot: ConversationSearchActivitySnapshot = {
      active: false,
      kind: 'full-reindex',
      filesScanned: 0,
      filesIndexed: 0,
      chunksIndexed: 0,
      currentFile: null,
      currentDirectory: null,
      queued: 0,
      inFlight: 0,
      startedAt: null,
      endedAt: null,
      lastError: null,
      lastErrorAt: null,
    }
    expect(toLegacyReindexProgress(snapshot)).toEqual({ active: false, filesScanned: 0, filesIndexed: 0, chunksIndexed: 0 })
  })

  it('maps any other kind to the zero shape', () => {
    const snapshot: ConversationSearchActivitySnapshot = {
      active: true,
      kind: 'incremental',
      filesScanned: 5,
      filesIndexed: 2,
      chunksIndexed: 3,
      currentFile: 'y.jsonl',
      currentDirectory: null,
      queued: 1,
      inFlight: 1,
      startedAt: '2026-11-15T20:00:00.000Z',
      endedAt: null,
      lastError: null,
      lastErrorAt: null,
    }
    expect(toLegacyReindexProgress(snapshot)).toEqual({ active: false, filesScanned: 0, filesIndexed: 0, chunksIndexed: 0 })
  })
})

describe('republishConversationSearchActivity (PAN-5609 CodeRabbit)', () => {
  beforeEach(() => {
    mocks.emitOnly.mockClear();
  });

  it('republishes whatever the singleton tracker currently holds', () => {
    republishConversationSearchActivity();
    expect(mocks.emitOnly).toHaveBeenCalledTimes(1);
    const [event] = mocks.emitOnly.mock.calls[0] as [{ type: string; payload: { activity: ConversationSearchActivitySnapshot } }];
    expect(event.type).toBe('conversation_search.activity_changed');
    expect(event.payload.activity).toEqual(conversationSearchActivity.getSnapshot());
  });

  it('swallows an event-store error instead of throwing (store not ready yet)', () => {
    mocks.emitOnly.mockImplementationOnce(() => {
      throw new Error('event store not ready');
    });
    expect(() => republishConversationSearchActivity()).not.toThrow();
  });
});
