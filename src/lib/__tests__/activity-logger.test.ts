import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const deaconClient = vi.hoisted(() => ({ create: vi.fn(), appendOnce: vi.fn() }));
vi.mock('../cloister/deacon-event-client.js', () => ({ createDeaconEventClient: deaconClient.create }));

import {
  appendDomainEventAsync,
  emitActivityEntryDurable,
  emitActivityEntryPortable,
  emitFinalFailure,
  emitFinalRecovery,
  emitActivityEntryOnce,
  emitActivityEntry,
  emitActivityDetailed,
  emitActivityTts,
  emitDashboardLifecycle,
  setActivityEventStoreProvider,
} from '../activity-logger.js';

const store = {
  append: vi.fn(() => 1),
  appendAsync: vi.fn(async () => 1),
};

describe('activity logger', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivityEventStoreProvider(() => store);
  });

  afterEach(() => {
    setActivityEventStoreProvider(null);
  });

  it('keepExisting leaves an installed provider, and installs one where none is', () => {
    const other = { append: vi.fn(() => 1), appendAsync: vi.fn(async () => 1) };
    const row = { source: 'cloister', level: 'info', audience: 'timeline', message: 'row' } as const;

    setActivityEventStoreProvider(() => other, { keepExisting: true });
    emitActivityEntry(row);
    expect(store.appendAsync).toHaveBeenCalledTimes(1);
    expect(other.appendAsync).not.toHaveBeenCalled();

    setActivityEventStoreProvider(null);
    setActivityEventStoreProvider(() => other, { keepExisting: true });
    emitActivityEntry(row);
    expect(other.appendAsync).toHaveBeenCalledTimes(1);
  });

  it('a set without keepExisting always replaces', () => {
    const other = { append: vi.fn(() => 1), appendAsync: vi.fn(async () => 1) };

    setActivityEventStoreProvider(() => other);
    emitActivityEntry({ source: 'cloister', level: 'info', audience: 'timeline', message: 'row' });

    expect(other.appendAsync).toHaveBeenCalledTimes(1);
    expect(store.appendAsync).not.toHaveBeenCalled();
  });

  it('persists activity events asynchronously', () => {
    emitActivityEntry({ source: 'cloister', level: 'info', audience: 'timeline', message: 'review started', issueId: 'PAN-829' });
    emitActivityTts({ utterance: 'PAN-829 review started', issueId: 'PAN-829' });

    expect(store.append).not.toHaveBeenCalled();
    expect(store.appendAsync).toHaveBeenCalledTimes(2);
    expect(store.appendAsync.mock.calls[0][0]).toMatchObject({ type: 'activity.entry' });
    expect(store.appendAsync.mock.calls[1][0]).toMatchObject({ type: 'activity.tts' });
  });

  it('awaits durable structured activity transitions with caller-provided ids', async () => {
    await emitActivityEntryDurable({
      id: 'activity-1525',
      source: 'work-agent',
      level: 'error',
      audience: 'feed',
      status: 'failed',
      command: '/pan start PAN-1525',
      message: 'Detached command failed',
      output: 'Project resolution failed',
      issueId: 'PAN-1525',
    });

    expect(store.appendAsync).toHaveBeenCalledWith(expect.objectContaining({
      type: 'activity.entry',
      payload: expect.objectContaining({
        id: 'activity-1525',
        status: 'failed',
        command: '/pan start PAN-1525',
        output: 'Project resolution failed',
      }),
    }));
  });

  it('copies audience and needsYou into the payload', async () => {
    await emitActivityEntryDurable({ source: 'cloister', level: 'warn', audience: 'feed', needsYou: true, message: 'disk is full' });
    await emitActivityEntryDurable({ source: 'cloister', level: 'info', audience: 'diagnostic', message: 'retried' });

    const payloads = store.appendAsync.mock.calls.map(([event]) => (event as { payload: Record<string, unknown> }).payload);
    expect(payloads[0]).toMatchObject({ audience: 'feed', needsYou: true });
    expect(payloads[1]).toMatchObject({ audience: 'diagnostic', needsYou: undefined });
  });

  it('rejects durable activity writes when the canonical event store is unavailable', async () => {
    setActivityEventStoreProvider(null);

    await expect(emitActivityEntryDurable({
      source: 'work-agent',
      level: 'info',
      audience: 'timeline',
      message: 'Detached command accepted',
    })).rejects.toThrow('Activity event store is not initialized.');
  });

  it('returns false when no event store provider is wired', async () => {
    setActivityEventStoreProvider(null);

    await expect(appendDomainEventAsync({
      type: 'project.ci_suite_observed',
      timestamp: '2026-08-04T08:00:00.000Z',
      payload: {
        projectKey: 'overdeck',
        repo: 'eltmon/overdeck',
        branch: 'main',
        headSha: 'abc123',
        suiteId: '42',
        status: 'queued',
        conclusion: null,
        observedAt: '2026-08-04T08:00:00.000Z',
      },
    })).resolves.toBe(false);
  });

  it('appends arbitrary domain events verbatim', async () => {
    const event = {
      type: 'project.ci_suite_observed' as const,
      timestamp: '2026-08-04T08:00:00.000Z',
      payload: {
        projectKey: 'overdeck',
        repo: 'eltmon/overdeck',
        branch: 'main',
        headSha: 'abc123',
        suiteId: '42',
        status: 'in_progress',
        conclusion: null,
        observedAt: '2026-08-04T08:00:00.000Z',
      },
    };

    await expect(appendDomainEventAsync(event)).resolves.toBe(true);
    expect(store.appendAsync).toHaveBeenCalledWith(event);
  });

  it('returns false when the event store append rejects', async () => {
    const rejectingStore = {
      append: vi.fn(() => 1),
      appendAsync: vi.fn(async () => { throw new Error('append failed'); }),
    };
    setActivityEventStoreProvider(() => rejectingStore);

    await expect(appendDomainEventAsync({
      type: 'project.ci_suite_observed',
      timestamp: '2026-08-04T08:00:00.000Z',
      payload: {
        projectKey: 'overdeck',
        repo: 'eltmon/overdeck',
        branch: 'main',
        headSha: 'abc123',
        suiteId: '42',
        status: 'completed',
        conclusion: 'success',
        observedAt: '2026-08-04T08:00:00.000Z',
      },
    })).resolves.toBe(false);
  });

  it('mirrors dashboard lifecycle events into the ActivityPanel feed', () => {
    emitDashboardLifecycle('started', {
      reason: 'post-merge',
      issueId: 'PAN-1744',
      trigger: 'deploy-script',
    });

    expect(store.appendAsync).not.toHaveBeenCalled();
    expect(store.append).toHaveBeenCalledTimes(2);
    expect(store.append.mock.calls[0][0]).toMatchObject({
      type: 'dashboard.lifecycle_started',
      payload: {
        reason: 'post-merge',
        issueId: 'PAN-1744',
        trigger: 'deploy-script',
      },
    });
    expect(store.append.mock.calls[1][0]).toMatchObject({
      type: 'activity.entry',
      payload: {
        source: 'deploy-script',
        level: 'info',
        audience: 'diagnostic',
        message: 'Dashboard restart started via deploy-script for PAN-1744 (post-merge)',
        issueId: 'PAN-1744',
      },
    });
  });
});

/**
 * PAN-3092: FR-4 wants ONE operator warning per episode. Neither append path
 * can back that on its own — the deacon client resolves on local enqueue and
 * the in-process store resolves a failed batch with sequence 0 — so the write
 * door delegates to a settled, transactional `appendOnce`.
 */
describe('emitActivityEntryOnce (PAN-3092)', () => {
  /** A store whose appendOnce behaves like the real transactional one. */
  function createStore(options: { fail?: boolean } = {}) {
    const events: Array<{ type: string; payload: { id?: string } }> = [];
    const published: Array<{ type: string }> = [];
    const claimed = new Set<string>();
    return {
      events,
      published,
      append: vi.fn(() => 1),
      appendAsync: vi.fn(async () => 1),
      appendOnce: vi.fn((event: { type: string; payload: { id?: string } }, key: string) => {
        if (options.fail) throw new Error('transaction did not commit');
        if (claimed.has(key)) return { outcome: 'duplicate' as const };
        claimed.add(key);
        events.push(event);
        published.push(event);
        return { outcome: 'appended' as const };
      }),
    };
  }

  const warning = {
    id: 'verdict-fallback:verdict-fallback-contention:PAN-3092:2026-07-28T00:00:00.000Z',
    source: 'cloister' as const,
    level: 'warn' as const,
    audience: 'feed' as const,
    message: 'verdict fallback undrained',
    issueId: 'PAN-3092',
  };

  afterEach(() => {
    setActivityEventStoreProvider(null);
  });

  it('appends once and then neither appends nor publishes the same episode again', async () => {
    const store = createStore();
    setActivityEventStoreProvider(() => store);

    expect(await emitActivityEntryOnce(warning)).toBe('appended');
    // A restart is just another call with no in-memory state behind it.
    expect(await emitActivityEntryOnce(warning)).toBe('duplicate');
    expect(await emitActivityEntryOnce(warning)).toBe('duplicate');

    expect(store.events).toHaveLength(1);
    expect(store.published).toHaveLength(1);
    // The unbatched, non-durable path is never used for this.
    expect(store.appendAsync).not.toHaveBeenCalled();
  });

  it('passes the caller id through as the idempotency key', async () => {
    const store = createStore();
    setActivityEventStoreProvider(() => store);

    await emitActivityEntryOnce(warning);

    expect(store.appendOnce.mock.calls[0]![1]).toBe(warning.id);
  });

  it('reports failed when the transaction does not commit, so the caller retries', async () => {
    setActivityEventStoreProvider(() => createStore({ fail: true }));
    expect(await emitActivityEntryOnce(warning)).toBe('failed');

    const healthy = createStore();
    setActivityEventStoreProvider(() => healthy);
    expect(await emitActivityEntryOnce(warning)).toBe('appended');
    expect(healthy.events).toHaveLength(1);
  });

  it('relays a failed outcome from an async (deacon-client) appendOnce', async () => {
    setActivityEventStoreProvider(() => ({
      append: vi.fn(() => 1),
      appendAsync: vi.fn(async () => 1),
      appendOnce: vi.fn(async () => 'failed' as const),
    }));

    expect(await emitActivityEntryOnce(warning)).toBe('failed');
  });

  it('reports failure when no event store is wired at all', async () => {
    setActivityEventStoreProvider(null);
    expect(await emitActivityEntryOnce(warning)).toBe('failed');
  });

  it('reports unconfirmed — never appended — when the store offers no settled path', async () => {
    // A narrow stub cannot guarantee anything; saying "appended" here is the
    // false-success this whole change exists to remove.
    const stub = { append: vi.fn(() => 1), appendAsync: vi.fn(async () => 1) };
    setActivityEventStoreProvider(() => stub);

    expect(await emitActivityEntryOnce(warning)).toBe('unconfirmed');
    expect(stub.appendAsync).toHaveBeenCalledTimes(1);
  });
});

describe('emitActivityDetailed (PAN-6439)', () => {
  afterEach(() => {
    setActivityEventStoreProvider(null);
  });

  const detailed = { source: 'cloister', level: 'info', message: 'Agent started: agent-pan-1', issueId: 'PAN-1', triggeringEvent: 'agent.started' } as const;

  it('emits in memory one microtask later when the store can emitOnly', async () => {
    const provider = { append: vi.fn(() => 1), appendAsync: vi.fn(async () => 1), emitOnly: vi.fn() };
    setActivityEventStoreProvider(() => provider);

    emitActivityDetailed(detailed);
    expect(provider.emitOnly).not.toHaveBeenCalled();

    await Promise.resolve();
    expect(provider.emitOnly).toHaveBeenCalledTimes(1);
    expect(provider.emitOnly.mock.calls[0]?.[0]).toMatchObject({
      type: 'activity.detailed',
      payload: { source: 'cloister', message: 'Agent started: agent-pan-1', issueId: 'PAN-1', triggeringEvent: 'agent.started' },
    });
    expect(provider.append).not.toHaveBeenCalled();
    expect(provider.appendAsync).not.toHaveBeenCalled();
  });

  it('falls back to appendAsync when the store cannot emitOnly (deacon child)', async () => {
    const provider = { append: vi.fn(() => 1), appendAsync: vi.fn(async () => 1) };
    setActivityEventStoreProvider(() => provider);

    emitActivityDetailed(detailed);
    await Promise.resolve();

    expect(provider.appendAsync).toHaveBeenCalledTimes(1);
    expect(provider.append).not.toHaveBeenCalled();
  });
});

describe('portable and final-failure rows (PAN-6732)', () => {
  /** The server's append-once: a repeated idempotency key never lands. */
  let landed: Array<{ type: string; payload: Record<string, unknown> }>;
  let keys: string[];

  beforeEach(() => {
    setActivityEventStoreProvider(null);
    landed = [];
    keys = [];
    deaconClient.appendOnce.mockReset();
    deaconClient.appendOnce.mockImplementation(async (event, key: string) => {
      if (keys.includes(key)) return 'duplicate';
      keys.push(key);
      landed.push(event);
      return 'appended';
    });
    deaconClient.create.mockReset();
    deaconClient.create.mockReturnValue({ appendOnce: deaconClient.appendOnce });
  });

  afterEach(() => {
    setActivityEventStoreProvider(null);
  });

  it('sends a fresh idempotency key per call, so a second row with the same id lands', async () => {
    const row = { id: 'same-id', source: 'cloister', level: 'info', audience: 'timeline', message: 'hello' } as const;

    expect(await emitActivityEntryPortable(row)).toBe(true);
    expect(await emitActivityEntryPortable(row)).toBe(true);

    expect(landed.map((event) => event.payload['id'])).toEqual(['same-id', 'same-id']);
    expect(new Set(keys).size).toBe(2);
  });

  it('reports false when the dashboard does not take the row', async () => {
    const row = { source: 'cloister', level: 'info', audience: 'timeline', message: 'hello' } as const;
    deaconClient.appendOnce.mockResolvedValueOnce('failed');
    expect(await emitActivityEntryPortable(row)).toBe(false);
    deaconClient.appendOnce.mockRejectedValueOnce(new Error('connection refused'));
    expect(await emitActivityEntryPortable(row)).toBe(false);
  });

  it('uses the in-process store when one is wired', async () => {
    const wired = { append: vi.fn(() => 1), appendAsync: vi.fn(async () => 1) };
    setActivityEventStoreProvider(() => wired);

    expect(await emitActivityEntryPortable({ source: 'cloister', level: 'info', audience: 'timeline', message: 'hello' })).toBe(true);

    expect(wired.appendAsync).toHaveBeenCalledTimes(1);
    expect(deaconClient.create).not.toHaveBeenCalled();
  });

  it.each(['agent-start', 'complete-planning'] as const)('a %s failure and its recovery share one id', async (operation) => {
    await emitFinalFailure({ operation, issueId: 'pan-1', message: 'it gave up', details: 'why' });
    await emitFinalRecovery({ operation, issueId: 'PAN-1', message: 'it works again' });

    expect(landed.map((event) => event.payload)).toEqual([
      expect.objectContaining({ id: `final-failure:${operation}:PAN-1`, audience: 'feed', level: 'error', needsYou: true, details: 'why' }),
      expect.objectContaining({ id: `final-failure:${operation}:PAN-1`, audience: 'timeline', level: 'success' }),
    ]);
    expect(landed[1]!.payload['needsYou']).toBeUndefined();
  });
});
