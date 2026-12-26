import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendAgentSnapshot } from '@overdeck/contracts';

import {
  BackendPaneCache,
  TMUX_IDLE_THRESHOLD_MS,
  _resetBackendInventoryForTests,
  INVENTORY_READ_LIMIT_MS,
  getBackendPanes,
  getBackendPanesForIssue,
  isBackendInventoryDegraded,
  listBackendPanes,
  onBackendPanesChanged,
  parseAgentSessionName,
  tmuxProbesFromPaneRows,
  type BackendPaneDelta,
  type TmuxPaneProbe,
} from '../backend-inventory.js';
import { unsupported, type TerminalBackend } from '../../../../lib/terminal-backends/types.js';

const NOW = 1_800_000_000_000;

// ─── Herdr fixture: `agent.list` + `session.snapshot` as the adapter maps it ──

const HERDR_SNAPSHOT: readonly BackendAgentSnapshot[] = [
  {
    backend: 'herdr',
    paneId: 'w1:p1',
    terminalId: 'term-w1p1',
    workspaceId: 'w1',
    state: 'working',
    tokens: { issue: 'PAN-3917', role: 'work', harness: 'claude-code', model: 'claude-opus-5' },
    cwd: '/home/op/Projects/overdeck/workspaces/feature-pan-3917',
    title: 'PAN-3917 work',
  },
  {
    backend: 'herdr',
    paneId: 'w1:p2',
    terminalId: 'term-w1p2',
    workspaceId: 'w1',
    state: 'blocked',
    tokens: { issue: 'PAN-3917', role: 'review', harness: 'codex', model: 'gpt-5.5' },
  },
  {
    backend: 'herdr',
    paneId: 'w9:p1',
    terminalId: 'term-w9p1',
    workspaceId: 'w9',
    state: 'idle',
    // An operator conversation carries no `issue` token (FR-5).
    tokens: { role: 'work', harness: 'claude-code', model: 'claude-opus-5' },
  },
];

function herdrBackend(snapshot = HERDR_SNAPSHOT): TerminalBackend {
  return {
    name: 'herdr',
    list: () => Effect.succeed(snapshot),
  } as unknown as TerminalBackend;
}

// ─── tmux fixture: the managed server's sessions and their first panes ───────

const TMUX_PROBES: readonly TmuxPaneProbe[] = [
  { session: 'agent-pan-3917', dead: false, activityMs: NOW - 1_000, cwd: '/w/feature-pan-3917' },
  { session: 'agent-pan-3917-review', dead: false, activityMs: NOW - TMUX_IDLE_THRESHOLD_MS - 1 },
  { session: 'agent-pan-3917-slot-2', dead: false, activityMs: NOW },
  { session: 'strike-pan-3844', dead: false, activityMs: NOW },
  { session: 'planning-pan-4000', dead: false, activityMs: NOW },
  { session: 'agent-min-1039-test', dead: true, activityMs: NOW - 10_000 },
  { session: 'conv-flywheel', dead: false, activityMs: NOW },
  { session: 'not-an-agent', dead: false, activityMs: NOW },
];

beforeEach(() => {
  _resetBackendInventoryForTests();
});

describe('parseAgentSessionName', () => {
  it('reads issue and role out of the managed session name', () => {
    expect(parseAgentSessionName('agent-pan-3917')).toEqual({ issue: 'PAN-3917', role: 'work' });
    expect(parseAgentSessionName('agent-pan-3917-review')).toEqual({ issue: 'PAN-3917', role: 'review' });
    expect(parseAgentSessionName('agent-pan-3917-test')).toEqual({ issue: 'PAN-3917', role: 'test' });
    expect(parseAgentSessionName('agent-pan-3917-uat')).toEqual({ issue: 'PAN-3917', role: 'uat' });
    expect(parseAgentSessionName('agent-pan-3917-slot-2')).toEqual({ issue: 'PAN-3917', role: 'worker' });
    expect(parseAgentSessionName('agent-pan-3920-worker-3')).toEqual({ issue: 'PAN-3920', role: 'worker' });
    expect(parseAgentSessionName('strike-pan-3844')).toEqual({ issue: 'PAN-3844', role: 'strike' });
    expect(parseAgentSessionName('planning-pan-4000')).toEqual({ issue: 'PAN-4000', role: 'plan' });
  });

  it('is null for an operator conversation and for anything that is not an agent session', () => {
    expect(parseAgentSessionName('conv-flywheel')).toBeNull();
    expect(parseAgentSessionName('not-an-agent')).toBeNull();
  });
});

describe('listBackendPanes — Herdr fixture', () => {
  it('folds agent snapshots into BackendPane rows, tokens and all', async () => {
    const panes = await listBackendPanes({ backend: herdrBackend(), now: () => NOW });
    expect(panes).toHaveLength(3);
    expect(panes[0]).toEqual({
      id: 'w1:p1',
      issue: 'PAN-3917',
      role: 'work',
      harness: 'claude-code',
      model: 'claude-opus-5',
      state: 'working',
      stateSince: NOW,
      terminalId: 'term-w1p1',
      workspace: '/home/op/Projects/overdeck/workspaces/feature-pan-3917',
    });
  });

  it('leaves the operator conversation without an issue token', () => {
    expect(HERDR_SNAPSHOT[2]?.tokens.issue).toBeUndefined();
  });

  it('carries the snapshot agentId onto the pane', async () => {
    // PAN-3920 W1: on Herdr the pane id is `w1:p1`, so joins to agents use agentId.
    const [first, second] = HERDR_SNAPSHOT;
    const panes = await listBackendPanes({
      backend: herdrBackend([{ ...first!, agentId: 'agent-pan-3917' }, second!]),
      now: () => NOW,
    });
    expect(panes[0]?.agentId).toBe('agent-pan-3917');
    expect(panes[1]).not.toHaveProperty('agentId');
  });

  it('gives a restored pane with no metadata no role and no agentId (PAN-5842)', async () => {
    const panes = await listBackendPanes({
      backend: herdrBackend([{ backend: 'herdr', paneId: 'w8G:p1', terminalId: 'term-w8Gp1', workspaceId: 'w8G', state: 'idle', tokens: {} }]),
      now: () => NOW,
    });
    expect(panes).toHaveLength(1);
    expect(panes[0]?.role).toBeUndefined();
    expect(panes[0]?.agentId).toBeUndefined();
    expect(panes[0]).toMatchObject({ id: 'w8G:p1', harness: 'unknown', model: 'unknown' });
  });

  // PAN-3956 D8: a Herdr host never reads tmux as a fallback inventory.
  it('serves the last-known panes and never reads tmux when the herdr adapter reports unsupported', async () => {
    const previous = new BackendPaneCache(await listBackendPanes({ backend: herdrBackend(), now: () => NOW }));
    const backend = { name: 'herdr', list: () => Effect.succeed(unsupported('no session')) } as unknown as TerminalBackend;
    const listTmuxPanes = vi.fn(async () => TMUX_PROBES);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const panes = await listBackendPanes({ backend, now: () => NOW, listTmuxPanes }, previous);
      expect(panes).toEqual(previous.list());
      expect(listTmuxPanes).not.toHaveBeenCalled();
      // One warning per failure streak, not per poll.
      await listBackendPanes({ backend, now: () => NOW, listTmuxPanes }, previous);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('no session');
    } finally {
      warn.mockRestore();
    }
  });

  it('serves the last-known panes when the herdr list() fails outright', async () => {
    const previous = new BackendPaneCache(await listBackendPanes({ backend: herdrBackend(), now: () => NOW }));
    const backend = {
      name: 'herdr',
      list: () => Effect.fail(new Error('socket refused')),
    } as unknown as TerminalBackend;
    const listTmuxPanes = vi.fn(async () => TMUX_PROBES);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const panes = await listBackendPanes({ backend, now: () => NOW, listTmuxPanes }, previous);
      expect(panes.map((pane) => pane.id)).toEqual(['w1:p1', 'w1:p2', 'w9:p1']);
      expect(listTmuxPanes).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('returns [] with no cache when the herdr adapter cannot answer', async () => {
    const backend = { name: 'herdr', list: () => Effect.succeed(unsupported('no session')) } as unknown as TerminalBackend;
    const listTmuxPanes = vi.fn(async () => TMUX_PROBES);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(listBackendPanes({ backend, now: () => NOW, listTmuxPanes })).resolves.toEqual([]);
      expect(listTmuxPanes).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('flags the inventory degraded while herdr cannot answer, and clears it on the next good read (#4098)', async () => {
    const failing = { name: 'herdr', list: () => Effect.fail(new Error('socket refused')) } as unknown as TerminalBackend;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(isBackendInventoryDegraded()).toBe(false);
      await expect(listBackendPanes({ backend: failing, now: () => NOW })).resolves.toEqual([]);
      expect(isBackendInventoryDegraded()).toBe(true);
      await listBackendPanes({ backend: herdrBackend(), now: () => NOW });
      expect(isBackendInventoryDegraded()).toBe(false);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it('reads tmux when the adapter is tmux', async () => {
    const backend = { name: 'tmux', list: () => Effect.succeed(unsupported('tmux')) } as unknown as TerminalBackend;
    const panes = await listBackendPanes({
      backend,
      now: () => NOW,
      listTmuxPanes: async () => TMUX_PROBES,
    });
    expect(panes.map((pane) => pane.id)).toContain('agent-pan-3917');
  });
});

describe('listBackendPanes — tmux fixture', () => {
  it('maps agent sessions and skips conversations and non-agent sessions', async () => {
    const panes = await listBackendPanes({
      backend: null,
      now: () => NOW,
      listTmuxPanes: async () => TMUX_PROBES,
    });
    expect(panes.map((pane) => pane.id)).toEqual([
      'agent-pan-3917',
      'agent-pan-3917-review',
      'agent-pan-3917-slot-2',
      'strike-pan-3844',
      'planning-pan-4000',
      'agent-min-1039-test',
    ]);
  });

  it('derives working, idle, and exited from pane liveness and activity', async () => {
    const panes = await listBackendPanes({
      backend: null,
      now: () => NOW,
      listTmuxPanes: async () => TMUX_PROBES,
    });
    const byId = new Map(panes.map((pane) => [pane.id, pane]));
    expect(byId.get('agent-pan-3917')?.state).toBe('working');
    expect(byId.get('agent-pan-3917-review')?.state).toBe('idle');
    expect(byId.get('agent-min-1039-test')?.state).toBe('exited');
  });

  it('reports harness and model as unknown — the tmux adapter has no metadata tokens', async () => {
    const [first] = await listBackendPanes({
      backend: null,
      now: () => NOW,
      listTmuxPanes: async () => TMUX_PROBES,
    });
    expect(first?.harness).toBe('unknown');
    expect(first?.model).toBe('unknown');
  });

  it('uses the session name as the agent id', async () => {
    const [first] = await listBackendPanes({
      backend: null,
      now: () => NOW,
      listTmuxPanes: async () => TMUX_PROBES,
    });
    expect(first?.agentId).toBe('agent-pan-3917');
  });
});

describe('tmuxProbesFromPaneRows (PAN-6174)', () => {
  it('takes the first row per session, in #{pane_dead}\\t#{pane_activity}\\t#{pane_current_path} order', () => {
    const rows = [
      'agent-pan-1-review\t0\t1700000000\t/w/a',
      'agent-pan-1-review\t1\t1\t/w/b',
    ].join('\n');
    const [probe] = tmuxProbesFromPaneRows(['agent-pan-1-review'], rows);
    expect(probe).toEqual({ session: 'agent-pan-1-review', dead: false, activityMs: 1_700_000_000_000, cwd: '/w/a' });
  });

  it('marks a session with no row dead, and every session dead when rows are empty', () => {
    const rows = 'agent-pan-1-review\t0\t1700000000\t/w/a';
    const probes = tmuxProbesFromPaneRows(['agent-pan-1-review', 'agent-pan-2'], rows);
    expect(probes).toEqual([
      { session: 'agent-pan-1-review', dead: false, activityMs: 1_700_000_000_000, cwd: '/w/a' },
      { session: 'agent-pan-2', dead: true, activityMs: null },
    ]);

    expect(tmuxProbesFromPaneRows(['agent-pan-1-review', 'agent-pan-2'], '')).toEqual([
      { session: 'agent-pan-1-review', dead: true, activityMs: null },
      { session: 'agent-pan-2', dead: true, activityMs: null },
    ]);
  });
});

describe('BackendPaneCache — events folded onto the snapshot', () => {
  it('moves a pane to a new state and stamps stateSince', () => {
    const cache = new BackendPaneCache([
      { id: 'w1:p1', issue: 'PAN-3917', role: 'work', harness: 'claude-code', model: 'm', state: 'working', stateSince: NOW },
    ]);
    cache.apply({ kind: 'agent-state', paneId: 'w1:p1', state: 'blocked' }, NOW + 5_000);
    expect(cache.get('w1:p1')).toMatchObject({ state: 'blocked', stateSince: NOW + 5_000 });
  });

  it('marks a pane exited and keeps it in the inventory', () => {
    const cache = new BackendPaneCache([
      { id: 'w1:p1', role: 'work', harness: 'h', model: 'm', state: 'working', stateSince: NOW },
    ]);
    cache.apply({ kind: 'pane-exited', paneId: 'w1:p1', code: 0 }, NOW + 1);
    expect(cache.get('w1:p1')?.state).toBe('exited');
  });

  it('applies metadata tokens to a pane created before its tokens were stamped', () => {
    const cache = new BackendPaneCache();
    cache.apply({ kind: 'pane-created', paneId: 'w2:p1', workspaceId: 'w2' }, NOW);
    cache.apply({
      kind: 'metadata',
      paneId: 'w2:p1',
      tokens: { issue: 'PAN-4000', role: 'review', harness: 'codex', model: 'gpt-5.5' },
    }, NOW);
    expect(cache.get('w2:p1')).toMatchObject({ issue: 'PAN-4000', role: 'review', harness: 'codex', model: 'gpt-5.5' });
  });

  it('gives a pane created with no metadata no role (PAN-5842)', () => {
    const cache = new BackendPaneCache();
    cache.apply({ kind: 'pane-created', paneId: 'w2:p1', workspaceId: 'w2' }, NOW);
    expect(cache.get('w2:p1')?.role).toBeUndefined();
    expect(cache.get('w2:p1')?.agentId).toBeUndefined();
  });

  it('carries agentId from metadata onto a pane created without one (PAN-4320)', () => {
    const cache = new BackendPaneCache();
    cache.apply({ kind: 'pane-created', paneId: 'wKZ:p3', workspaceId: 'wKZ', terminalId: 'term_65c8b78d3f05a5df' }, NOW);
    cache.apply({
      kind: 'metadata',
      paneId: 'wKZ:p3',
      tokens: { issue: 'PAN-4311', role: 'work', harness: 'claude-code', model: 'm' },
      agentId: 'agent-pan-4311',
    }, NOW);
    expect(cache.get('wKZ:p3')).toMatchObject({ agentId: 'agent-pan-4311', terminalId: 'term_65c8b78d3f05a5df' });
  });

  it('answers by issue', () => {
    const cache = new BackendPaneCache([
      { id: 'a', issue: 'PAN-1', role: 'work', harness: 'h', model: 'm', state: 'working' },
      { id: 'b', issue: 'PAN-2', role: 'work', harness: 'h', model: 'm', state: 'working' },
    ]);
    expect(cache.forIssue('pan-1').map((pane) => pane.id)).toEqual(['a']);
  });
});

describe('getBackendPanes — the read door', () => {
  it('serves one snapshot to concurrent callers and filters by issue', async () => {
    let reads = 0;
    const deps = {
      backend: null,
      now: () => NOW,
      listTmuxPanes: async () => { reads += 1; return TMUX_PROBES; },
    };
    const [all, forIssue] = await Promise.all([
      getBackendPanes(deps),
      getBackendPanesForIssue('PAN-3917', deps),
    ]);
    expect(reads).toBe(1);
    expect(all.length).toBeGreaterThan(0);
    expect(forIssue.map((pane) => pane.id)).toEqual([
      'agent-pan-3917',
      'agent-pan-3917-review',
      'agent-pan-3917-slot-2',
    ]);
  });
});

describe('getBackendPanes — stateSince survives a refresh', () => {
  it('keeps the timestamp a pane entered its state, so `stuck` can be reached', async () => {
    let clock = NOW;
    const deps = { backend: herdrBackend(), now: () => clock };
    const [first] = await getBackendPanes(deps);
    expect(first?.stateSince).toBe(NOW);

    clock = NOW + 6_000; // past INVENTORY_TTL_MS, so the snapshot is re-read
    const [second] = await getBackendPanes(deps);
    expect(second?.stateSince).toBe(NOW);
  });

  it('stamps a new timestamp when the pane changed state', async () => {
    let clock = NOW;
    let snapshot = HERDR_SNAPSHOT;
    const deps = { backend: { name: 'herdr', list: () => Effect.succeed(snapshot) } as unknown as TerminalBackend, now: () => clock };
    await getBackendPanes(deps);

    clock = NOW + 6_000;
    snapshot = [{ ...HERDR_SNAPSHOT[0]!, state: 'idle' }, ...HERDR_SNAPSHOT.slice(1)];
    const [second] = await getBackendPanes(deps);
    expect(second?.state).toBe('idle');
    expect(second?.stateSince).toBe(NOW + 6_000);
  });
});

describe('getBackendPanes — TTL refresh deltas compare panes shallowly (PAN-6439)', () => {
  function refreshingBackend() {
    let snapshot: readonly BackendAgentSnapshot[] = HERDR_SNAPSHOT;
    let clock = NOW;
    const deps = {
      backend: {
        name: 'herdr',
        // New objects on every read, so only a structural compare can find them equal.
        list: () => Effect.succeed(structuredClone(snapshot)),
      } as unknown as TerminalBackend,
      now: () => clock,
    };
    const deltas: BackendPaneDelta[] = [];
    onBackendPanesChanged((delta) => deltas.push(delta));
    return {
      deps,
      deltas,
      refresh(next: readonly BackendAgentSnapshot[]) {
        snapshot = next;
        clock += 6_000; // past INVENTORY_TTL_MS
        return getBackendPanes(deps);
      },
    };
  }

  it('serves the last panes to every caller of a listing that never answers, then lists again (PAN-7164)', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let list: TerminalBackend['list'] = () => Effect.succeed(HERDR_SNAPSHOT);
      let clock = NOW;
      const deps = {
        backend: { name: 'herdr', list: () => list() } as unknown as TerminalBackend,
        now: () => clock,
      };
      await getBackendPanes(deps);

      clock += 6_000; // past INVENTORY_TTL_MS
      list = () => Effect.never;
      const callers = [getBackendPanes(deps), getBackendPanes(deps)];
      await vi.advanceTimersByTimeAsync(INVENTORY_READ_LIMIT_MS);
      for (const panes of await Promise.all(callers)) expect(panes).toHaveLength(3);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('did not answer'));

      list = () => Effect.succeed(HERDR_SNAPSHOT.slice(0, 1));
      await expect(getBackendPanes(deps)).resolves.toHaveLength(1);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('publishes nothing when a refresh returns equal panes as new objects', async () => {
    const r = refreshingBackend();
    await getBackendPanes(r.deps);
    r.deltas.length = 0;

    await r.refresh(HERDR_SNAPSHOT);

    expect(r.deltas).toEqual([]);
  });

  it('publishes exactly the changed pane and the vanished pane id', async () => {
    const r = refreshingBackend();
    await getBackendPanes(r.deps);
    r.deltas.length = 0;

    await r.refresh([
      HERDR_SNAPSHOT[0]!,
      { ...HERDR_SNAPSHOT[1]!, tokens: { ...HERDR_SNAPSHOT[1]!.tokens, model: 'gpt-5.6' } },
    ]);

    expect(r.deltas).toHaveLength(1);
    expect(r.deltas[0]!.changed.map((pane) => [pane.id, pane.model])).toEqual([['w1:p2', 'gpt-5.6']]);
    expect(r.deltas[0]!.removed).toEqual(['w9:p1']);
  });
});
