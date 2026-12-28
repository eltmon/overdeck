/**
 * PAN-4522 — the read model booted with `agentRuntimeById: {}`, so a client
 * that connected right after a restart saw each agent's spawn-time stamp
 * until its next tool beat. The bootstrap now replays each agent's retained
 * runtime history through `foldRuntimeSeed` before the first snapshot.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Effect, Layer } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSnapshot } from '@overdeck/contracts';
import { openDatabase } from '../../../lib/database/driver.js';
import { createEventStore, type DbAdapter, type StoredEvent } from '../event-store.js';
import { foldRuntimeSeed, RUNTIME_SEED_EVENT_TYPES, RUNTIME_SEED_LAST_ONLY_TYPES } from '../services/runtime-seed.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('../services/backend-inventory.js');
  vi.doUnmock('../services/issue-service-singleton.js');
  vi.doUnmock('../event-store.js');
});

function storedAgent(id: string, issueId: string, startedAt: Date): Record<string, unknown> {
  return {
    id,
    issueId,
    role: 'work',
    status: 'running',
    workspace: null,
    sessionId: null,
    harness: 'claude-code',
    model: 'claude',
    startedAt,
    stoppedByUser: null,
    paused: null,
    pausedReason: null,
    troubled: null,
    consecutiveFailures: 0,
    firstFailureInRunAt: null,
    lastFailureNextRetryAt: null,
  };
}

interface FakeStoreOptions {
  queryRuntimeHistory: (types: readonly string[], agentIds: readonly string[]) => StoredEvent[];
}

async function bootSnapshot(options: FakeStoreOptions) {
  const tmpHome = mkdtempSync(join(tmpdir(), 'pan-4522-read-model-'));
  const originalHome = process.env['OVERDECK_HOME'];
  process.env['OVERDECK_HOME'] = tmpHome;
  try {
    vi.resetModules();
    vi.doMock('../services/backend-inventory.js', () => ({
      getBackendPanes: async () => [],
      isBackendInventoryDegraded: () => true,
      onBackendPanesChanged: () => {},
      startBackendInventory: async () => {},
    }));
    vi.doMock('../services/issue-service-singleton.js', () => ({
      getSharedIssueService: () => ({
        getIssues: () => [],
        listDerivedStates: () => [],
        onIssuesChanged: () => {},
        onDerivedStatesChanged: () => {},
      }),
    }));
    const fakeStore = {
      getLatestSequence: () => 100,
      queryByType: () => [],
      queryRuntimeHistory: options.queryRuntimeHistory,
      subscribe: () => () => {},
      emitOnly: () => {},
    };
    vi.doMock('../event-store.js', () => ({ getEventStore: () => fakeStore }));

    const { ReadModelService, ReadModelServiceLive } = await import('../read-model.js');
    const { AgentsResolver: AR } = await import('../../../lib/overdeck/agents.js');
    const startedAt = new Date(Date.now() - 71 * 60 * 1000);
    const mockLayer = Layer.succeed(AR, AR.of({
      list: (_f: never) => Effect.succeed([storedAgent('agent-pan-4256', 'PAN-4256', startedAt)] as never),
      get: (_id: never) => Effect.fail(new Error('not found') as never),
      isAlive: (_id: never) => Effect.succeed(false),
      getRuntime: (_id: never) => Effect.succeed(null),
      getHealthHistory: (_id: never) => Effect.succeed([]),
    }));
    const program = Effect.gen(function* () {
      const svc = yield* ReadModelService;
      return yield* svc.getSnapshot;
    });
    return await Effect.runPromise(Effect.provide(program, ReadModelServiceLive.pipe(Layer.provide(mockLayer))));
  } finally {
    process.env['OVERDECK_HOME'] = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  }
}

describe('ReadModel boot — runtime seed (PAN-4522)', () => {
  it('seeds the newest replayed activity_changed stamp into the first snapshot (AC1)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const snapshot = await bootSnapshot({
      queryRuntimeHistory: () => [
        {
          type: 'agent.activity_changed',
          sequence: 90,
          timestamp: '2026-10-04T03:00:00.000Z',
          payload: { agentId: 'agent-pan-4256', activity: 'working' },
        },
        {
          type: 'agent.activity_changed',
          sequence: 95,
          timestamp: '2026-10-04T03:33:00.000Z',
          payload: { agentId: 'agent-pan-4256', activity: 'idle' },
        },
      ],
    });

    expect(snapshot.agentRuntimeById?.['agent-pan-4256']?.lastActivity).toBe('2026-10-04T03:33:00.000Z');
  });

  it('keeps sequence and recentActivity and boots with an empty runtime map when the seed query throws', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const snapshot = await bootSnapshot({
      queryRuntimeHistory: () => {
        throw new Error('boom');
      },
    });

    expect(snapshot.agentRuntimeById).toEqual({});
    expect(snapshot.sequence).toBe(100);
    expect(consoleError).toHaveBeenCalledWith('[ReadModel] Failed to seed the runtime map:', expect.any(Error));
  });
});

describe('runtime seed from the events that decide it (PAN-7176)', () => {
  const agents = Object.fromEntries(['agent-a', 'agent-b'].map((id) => [id, { id } as unknown as AgentSnapshot]));
  type Event = readonly [type: string, payload: Record<string, unknown>];

  /** Stores the events and seeds from all of them, and from the ones the start reads. */
  function seedBoth(events: readonly Event[]) {
    const db = openDatabase(':memory:');
    db.exec("CREATE TABLE events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL DEFAULT '{}')");
    const insert = db.prepare('INSERT INTO events (type, timestamp, payload) VALUES (?, ?, ?)');
    events.forEach(([type, payload], index) => insert.run(type, 1_790_000_000_000 + index * 1000, JSON.stringify({ agentId: 'agent-a', ...payload })));
    const store = createEventStore(db as unknown as DbAdapter);
    const all = store.queryRuntimeHistory(RUNTIME_SEED_EVENT_TYPES, Object.keys(agents));
    const read = store.queryRuntimeHistory(RUNTIME_SEED_EVENT_TYPES, Object.keys(agents), RUNTIME_SEED_LAST_ONLY_TYPES);
    return { all: all.length, read: read.length, full: foldRuntimeSeed(all, agents), seed: foldRuntimeSeed(read, agents) };
  }

  it('keeps the resolution of a done reply that a status reply follows', () => {
    const { full, seed } = seedBoth([
      ['agent.channel_reply', { reply: { kind: 'done', text: 'x' } }],
      ['agent.channel_reply', { reply: { kind: 'status', text: 'y' } }],
    ]);
    expect(seed['agent-a']?.resolution).toBe('done');
    expect(seed).toEqual(full);
  });

  it('does not bring back a reply that a message to the agent cleared', () => {
    const { full, seed } = seedBoth([
      ['agent.channel_reply', { reply: { kind: 'status', text: 'x' } }],
      ['agent.message_received', { direction: 'to_agent' }],
      ['agent.message_received', { direction: 'from_agent' }],
    ]);
    expect(seed['agent-a']).toBeDefined();
    expect(seed['agent-a']?.channelReply).toBeUndefined();
    expect(seed).toEqual(full);
  });

  it('keeps the start of a tool in flight, and the model that an early event set', () => {
    const { full, seed } = seedBoth([
      ['agent.model_set', { model: 'm1', sessionModel: 's1', sessionHarness: 'pi' }],
      ['agent.model_set', { model: 'm2' }],
      ['agent.activity_changed', { activity: 'working', currentTool: 'Bash', hookName: 'PreToolUse' }],
      ['agent.activity_changed', { activity: 'working', currentTool: 'Bash', hookName: 'Notification' }],
    ]);
    expect(seed['agent-a']).toMatchObject({ model: 'm2', sessionModel: 's1', sessionHarness: 'pi', toolStartedAt: expect.any(String) });
    expect(seed).toEqual(full);
  });

  it('keeps the turn end through a compaction at rest (PAN-7710)', () => {
    const { full, seed } = seedBoth([
      ['agent.activity_changed', { activity: 'working', hookName: 'PostToolUse' }],
      ['agent.activity_changed', { activity: 'idle', hookName: 'Stop' }],
      ['agent.activity_changed', { activity: 'working', hookName: 'PreCompact' }],
      ['agent.activity_changed', { activity: 'idle', hookName: 'PostCompact' }],
    ]);
    expect(seed['agent-a']?.turnEndedAt).toBe(new Date(1_790_000_001_000).toISOString());
    expect(seed).toEqual(full);
  });

  it('reads one event for a hundred of the same kind', () => {
    const { all, read, full, seed } = seedBoth(Array.from({ length: 100 }, (): Event => ['agent.activity_changed', { activity: 'working', hookName: 'PostToolUse' }]));
    expect([all, read]).toEqual([100, 1]);
    expect(seed).toEqual(full);
  });

  it('gives the same entries as every event, for 200 random histories of all types', () => {
    let state = 7176;
    const random = (n: number) => { state = (state * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor((state / 2_147_483_648) * n); };
    const pick = <T,>(values: readonly T[]): T => values[random(values.length)]!;
    let all = 0;
    let read = 0;
    for (let run = 0; run < 200; run += 1) {
      const events = Array.from({ length: 60 }, (): Event => [
        random(3) === 0 ? pick(RUNTIME_SEED_EVENT_TYPES) : pick(RUNTIME_SEED_LAST_ONLY_TYPES),
        {
          agentId: pick(Object.keys(agents)),
          activity: pick(['working', 'thinking', 'waiting', 'idle']),
          hookName: pick(['PreToolUse', 'PostToolUse', 'Notification', 'SessionStart', 'PreCompact', 'PostCompact', 'Stop', undefined]),
          direction: pick(['to_agent', 'from_agent']),
          currentTool: pick(['Bash', 'Read']),
          reply: { kind: pick(['status', 'done', 'needs_input']), text: String(random(9)) },
          model: pick(['m1', 'm2']),
          sessionModel: pick(['s1', undefined]),
          claudeSessionId: pick(['c1', 'c2', null, undefined]),
          currentIssue: pick(['PAN-1', 'PAN-2']),
          resolution: pick(['done', 'needs_input']),
          resolutionCount: random(4),
          lastToolAt: pick(['2026-12-24T10:00:00.000Z', undefined]),
          contextSaturatedAt: pick(['2026-12-24T10:00:00.000Z', undefined]),
          reason: 'r',
        },
      ]);
      const result = seedBoth(events);
      expect(result.seed).toEqual(result.full);
      all += result.all;
      read += result.read;
    }
    expect(read).toBeLessThan(all);
  });
});
