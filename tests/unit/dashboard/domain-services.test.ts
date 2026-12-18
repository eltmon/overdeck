/**
 * Unit tests for EventStoreService and SnapshotService (PAN-428 B5)
 *
 * Tests the Effect service wrappers over the event store:
 * - append returns increasing sequence numbers
 * - readFrom filters correctly
 * - getLatestSequence tracks the highest sequence
 * - streamEvents delivers live events
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Effect, Layer, Stream } from 'effect';
import { openDatabase, type SqliteDatabase } from '../../../src/lib/database/driver.js';
import { createEventStore, type DbAdapter } from '../../../src/dashboard/server/event-store.js';
import {
  capTurnDiffFiles,
  checkpointCaptureTarget,
  EventStoreService,
  EventStoreServiceShape,
  mapDomainEventToDetailed,
  shouldRefreshSessionContext,
  startCheckpointCaptureOnActivity,
} from '../../../src/dashboard/server/services/domain-services.js';
import { captureCheckpoint } from '../../../src/lib/checkpoint/checkpoint-manager.js';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

// ─── Test DB setup ────────────────────────────────────────────────────────────

let db: SqliteDatabase;

beforeEach(() => {
  db = openDatabase(':memory:');
  db.exec(`
    CREATE TABLE events (
      sequence  INTEGER PRIMARY KEY AUTOINCREMENT,
      type      TEXT    NOT NULL,
      timestamp INTEGER NOT NULL,
      payload   TEXT    NOT NULL DEFAULT '{}'
    )
  `);
});

afterEach(() => {
  db.close();
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Build an EventStoreServiceShape directly from the underlying store for unit testing. */
function makeTestService(): EventStoreServiceShape {
  const store = createEventStore(db as unknown as DbAdapter);

  const streamEvents = Stream.callback<import('../../../src/dashboard/server/event-store.js').StoredEvent>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => store.subscribe((event) => {
        try { (queue as any).unsafeOffer?.(event) ?? queue.unsafeOffer?.(event); } catch { /* no-op */ }
      })),
      (unsubscribe) => Effect.sync(unsubscribe),
    ),
  );

  return {
    append: (event) => Effect.sync(() => store.append(event as never)),
    readFrom: (fromSequence) => Effect.sync(() => store.readFrom(fromSequence)),
    readFromBounded: (fromSequence) => Effect.sync(() => store.readFromBounded(fromSequence)),
    getLatestSequence: Effect.sync(() => store.getLatestSequence()),
    streamEvents,
  };
}

function makeTestLayer(): Layer.Layer<EventStoreService> {
  return Layer.succeed(EventStoreService, makeTestService());
}

function runWithService<A>(eff: Effect.Effect<A, unknown, EventStoreService>): Promise<A> {
  return Effect.runPromise(Effect.provide(eff, makeTestLayer()));
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('EventStoreService', () => {
  describe('mapDomainEventToDetailed', () => {
    it('does not emit activity entries for zero-cost events', () => {
      const detailed = mapDomainEventToDetailed({
        sequence: 1,
        type: 'cost.event_recorded',
        timestamp: new Date().toISOString(),
        payload: { issueId: 'PAN-1989', agentId: 'agent-pan-1989', cost: 0 },
      });

      expect(detailed).toBeNull();
    });

    it('never announces a verification failure: deacon-lite and the supervisor own that (PAN-5766)', () => {
      for (const payload of [{ issueId: 'PAN-5766', failedCheck: 'lint' }, { issueId: 'PAN-5766', message: 'docker is not running' }]) {
        expect(mapDomainEventToDetailed({
          sequence: 1,
          type: 'pipeline.verification-failed',
          timestamp: new Date().toISOString(),
          payload,
        })).toBeNull();
      }
    });

    it('emits activity entries for nonzero cost events', () => {
      const detailed = mapDomainEventToDetailed({
        sequence: 1,
        type: 'cost.event_recorded',
        timestamp: new Date().toISOString(),
        payload: { issueId: 'PAN-1989', agentId: 'agent-pan-1989', cost: 0.42 },
      });

      expect(detailed).toMatchObject({
        source: 'costs',
        level: 'info',
        message: 'Cost event: $0.42 for agent-pan-1989',
        issueId: 'PAN-1989',
        triggeringEvent: 'cost.event_recorded',
      });
    });

    it('keeps the raw value when cost is not a number (ac3)', () => {
      const detailed = mapDomainEventToDetailed({
        sequence: 1,
        type: 'cost.event_recorded',
        timestamp: new Date().toISOString(),
        payload: { issueId: 'PAN-1989', agentId: 'agent-pan-1989', cost: 'n/a' },
      });

      expect(detailed).toMatchObject({ message: 'Cost event: n/a for agent-pan-1989' });
    });
  });

  describe('append', () => {
    it('returns a positive sequence number', async () => {
      const seq = await runWithService(
        Effect.gen(function* () {
          const svc = yield* EventStoreService;
          return yield* svc.append({ type: 'agent.started', timestamp: new Date().toISOString(), payload: {} });
        }),
      );
      expect(seq).toBeGreaterThan(0);
    });

    it('returns strictly increasing sequence numbers', async () => {
      const seqs = await runWithService(
        Effect.gen(function* () {
          const svc = yield* EventStoreService;
          const s1 = yield* svc.append({ type: 'agent.started', timestamp: new Date().toISOString(), payload: { agentId: 'a1' } });
          const s2 = yield* svc.append({ type: 'agent.stopped', timestamp: new Date().toISOString(), payload: { agentId: 'a1' } });
          const s3 = yield* svc.append({ type: 'pipeline.merge-ready', timestamp: new Date().toISOString(), payload: { issueId: 'PAN-1' } });
          return [s1, s2, s3] as const;
        }),
      );
      expect(seqs[0]).toBeLessThan(seqs[1]);
      expect(seqs[1]).toBeLessThan(seqs[2]);
    });
  });

  describe('readFrom', () => {
    it('readFrom(0) returns all appended events', async () => {
      const events = await runWithService(
        Effect.gen(function* () {
          const svc = yield* EventStoreService;
          yield* svc.append({ type: 'agent.started', timestamp: new Date().toISOString(), payload: {} });
          yield* svc.append({ type: 'agent.stopped', timestamp: new Date().toISOString(), payload: {} });
          return yield* svc.readFrom(0);
        }),
      );
      expect(events).toHaveLength(2);
      expect(events[0]!.type).toBe('agent.started');
      expect(events[1]!.type).toBe('agent.stopped');
    });

    it('readFrom(N) returns only events with sequence > N', async () => {
      const result = await runWithService(
        Effect.gen(function* () {
          const svc = yield* EventStoreService;
          const s1 = yield* svc.append({ type: 'agent.started', timestamp: new Date().toISOString(), payload: {} });
          yield* svc.append({ type: 'agent.stopped', timestamp: new Date().toISOString(), payload: {} });
          yield* svc.append({ type: 'planning.started', timestamp: new Date().toISOString(), payload: {} });
          return yield* svc.readFrom(s1);
        }),
      );
      expect(result).toHaveLength(2);
      expect(result[0]!.type).toBe('agent.stopped');
      expect(result[1]!.type).toBe('planning.started');
    });

    it('readFrom with fromSequence >= latest returns empty array', async () => {
      const result = await runWithService(
        Effect.gen(function* () {
          const svc = yield* EventStoreService;
          const s = yield* svc.append({ type: 'agent.started', timestamp: new Date().toISOString(), payload: {} });
          return yield* svc.readFrom(s);
        }),
      );
      expect(result).toHaveLength(0);
    });

    it('readFromBounded returns appended events through the service', async () => {
      const result = await runWithService(
        Effect.gen(function* () {
          const svc = yield* EventStoreService;
          yield* svc.append({ type: 'agent.started', timestamp: new Date().toISOString(), payload: {} });
          yield* svc.append({ type: 'agent.stopped', timestamp: new Date().toISOString(), payload: {} });
          return yield* svc.readFromBounded(0);
        }),
      );
      expect(result.tooFarBehind).toBe(false);
      expect(result.events).toHaveLength(2);
    });
  });

  describe('getLatestSequence', () => {
    it('returns 0 when store is empty', async () => {
      const seq = await runWithService(
        Effect.gen(function* () {
          const svc = yield* EventStoreService;
          return yield* svc.getLatestSequence;
        }),
      );
      expect(seq).toBe(0);
    });

    it('returns the highest appended sequence number', async () => {
      const result = await runWithService(
        Effect.gen(function* () {
          const svc = yield* EventStoreService;
          yield* svc.append({ type: 'agent.started', timestamp: new Date().toISOString(), payload: {} });
          yield* svc.append({ type: 'agent.stopped', timestamp: new Date().toISOString(), payload: {} });
          const s3 = yield* svc.append({ type: 'planning.started', timestamp: new Date().toISOString(), payload: {} });
          const latest = yield* svc.getLatestSequence;
          return { s3, latest };
        }),
      );
      expect(result.latest).toBe(result.s3);
    });
  });

  describe('streamEvents', () => {
    it('delivers events via subscribe callback', async () => {
      // Test the underlying store's subscribe mechansim directly (same code path
      // that streamEvents wraps) to avoid Effect fiber complexity in unit tests.
      const store = createEventStore(db as unknown as DbAdapter);

      const received: string[] = [];
      const unsubscribe = store.subscribe((event) => received.push(event.type));

      store.append({ type: 'agent.started', timestamp: new Date().toISOString(), payload: {} } as any);
      store.append({ type: 'agent.stopped', timestamp: new Date().toISOString(), payload: {} } as any);
      store.append({
        type: 'memory.observation_created',
        timestamp: new Date().toISOString(),
        payload: {
          observation: {
            id: 'obs-1',
            timestamp: new Date().toISOString(),
            projectId: 'overdeck',
            workspaceId: 'feature-pan-1052',
            issueId: 'PAN-1052',
            runId: 'run-1',
            sessionId: 'session-1',
            agentRole: 'work',
            agentHarness: 'claude-code',
            sourceTranscriptOffset: 1,
            actionStatus: 'Updated memory stream',
            narrative: 'Memory event streamed through event store.',
            summary: 'Memory event streamed through event store.',
            files: [],
            tags: [],
            tokens: { prompt: 1, completion: 1, total: 2 },
            model: 'stub-model',
          },
        },
      } as any);

      unsubscribe();

      expect(received).toEqual(['agent.started', 'agent.stopped', 'memory.observation_created']);
    });

    it('streamEvents is a valid Stream (non-null)', async () => {
      const svc = makeTestService();
      expect(svc.streamEvents).toBeDefined();
    });
  });
});

// ─── checkpointCaptureTarget (PAN-3725) ───────────────────────────────────────

describe('checkpointCaptureTarget', () => {
  it('returns the workspace for a live agent', () => {
    expect(checkpointCaptureTarget({ status: 'running', workspace: '/tmp/pan-3725-live' }))
      .toBe('/tmp/pan-3725-live');
  });

  it('skips agents in a terminal status — a stopped agent never captures', () => {
    expect(checkpointCaptureTarget({ status: 'stopped', workspace: '/tmp/pan-3725-live' })).toBeNull();
    expect(checkpointCaptureTarget({ status: 'done', workspace: '/tmp/pan-3725-live' })).toBeNull();
    expect(checkpointCaptureTarget({ status: 'archived', workspace: '/tmp/pan-3725-live' })).toBeNull();
  });

  it('skips agents without a workspace', () => {
    expect(checkpointCaptureTarget({ status: 'running', workspace: undefined })).toBeNull();
    expect(checkpointCaptureTarget(undefined)).toBeNull();
  });

  it('skips a workspace already found not to be a git repository', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'pan-3725-nongit-'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(checkpointCaptureTarget({ status: 'running', workspace })).toBe(workspace);

      // First capture fails ("fatal: not a git repository") and disables the target.
      await Effect.runPromise(captureCheckpoint(workspace, 'agent-min-889-slot-1', 'turn-1')).catch(() => {});

      expect(checkpointCaptureTarget({ status: 'running', workspace })).toBeNull();
    } finally {
      warnSpy.mockRestore();
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

// ─── shouldRefreshSessionContext (PAN-6439) ───────────────────────────────────

describe('shouldRefreshSessionContext', () => {
  it('ignores high-frequency events that change nothing the briefing renders', () => {
    for (const type of [
      'agent.activity_changed',
      'agent.output_received',
      'agent.thinking_started',
      'agent.live_figures_changed',
      'agent.enrichment_changed',
      'issues.delta',
      'cost.event_recorded',
    ]) {
      expect(shouldRefreshSessionContext(type), type).toBe(false);
    }
  });

  it('refreshes on agent status, pane liveness and workspace status changes', () => {
    for (const type of [
      'agent.status_changed',
      'agent.heartbeat_dead',
      'planning.started',
      'backend_pane.changed',
      'memory.status_updated',
      'workspace.deleted',
      'workspace.destroyed',
      'workspace.aborted',
    ]) {
      expect(shouldRefreshSessionContext(type), type).toBe(true);
    }
  });
});

// ─── startCheckpointCaptureOnActivity (PAN-6439) ──────────────────────────────

describe('startCheckpointCaptureOnActivity', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('looks the agent up in memory once per agent per 10 s', async () => {
    type Listener = (event: import('../../../src/dashboard/server/event-store.js').StoredEvent) => void;
    let listener: Listener | null = null;
    const unsubscribe = vi.fn();
    const store = {
      subscribe: (next: Listener) => {
        listener = next;
        return unsubscribe;
      },
      appendAsync: vi.fn(async () => 0),
    };
    const getAgentById = vi.fn(async (_agentId: string) => null);
    const fire = () => listener?.({
      type: 'agent.activity_changed',
      sequence: 1,
      timestamp: new Date().toISOString(),
      payload: { agentId: 'agent-pan-1' },
    } as never);

    const stop = startCheckpointCaptureOnActivity(store as never, getAgentById);
    fire();
    await Promise.resolve();
    expect(getAgentById).toHaveBeenCalledTimes(1);
    expect(getAgentById).toHaveBeenCalledWith('agent-pan-1');

    fire();
    await Promise.resolve();
    expect(getAgentById).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(10_001);
    fire();
    await Promise.resolve();
    expect(getAgentById).toHaveBeenCalledTimes(2);
    expect(store.appendAsync).not.toHaveBeenCalled();

    stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe('capTurnDiffFiles (PAN-6483)', () => {
  const files = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `f${i}.ts`, additions: 1, deletions: 0 }));

  it('passes 50 files through unchanged with no extra fields', () => {
    const input = files(50);
    const capped = capTurnDiffFiles(input);
    expect(capped).toEqual({ files: input });
    expect(capped.files).not.toBe(input);
    expect(capped).not.toHaveProperty('totalFiles');
    expect(capped).not.toHaveProperty('filesTruncated');
  });

  it('keeps the first 50 of 51 and of 2,878 files and records the total', () => {
    expect(capTurnDiffFiles(files(51))).toEqual({ files: files(50), totalFiles: 51, filesTruncated: true });
    const big = capTurnDiffFiles(files(2_878));
    expect(big.files).toEqual(files(50));
    expect(big.totalFiles).toBe(2_878);
    expect(big.filesTruncated).toBe(true);
  });
});
