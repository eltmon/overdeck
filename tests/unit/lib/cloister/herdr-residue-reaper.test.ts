import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../../src/lib/overdeck/control-settings.js', () => ({ isDeaconGloballyPaused: vi.fn(() => false) }));
vi.mock('../../../../src/lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn() }));
vi.mock('../../../../src/lib/persistent-logger.js', () => ({ logDeaconEvent: vi.fn() }));

import {
  _resetHerdrResidueSightingsForTests,
  RESTORED_CONFIRM_DELAY_MS,
  reapHerdrResiduePanes,
  selectHerdrResiduePanes,
  type HerdrResidueReapDeps,
  type ResiduePaneView,
} from '../../../../src/lib/cloister/herdr-residue-reaper.js';
import { emitActivityEntry } from '../../../../src/lib/activity-logger.js';
import { logDeaconEvent } from '../../../../src/lib/persistent-logger.js';
import type { HerdrApiClient } from '../../../../src/lib/terminal-backends/herdr-api.js';

/**
 * PAN-4582 W6. A residue pane (no `agentId` token, never detected, process
 * exited) is closed only on its SECOND sighting across sweeps, and the last
 * pane of a workspace whose every pane is residue is never closed (it is the
 * workspace's root shell).
 */

interface Call { method: string; params: Record<string, unknown> }

function fakeApi(handler: (call: Call) => unknown, log: Call[] = []) {
  return {
    log,
    api: {
      call: async (method: string, params: Record<string, unknown>) => {
        log.push({ method, params });
        const result = handler({ method, params });
        if (result instanceof Error) throw result;
        return result ?? {};
      },
    } as unknown as HerdrApiClient,
  };
}

function view(partial: Partial<ResiduePaneView> & Pick<ResiduePaneView, 'paneId' | 'workspaceId'>): ResiduePaneView {
  return {
    terminalId: `${partial.paneId}-term`,
    hasAgentId: false,
    detected: false,
    process: 'exited',
    bare: false,
    restored: null,
    hasChildren: null,
    ...partial,
  };
}

describe('selectHerdrResiduePanes', () => {
  it('ignores panes outside an owned workspace', () => {
    const result = selectHerdrResiduePanes({
      ownedWorkspaceIds: new Set(['w1']),
      panes: [view({ paneId: 'p1', workspaceId: 'w2' })],
      previous: new Set(),
    });
    expect(result.close).toEqual([]);
    expect(result.sighted.size).toBe(0);
  });

  it('sights a candidate on the first sweep and closes it on the second', () => {
    const panes = [
      view({ paneId: 'agent', workspaceId: 'w1', hasAgentId: true, process: 'running' }),
      view({ paneId: 'shell', workspaceId: 'w1' }),
    ];
    const first = selectHerdrResiduePanes({ ownedWorkspaceIds: new Set(['w1']), panes, previous: new Set() });
    expect(first.close).toEqual([]);
    expect([...first.sighted]).toEqual(['shell|shell-term']);

    const second = selectHerdrResiduePanes({ ownedWorkspaceIds: new Set(['w1']), panes, previous: first.sighted });
    expect(second.close.map((p) => p.paneId)).toEqual(['shell']);
  });

  it('never selects a pane with an agentId token, a detected agent, or non-exited liveness', () => {
    const panes = [
      view({ paneId: 'p1', workspaceId: 'w1', hasAgentId: true }),
      view({ paneId: 'p2', workspaceId: 'w1', detected: true }),
      view({ paneId: 'p3', workspaceId: 'w1', process: 'running' }),
      view({ paneId: 'p4', workspaceId: 'w1', process: 'indeterminate' }),
    ];
    const previous = new Set(panes.map((p) => `${p.paneId}|${p.terminalId}`));
    const result = selectHerdrResiduePanes({ ownedWorkspaceIds: new Set(['w1']), panes, previous });
    expect(result.close).toEqual([]);
  });

  it('keeps exactly one pane when every pane in the workspace is residue', () => {
    const panes = [
      view({ paneId: 'first', workspaceId: 'w1' }),
      view({ paneId: 'second', workspaceId: 'w1' }),
    ];
    const first = selectHerdrResiduePanes({ ownedWorkspaceIds: new Set(['w1']), panes, previous: new Set() });
    expect([...first.sighted]).toEqual(['second|second-term']);

    const second = selectHerdrResiduePanes({ ownedWorkspaceIds: new Set(['w1']), panes, previous: first.sighted });
    expect(second.close.map((p) => p.paneId)).toEqual(['second']);
  });

  it('keeps the non-restored pane when an owned workspace is all residue and mixes restored and later shells (PAN-5842)', () => {
    const panes = [
      view({ paneId: 'restored', workspaceId: 'w1', bare: true, restored: true, hasChildren: false }),
      view({ paneId: 'later', workspaceId: 'w1', bare: true, restored: false, hasChildren: false }),
    ];
    const first = selectHerdrResiduePanes({ ownedWorkspaceIds: new Set(['w1']), panes, previous: new Set() });
    expect([...first.sighted]).toEqual(['restored|restored-term']);

    const second = selectHerdrResiduePanes({ ownedWorkspaceIds: new Set(['w1']), panes, previous: first.sighted });
    expect(second.close.map((p) => p.paneId)).toEqual(['restored']);
  });

  it('closes every restored bare pane of a token-less workspace, its last pane included (PAN-5842)', () => {
    const panes = [view({ paneId: 'only', workspaceId: 'w9', bare: true, restored: true, hasChildren: false })];
    const previous = new Set(['only|only-term']);
    const result = selectHerdrResiduePanes({ ownedWorkspaceIds: new Set(), panes, previous });
    expect(result.close.map((p) => p.paneId)).toEqual(['only']);
  });

  it('skips a non-restored owned-workspace residue pane whose shell has a child process (PAN-5842)', () => {
    const panes = [
      view({ paneId: 'agent', workspaceId: 'w1', hasAgentId: true, process: 'running' }),
      view({ paneId: 'busy', workspaceId: 'w1', hasChildren: true }),
    ];
    const previous = new Set(panes.map((p) => `${p.paneId}|${p.terminalId}`));
    const result = selectHerdrResiduePanes({ ownedWorkspaceIds: new Set(['w1']), panes, previous });
    expect(result.close).toEqual([]);
    expect(result.sighted.size).toBe(0);
  });

  it('treats a pane_id reused with a different terminal_id as a first sighting', () => {
    const previous = new Set(['p1|term-old']);
    const result = selectHerdrResiduePanes({
      ownedWorkspaceIds: new Set(['w1']),
      panes: [
        view({ paneId: 'other', workspaceId: 'w1', hasAgentId: true, process: 'running' }),
        view({ paneId: 'p1', workspaceId: 'w1', terminalId: 'term-new' }),
      ],
      previous,
    });
    expect(result.close).toEqual([]);
    expect([...result.sighted]).toEqual(['p1|term-new']);
  });
});

describe('reapHerdrResiduePanes', () => {
  beforeEach(() => {
    _resetHerdrResidueSightingsForTests();
    vi.clearAllMocks();
  });

  function snapshotFor(panes: Array<{ pane_id: string; workspace_id: string; agent?: string | null; tokens?: Record<string, string> }>) {
    return ({ method }: Call) => {
      if (method === 'workspace.list') {
        return { workspaces: [{ workspace_id: 'w1', tokens: { issue: 'PAN-1' } }, { workspace_id: 'w2' }] };
      }
      if (method === 'session.snapshot') {
        return { snapshot: { panes } };
      }
      return {};
    };
  }

  it('closes a residue pane only on its second sighting (ac1)', async () => {
    const panes = [
      { pane_id: 'wE:p1', workspace_id: 'w1', tokens: { agentId: 'agent-pan-1' } },
      { pane_id: 'wE:p2', workspace_id: 'w1', terminal_id: 'term_2' },
    ];
    const processLiveness = vi.fn(async (paneId: string) => (paneId === 'wE:p2' ? 'exited' as const : 'running' as const));

    const { api: api1, log: log1 } = fakeApi(snapshotFor(panes));
    const firstActions = await reapHerdrResiduePanes({ isPaused: () => false, herdrApi: async () => api1, processLiveness });
    expect(firstActions).toEqual([]);
    expect(log1.some((call) => call.method === 'pane.close')).toBe(false);
    // Only the non-agentId pane is probed.
    expect(processLiveness).toHaveBeenCalledTimes(1);
    expect(processLiveness).toHaveBeenCalledWith('wE:p2', api1);

    const { api: api2, log: log2 } = fakeApi(snapshotFor(panes));
    const secondActions = await reapHerdrResiduePanes({ isPaused: () => false, herdrApi: async () => api2, processLiveness });
    expect(secondActions).toEqual(['closed idle shell pane wE:p2 in workspace w1']);
    expect(log2.find((call) => call.method === 'pane.close')?.params).toEqual({ pane_id: 'wE:p2' });
    expect(emitActivityEntry).toHaveBeenCalledWith({
      source: 'cloister',
      level: 'warn',
      audience: 'diagnostic',
      message: 'Deacon closed 1 idle Herdr shell pane(s)',
    });
    expect(logDeaconEvent).toHaveBeenCalledTimes(1);
  });

  it('never closes a pane in a workspace without an issue token (ac2)', async () => {
    const panes = [{ pane_id: 'w2:p1', workspace_id: 'w2' }];
    const processLiveness = vi.fn(async () => 'exited' as const);
    // PAN-5842: a bare pane is probed in any workspace; one opened after the restore stays.
    const readOrigin = vi.fn(async () => ({ restored: false, hasChildren: false }));

    for (let sweep = 0; sweep < 2; sweep++) {
      const { api, log } = fakeApi(snapshotFor(panes));
      const actions = await reapHerdrResiduePanes({ isPaused: () => false, herdrApi: async () => api, processLiveness, readOrigin });
      expect(actions).toEqual([]);
      expect(log.some((call) => call.method === 'pane.close')).toBe(false);
    }
  });

  it('keeps exactly one pane unclosed when a whole owned workspace is residue (ac3)', async () => {
    const panes = [
      { pane_id: 'wE:root', workspace_id: 'w1' },
      { pane_id: 'wE:shell', workspace_id: 'w1', terminal_id: 'term_shell' },
    ];
    const processLiveness = vi.fn(async () => 'exited' as const);

    const closedPaneIds = new Set<string>();
    for (let sweep = 0; sweep < 2; sweep++) {
      const { api } = fakeApi((call) => {
        if (call.method === 'pane.close') closedPaneIds.add(call.params.pane_id as string);
        return snapshotFor(panes)(call);
      });
      await reapHerdrResiduePanes({ isPaused: () => false, herdrApi: async () => api, processLiveness });
    }

    expect(closedPaneIds).toEqual(new Set(['wE:shell']));
  });

  it('returns [] and makes zero Herdr calls when paused (ac4)', async () => {
    const herdrApi = vi.fn(async () => { throw new Error('must not be called'); });
    const actions = await reapHerdrResiduePanes({ isPaused: () => true, herdrApi });
    expect(actions).toEqual([]);
    expect(herdrApi).not.toHaveBeenCalled();
  });

  it('returns [] and makes zero Herdr calls when herdrApi resolves null (ac4)', async () => {
    const actions = await reapHerdrResiduePanes({ isPaused: () => false, herdrApi: async () => null });
    expect(actions).toEqual([]);
  });

  it('returns [] and keeps the previous sighting set when a Herdr call throws', async () => {
    const panes = [
      { pane_id: 'wE:p1', workspace_id: 'w1', tokens: { agentId: 'agent-pan-1' } },
      { pane_id: 'wE:p2', workspace_id: 'w1' },
    ];
    const processLiveness = vi.fn(async () => 'exited' as const);

    const { api: api1 } = fakeApi(snapshotFor(panes));
    await reapHerdrResiduePanes({ isPaused: () => false, herdrApi: async () => api1, processLiveness });

    const { api: api2 } = fakeApi(() => new Error('herdr socket down'));
    const failedActions = await reapHerdrResiduePanes({ isPaused: () => false, herdrApi: async () => api2, processLiveness });
    expect(failedActions).toEqual([]);

    const { api: api3, log: log3 } = fakeApi(snapshotFor(panes));
    const thirdActions = await reapHerdrResiduePanes({ isPaused: () => false, herdrApi: async () => api3, processLiveness });
    expect(thirdActions).toEqual(['closed idle shell pane wE:p2 in workspace w1']);
    expect(log3.find((call) => call.method === 'pane.close')?.params).toEqual({ pane_id: 'wE:p2' });
  });

  async function sweepTwice(
    panes: Parameters<typeof snapshotFor>[0],
    deps: Pick<HerdrResidueReapDeps, 'processLiveness' | 'readOrigin'>,
  ): Promise<{ closed: string[]; actions: string[] }> {
    const closed: string[] = [];
    const actions: string[] = [];
    for (let sweep = 0; sweep < 2; sweep++) {
      const { api } = fakeApi((call) => {
        if (call.method === 'pane.close') closed.push(call.params.pane_id as string);
        return snapshotFor(panes)(call);
      });
      actions.push(...await reapHerdrResiduePanes({ isPaused: () => false, herdrApi: async () => api, ...deps }));
    }
    return { closed, actions };
  }

  it('of two restored panes, the one with a child process survives and the bare shell is closed (PAN-5842)', async () => {
    const panes = [
      { pane_id: 'w2:busy', workspace_id: 'w2' },
      { pane_id: 'w2:dead', workspace_id: 'w2' },
    ];
    const readOrigin = vi.fn(async (paneId: string) => ({ restored: true, hasChildren: paneId === 'w2:busy' }));

    const { closed } = await sweepTwice(panes, { processLiveness: async () => 'exited', readOrigin });

    expect(closed).toEqual(['w2:dead']);
  });

  it('closes the only pane of a restored workspace with no issue token on the second sighting (PAN-5842)', async () => {
    const panes = [{ pane_id: 'w8G:p1', workspace_id: 'w2' }];
    const readOrigin = vi.fn(async () => ({ restored: true, hasChildren: false }));

    const { closed, actions } = await sweepTwice(panes, { processLiveness: async () => 'exited', readOrigin });

    expect(closed).toEqual(['w8G:p1']);
    expect(actions).toEqual(['closed restored shell pane w8G:p1 in workspace w2']);
  });

  it('never closes a restored pane whose origin probe answered null (PAN-5842)', async () => {
    const panes = [{ pane_id: 'w2:p1', workspace_id: 'w2' }];
    const readOrigin = vi.fn(async () => ({ restored: null, hasChildren: null }));

    const { closed } = await sweepTwice(panes, { processLiveness: async () => 'exited', readOrigin });

    expect(readOrigin).toHaveBeenCalledTimes(2);
    expect(closed).toEqual([]);
  });

  it('never closes a pane carrying only companion tokens, or a Herdr-detected agent (PAN-5842)', async () => {
    const panes = [
      { pane_id: 'w2:companion', workspace_id: 'w2', tokens: { companion: 'PAN-1', companionGeneration: '3' } },
      { pane_id: 'w2:detected', workspace_id: 'w2', agent: 'claude' },
    ];
    const processLiveness = vi.fn(async () => 'exited' as const);
    const readOrigin = vi.fn(async () => ({ restored: true, hasChildren: false }));

    const { closed } = await sweepTwice(panes, { processLiveness, readOrigin });

    expect(closed).toEqual([]);
    expect(processLiveness).not.toHaveBeenCalled();
    expect(readOrigin).not.toHaveBeenCalled();
  });
});

describe('reapHerdrResiduePanes confirm sweep (PAN-5842)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    _resetHerdrResidueSightingsForTests();
    vi.clearAllMocks();
  });

  afterEach(() => {
    _resetHerdrResidueSightingsForTests();
    vi.useRealTimers();
  });

  const restoredPane = [{ pane_id: 'w8G:p1', workspace_id: 'w2' }];

  function herdr(panes: Array<{ pane_id: string; workspace_id: string }>, closeFails = false) {
    const closed: string[] = [];
    const { api } = fakeApi((call) => {
      if (call.method === 'workspace.list') return { workspaces: [{ workspace_id: 'w2' }] };
      if (call.method === 'session.snapshot') return { snapshot: { panes } };
      if (call.method === 'pane.close') {
        closed.push(call.params.pane_id as string);
        if (closeFails) return new Error('pane.close failed');
      }
      return {};
    });
    return { api, closed };
  }

  const exited = async () => 'exited' as const;
  const restored = async () => ({ restored: true, hasChildren: false });

  it('runs one confirm sweep 60 s after it sights a restored pane and closes it then', async () => {
    const { api, closed } = herdr(restoredPane);
    const deps = { isPaused: () => false, herdrApi: async () => api, processLiveness: exited, readOrigin: restored };

    expect(await reapHerdrResiduePanes(deps)).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(RESTORED_CONFIRM_DELAY_MS - 1);
    expect(closed).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(closed).toEqual(['w8G:p1']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('schedules no confirm sweep when nothing restored was sighted', async () => {
    const { api } = herdr(restoredPane);
    const notRestored = async () => ({ restored: false, hasChildren: false });

    await reapHerdrResiduePanes({ isPaused: () => false, herdrApi: async () => api, processLiveness: exited, readOrigin: notRestored });

    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns [] and makes no Herdr call while another sweep is in flight', async () => {
    const { api } = herdr(restoredPane);
    let release: (value: HerdrApiClient) => void = () => {};
    const herdrApi = vi.fn(() => new Promise<HerdrApiClient>((resolve) => { release = resolve; }));
    const deps = { isPaused: () => false, herdrApi, processLiveness: exited, readOrigin: restored };

    const first = reapHerdrResiduePanes(deps);
    expect(await reapHerdrResiduePanes(deps)).toEqual([]);
    expect(herdrApi).toHaveBeenCalledTimes(1);

    release(api);
    await first;
  });

  it('does not re-arm the confirm timer when a restored pane\'s close keeps failing', async () => {
    const { api, closed } = herdr(restoredPane, true);
    const deps = { isPaused: () => false, herdrApi: async () => api, processLiveness: exited, readOrigin: restored };

    await reapHerdrResiduePanes(deps);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(RESTORED_CONFIRM_DELAY_MS);
    expect(closed).toEqual(['w8G:p1']);
    expect(vi.getTimerCount()).toBe(0);
  });
});
