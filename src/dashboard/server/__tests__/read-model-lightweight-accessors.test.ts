/**
 * PAN-6439 FR-1/FR-2/FR-3 — the read model's lightweight accessors read the
 * in-memory state only: no tracker refresh, no derived-map rebuild, and no
 * awaited pane read. Pane trust is reached without a heavy getSnapshot.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSnapshot, BackendPane, DomainEvent } from '@overdeck/contracts';
import type { ReadModelServiceShape } from '../read-model.js';

interface InventoryState {
  degraded: boolean;
  panes: readonly BackendPane[];
}

interface Harness {
  svc: ReadModelServiceShape;
  getIssues: ReturnType<typeof vi.fn>;
  getBackendPanes: ReturnType<typeof vi.fn>;
  inventory: InventoryState;
  readAgentSnapshots: () => Promise<ReadonlyArray<unknown>>;
  onPaneInventoryTrusted: (listener: () => void) => () => void;
}

let tmpHome: string | null = null;
let originalHome: string | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('../services/backend-inventory.js');
  vi.doUnmock('../services/issue-service-singleton.js');
  if (tmpHome) {
    process.env['OVERDECK_HOME'] = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
    tmpHome = null;
  }
});

async function buildReadModel(initial: InventoryState): Promise<Harness> {
  tmpHome = mkdtempSync(join(tmpdir(), 'pan-6439-read-model-'));
  originalHome = process.env['OVERDECK_HOME'];
  process.env['OVERDECK_HOME'] = tmpHome;
  const inventory: InventoryState = { ...initial };
  const getIssues = vi.fn(() => []);
  const getBackendPanes = vi.fn(async () => inventory.panes);
  vi.resetModules();
  vi.doMock('../services/backend-inventory.js', () => ({
    getBackendPanes,
    isBackendInventoryDegraded: () => inventory.degraded,
    onBackendPanesChanged: () => {},
    startBackendInventory: async () => {},
  }));
  vi.doMock('../services/issue-service-singleton.js', () => ({
    getSharedIssueService: () => ({
      getIssues,
      getCachedTrackerIssues: () => [],
      listDerivedStates: () => [],
      onIssuesChanged: () => {},
      onDerivedStatesChanged: () => {},
      scheduleDerivedStateRefreshForIssues: () => {},
    }),
  }));
  const { ReadModelService, ReadModelServiceLive, onPaneInventoryTrusted } = await import('../read-model.js');
  const { readAgentSnapshots } = await import('../services/agent-snapshots-access.js');
  const { AgentsResolver: AR } = await import('../../../lib/overdeck/agents.js');
  const { Layer: L } = await import('effect');
  const mockLayer = L.succeed(AR, AR.of({
    list: (_f: never) => Effect.succeed([] as never),
    get: (_id: never) => Effect.fail(new Error('not found') as never),
    isAlive: (_id: never) => Effect.succeed(false),
    getRuntime: (_id: never) => Effect.succeed(null),
    getHealthHistory: (_id: never) => Effect.succeed([]),
  }));
  const svc = await Effect.runPromise(
    Effect.provide(Effect.gen(function* () { return yield* ReadModelService; }), ReadModelServiceLive.pipe(L.provide(mockLayer))),
  );
  // Bootstrap reads issues and (while degraded) nudges the pane read; count only accessor calls.
  getIssues.mockClear();
  getBackendPanes.mockClear();
  return { svc, getIssues, getBackendPanes, inventory, readAgentSnapshots, onPaneInventoryTrusted };
}

let sequence = 0;
function event(type: string, payload: unknown): DomainEvent {
  sequence += 1;
  return { type, sequence, timestamp: `2026-12-12T00:00:${String(sequence).padStart(2, '0')}.000Z`, payload } as DomainEvent;
}

function agent(id: string, issueId: string, status: AgentSnapshot['status'] = 'running'): AgentSnapshot {
  return { id, issueId, status, role: 'work' } as AgentSnapshot;
}

function created(a: AgentSnapshot): DomainEvent {
  return event('agent.created', { agentId: a.id, agent: a });
}

describe('ReadModel lightweight accessors (PAN-6439)', () => {
  it('serves agents from memory without reading issues or panes', async () => {
    const h = await buildReadModel({ degraded: false, panes: [] });
    h.svc.applyEvent(created(agent('agent-pan-1', 'PAN-1', 'stopped')));
    h.svc.applyEvent(created(agent('agent-pan-2', 'PAN-2', 'stopped')));

    const agents = await Effect.runPromise(h.svc.getAgentSnapshots);
    expect(agents.map((a) => a.id).sort()).toEqual(['agent-pan-1', 'agent-pan-2']);
    expect(await Effect.runPromise(h.svc.getAgentById('agent-pan-1'))).toMatchObject({ id: 'agent-pan-1', issueId: 'PAN-1' });
    expect(await Effect.runPromise(h.svc.getAgentById('agent-missing'))).toBeNull();

    expect(h.getIssues).not.toHaveBeenCalled();
    expect(h.getBackendPanes).not.toHaveBeenCalled();
  });

  it('returns the same issue lookup Map until agentsById changes', async () => {
    const h = await buildReadModel({ degraded: false, panes: [] });
    h.svc.applyEvent(created(agent('Agent-PAN-1', 'PAN-1')));

    const first = await Effect.runPromise(h.svc.getAgentIssueLookup);
    const second = await Effect.runPromise(h.svc.getAgentIssueLookup);
    expect(second).toBe(first);
    expect(first.get('agent-pan-1')).toBe('pan-1');

    h.svc.applyEvent(created(agent('agent-pan-2', 'PAN-2')));
    const third = await Effect.runPromise(h.svc.getAgentIssueLookup);
    expect(third).not.toBe(first);
    expect(third.get('agent-pan-2')).toBe('pan-2');
  });

  it('serves the briefing snapshot and detailed activity newest-first', async () => {
    const h = await buildReadModel({ degraded: false, panes: [] });
    h.svc.applyEvent(created(agent('agent-pan-1', 'PAN-1', 'stopped')));
    const status = { summary: 'building the accessors' };
    h.svc.applyEvent(event('memory.status_updated', { identity: { issueId: 'PAN-1' }, status }));
    h.svc.applyEvent(event('activity.detailed', { id: 'a1', message: 'first' }));
    h.svc.applyEvent(event('activity.detailed', { id: 'a2', message: 'second' }));

    const briefing = await Effect.runPromise(h.svc.getBriefingSnapshot);
    expect(briefing.agents.map((a) => a.id)).toEqual(['agent-pan-1']);
    expect(briefing.memory.statusByIssueId['PAN-1']).toEqual(status);

    const detailed = await Effect.runPromise(h.svc.getDetailedActivity) as Array<{ id: string }>;
    expect(detailed.map((entry) => entry.id)).toEqual(['a2', 'a1']);
    expect(h.getIssues).not.toHaveBeenCalled();
  });

  it('trusts a non-degraded inventory without a snapshot: a dead running agent reads stopped', async () => {
    const h = await buildReadModel({ degraded: false, panes: [] });
    h.svc.applyEvent(created(agent('agent-pan-9', 'PAN-9', 'running')));

    const [served] = await Effect.runPromise(h.svc.getAgentSnapshots);
    expect(served?.status).toBe('stopped');
    expect((await Effect.runPromise(h.svc.getAgentById('agent-pan-9')))?.status).toBe('stopped');
    expect(h.getIssues).not.toHaveBeenCalled();
    expect(h.getBackendPanes).not.toHaveBeenCalled();
  });

  it('seeds panes the inventory read before the read model listened: a steady live agent reads running (PAN-6439 review)', async () => {
    // The listener mock never publishes, like a pane cached before registration whose state never changes.
    const steady = { id: 'w1:p7', terminalId: 'term-w1p7', agentId: 'agent-pan-7', harness: 'claude-code', model: 'm', state: 'idle' } as BackendPane;
    const h = await buildReadModel({ degraded: false, panes: [steady] });
    h.svc.applyEvent(created(agent('agent-pan-7', 'PAN-7', 'running')));
    h.svc.applyEvent(created(agent('agent-pan-8', 'PAN-8', 'running')));

    const served = await Effect.runPromise(h.svc.getAgentSnapshots);
    expect(Object.fromEntries(served.map((a) => [a.id, a.status]))).toEqual({ 'agent-pan-7': 'running', 'agent-pan-8': 'stopped' });
    expect(h.getBackendPanes).not.toHaveBeenCalled();
  });

  it('nudges a degraded inventory without awaiting it and trusts it once it recovers with no panes', async () => {
    const h = await buildReadModel({ degraded: true, panes: [] });
    h.svc.applyEvent(created(agent('agent-pan-9', 'PAN-9', 'running')));
    // The recovery read: no listener call, zero panes, inventory no longer degraded.
    h.getBackendPanes.mockImplementation(() => Promise.resolve().then(() => {
      h.inventory.degraded = false;
      return [];
    }));

    const trusted = vi.fn();
    h.onPaneInventoryTrusted(trusted);

    const [before] = await Effect.runPromise(h.svc.getAgentSnapshots);
    expect(before?.status).toBe('unknown');
    expect(h.getBackendPanes).toHaveBeenCalledTimes(1);

    // The recovery itself tells trust listeners (the briefing writer) to re-read,
    // even though an empty-to-empty read publishes no pane event.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(trusted).toHaveBeenCalledTimes(1);

    await Promise.resolve();
    const [after] = await Effect.runPromise(h.svc.getAgentSnapshots);
    expect(after?.status).toBe('stopped');
    expect(h.getIssues).not.toHaveBeenCalled();
  });

  it('feeds readAgentSnapshots from the in-memory accessor', async () => {
    const h = await buildReadModel({ degraded: false, panes: [] });
    h.svc.applyEvent(created(agent('agent-pan-1', 'PAN-1', 'stopped')));
    h.svc.applyEvent(created(agent('agent-pan-2', 'PAN-2', 'running')));

    const viaSource = await h.readAgentSnapshots();
    const viaAccessor = await Effect.runPromise(h.svc.getAgentSnapshots);
    expect(viaSource).toEqual(viaAccessor);
    expect(h.getIssues).not.toHaveBeenCalled();
    expect(h.getBackendPanes).not.toHaveBeenCalled();
  });
});
