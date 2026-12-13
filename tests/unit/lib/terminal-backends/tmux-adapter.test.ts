import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Effect } from 'effect';

import { inventoryCacheGeneration } from '../../../../src/lib/terminal-backends/inventory-cache.js';
import { isUnsupported } from '../../../../src/lib/terminal-backends/types.js';

/**
 * PAN-3917 FR-3 / W8. The tmux adapter wraps what Overdeck already does —
 * `createSession`, `sendKeys`, `sessionExists`, and the liveness oracle — and
 * answers `unsupported` (a value, never a throw) for what tmux cannot do.
 */

const created: Array<{ name: string; cwd: string; command?: string; env?: Record<string, string> }> = [];
const killed: string[] = [];
let aliveVerdict: { alive: boolean; paneAlive?: boolean; reason?: string } = { alive: true, paneAlive: true };
let idle = false;
let sessions: Array<{ name: string; created: Date; attached: boolean; windows: number }> = [];
let agentState: Record<string, unknown> | null = null;
const sent: Array<{ session: string; text: string; options?: { submit?: string } }> = [];
// PAN-6441: list() reads every pane in one `list-panes -a` and every process in one `ps`.
let paneListError: unknown = null;
let processSnapshot: object | null = { commByPid: new Map(), argsByPid: new Map(), childrenByPpid: new Map() };
const counts = { listAllPaneRecords: 0, readProcessTreeSnapshot: 0 };
const evaluated: Array<{ name: string; panes: unknown; snapshot: unknown }> = [];

vi.mock('../../../../src/lib/tmux.js', () => ({
  createSession: (name: string, cwd: string, command?: string, options?: { env?: Record<string, string> }) =>
    Effect.sync(() => { created.push({ name, cwd, command, env: options?.env }); }),
  killSession: (name: string) => Effect.sync(() => { killed.push(name); }),
  listAllPaneRecords: () => Effect.suspend(() => {
    counts.listAllPaneRecords += 1;
    if (paneListError !== null) return Effect.fail(paneListError);
    return Effect.succeed(sessions.map((session, index) => (
      { sessionName: session.name, panePid: 1000 + index, paneDead: false, paneDeadStatus: null }
    )));
  }),
  sendKeys: (session: string, text: string, _caller?: string, options?: { submit?: string }) =>
    Effect.sync(() => { sent.push({ session, text, options }); }),
  sessionExists: () => Effect.succeed(true),
}));

// PAN-3917 W12: the tmux adapter's inventory probes TMUX (the tmux pane verdict), not
// the host's selected backend — a Herdr host still lists its tmux sessions.
vi.mock('../../../../src/lib/agents/liveness.js', () => ({
  evaluateTmuxSessionPanes: (name: string, panes: unknown, snapshot: unknown) => {
    evaluated.push({ name, panes, snapshot });
    return aliveVerdict;
  },
  isIdle: () => idle,
}));

vi.mock('../../../../src/lib/agents/runtime-pid-probe.js', () => ({
  readProcessTreeSnapshot: async () => {
    counts.readProcessTreeSnapshot += 1;
    return processSnapshot;
  },
}));

// PAN-3917/lint:circular: tmux.ts imports the read-only leaf, not agent-state.ts.
vi.mock('../../../../src/lib/agents/agent-state-read.js', () => ({
  getAgentState: () => agentState,
}));

const { TmuxBackend, toPaneRole, tmuxTargetTokens } = await import('../../../../src/lib/terminal-backends/tmux.js');

beforeEach(() => {
  created.length = 0;
  killed.length = 0;
  sent.length = 0;
  aliveVerdict = { alive: true, paneAlive: true };
  idle = false;
  sessions = [];
  agentState = null;
  paneListError = null;
  processSnapshot = { commByPid: new Map(), argsByPid: new Map(), childrenByPpid: new Map() };
  counts.listAllPaneRecords = 0;
  counts.readProcessTreeSnapshot = 0;
  evaluated.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('tmux adapter — workspace and start', () => {
  it('uses the session-name prefix as the issue workspace', async () => {
    const workspace = await Effect.runPromise(new TmuxBackend().workspaceFor('PAN-3917', '/w'));
    expect(workspace).toEqual({ backend: 'tmux', workspaceId: 'agent-pan-3917', issueId: 'PAN-3917', cwd: '/w' });
  });

  it('creates the session with the agent id, cwd, launcher command and env', async () => {
    const backend = new TmuxBackend();
    const workspace = await Effect.runPromise(backend.workspaceFor('PAN-3917', '/w'));
    if (isUnsupported(workspace)) throw new Error('workspaceFor must be supported on tmux');

    const pane = await Effect.runPromise(backend.startAgent(workspace, {
      kind: 'claude-code',
      argv: ['bash', '/home/x/.overdeck/agents/agent-pan-3917/launcher.sh'],
      env: { OVERDECK_AGENT_ID: 'agent-pan-3917' },
      tokens: { issue: 'PAN-3917', role: 'work', harness: 'claude-code', model: 'claude-opus-5' },
      name: 'agent-pan-3917',
    }));

    expect(created[0]).toMatchObject({
      name: 'agent-pan-3917',
      cwd: '/w',
      command: 'bash /home/x/.overdeck/agents/agent-pan-3917/launcher.sh',
      env: { OVERDECK_AGENT_ID: 'agent-pan-3917' },
    });
    expect(pane).toMatchObject({
      backend: 'tmux',
      paneId: 'agent-pan-3917',
      terminalId: 'agent-pan-3917',
      agentName: 'agent-pan-3917',
    });
  });

  // Review of #3992 (L3): tmux runs the command through `sh -c`; an
  // OVERDECK_HOME with a space must not split the launcher path.
  it('quotes a launcher path that contains a space', async () => {
    const backend = new TmuxBackend();
    const workspace = await Effect.runPromise(backend.workspaceFor('PAN-3960', '/w'));
    if (isUnsupported(workspace)) throw new Error('workspaceFor must be supported on tmux');

    await Effect.runPromise(backend.startAgent(workspace, {
      kind: 'claude-code',
      argv: ['bash', "/home/x/My Overdeck/agents/planning-pan-3960/it's-launcher.sh"],
      env: {},
      tokens: { issue: 'PAN-3960', role: 'plan', harness: 'claude-code', model: 'claude-sonnet-5' },
      name: 'planning-pan-3960',
    }));

    expect(created[0]!.command).toBe("bash '/home/x/My Overdeck/agents/planning-pan-3960/it'\\''s-launcher.sh'");
  });

  it('invalidates the live-agent inventory cache on startAgent (PAN-6482)', async () => {
    const backend = new TmuxBackend();
    const workspace = await Effect.runPromise(backend.workspaceFor('PAN-6482', '/w'));
    if (isUnsupported(workspace)) throw new Error('workspaceFor must be supported on tmux');
    const before = inventoryCacheGeneration();

    await Effect.runPromise(backend.startAgent(workspace, {
      kind: 'claude-code',
      argv: ['bash', '/home/x/.overdeck/agents/agent-pan-6482/launcher.sh'],
      env: {},
      tokens: { issue: 'PAN-6482', role: 'work', harness: 'claude-code', model: 'claude-opus-5' },
      name: 'agent-pan-6482',
    }));

    expect(inventoryCacheGeneration()).toBeGreaterThan(before);
  });
});

describe('tmux adapter — states', () => {
  it('reports working, idle and exited from the liveness oracle', async () => {
    sessions = [{ name: 'agent-pan-3917', created: new Date(), attached: false, windows: 1 }];
    agentState = { issueId: 'PAN-3917', role: 'work', model: 'claude-opus-5', harness: 'claude-code' };
    const backend = new TmuxBackend();

    const working = await Effect.runPromise(backend.list());
    expect(working).toMatchObject([{ state: 'working', tokens: { issue: 'PAN-3917', role: 'work' } }]);

    idle = true;
    expect(await Effect.runPromise(backend.list())).toMatchObject([{ state: 'idle' }]);

    aliveVerdict = { alive: false, reason: 'no-session' };
    expect(await Effect.runPromise(backend.list())).toMatchObject([{ state: 'exited' }]);
  });

  it('#4109: a failed runtime probe is unknown, not exited, so the inventory keeps the agent', async () => {
    sessions = [{ name: 'agent-pan-3917', created: new Date(), attached: false, windows: 1 }];
    const backend = new TmuxBackend();

    aliveVerdict = { alive: false, reason: 'runtime-indeterminate' };
    expect(await Effect.runPromise(backend.list())).toMatchObject([{ state: 'unknown' }]);

    aliveVerdict = { alive: false, reason: 'runtime-missing' };
    expect(await Effect.runPromise(backend.list())).toMatchObject([{ state: 'exited' }]);
  });

  it('PAN-6441: reads panes and processes once each, whatever the session count', async () => {
    sessions = ['agent-pan-1', 'agent-pan-2', 'agent-pan-3', 'conv-x'].map((name) => (
      { name, created: new Date(), attached: false, windows: 1 }
    ));
    const result = await Effect.runPromise(new TmuxBackend().list());

    expect(result).toHaveLength(4);
    expect(counts).toEqual({ listAllPaneRecords: 1, readProcessTreeSnapshot: 1 });
    expect(evaluated.map((call) => call.name)).toEqual(['agent-pan-1', 'agent-pan-2', 'agent-pan-3', 'conv-x']);
    expect(evaluated[1]).toMatchObject({ panes: [{ pid: '1001', dead: false }], snapshot: processSnapshot });
  });

  it('PAN-6441: a failed ps snapshot reaches the oracle as null (unknown), never as an empty process table', async () => {
    sessions = [{ name: 'agent-pan-1', created: new Date(), attached: false, windows: 1 }];
    processSnapshot = null;
    aliveVerdict = { alive: false, reason: 'runtime-indeterminate' };

    expect(await Effect.runPromise(new TmuxBackend().list())).toMatchObject([{ state: 'unknown' }]);
    expect(evaluated[0]!.snapshot).toBeNull();
  });

  it('PAN-6441: no tmux server is an empty inventory, and no ps runs', async () => {
    paneListError = Object.assign(new Error('list-all-pane-records failed'), {
      cause: Object.assign(new Error('Command failed'), { stderr: 'no server running on /tmp/tmux-1000/overdeck\n' }),
    });
    expect(await Effect.runPromise(new TmuxBackend().list())).toEqual([]);
    expect(counts.readProcessTreeSnapshot).toBe(0);
  });

  it('PAN-6441: a running server with zero sessions (list-panes -a: "no current target") is an empty inventory', async () => {
    paneListError = Object.assign(new Error('list-all-pane-records failed'), {
      cause: Object.assign(new Error('Command failed: tmux list-panes -a'), { code: 1, stderr: 'no current target\n' }),
    });
    expect(await Effect.runPromise(new TmuxBackend().list())).toEqual([]);
  });

  it('PAN-6441: any other list-panes failure fails list(), so the inventory is unreadable, not empty', async () => {
    paneListError = Object.assign(new Error('list-all-pane-records failed'), {
      cause: Object.assign(new Error('Command failed'), { stderr: 'tmux: timed out\n' }),
    });
    const outcome = await Effect.runPromise(Effect.result(new TmuxBackend().list()));
    expect(outcome._tag).toBe('Failure');
  });

  it('maps Overdeck roles onto the pane-token roles', () => {
    expect(toPaneRole('work')).toBe('work');
    expect(toPaneRole('review')).toBe('review');
    expect(toPaneRole('ship')).toBe('uat');
    expect(toPaneRole('strike')).toBe('strike');
    expect(toPaneRole(undefined)).toBe('work');
  });

  it('derives target tokens from the agent launch metadata', () => {
    agentState = { issueId: 'PAN-3917', role: 'review', model: 'gpt-5.5', harness: 'codex' };
    expect(tmuxTargetTokens('agent-pan-3917-review')).toEqual({
      issue: 'PAN-3917',
      role: 'review',
      harness: 'codex',
      model: 'gpt-5.5',
    });
  });
});

describe('tmux adapter — unsupported operations carry a reason', () => {
  const backend = new TmuxBackend();

  it.each([
    ['wait', () => backend.wait()],
    ['observe', () => backend.observe()],
    ['control', () => backend.control()],
    ['events', () => backend.events()],
    ['reportMetadata', () => backend.reportMetadata()],
    ['resume', () => backend.resume()],
  ])('%s', async (_name, run) => {
    const result = await Effect.runPromise(run());
    expect(isUnsupported(result)).toBe(true);
    if (isUnsupported(result)) expect(result.reason.length).toBeGreaterThan(10);
  });
});

describe('tmux adapter — close', () => {
  it('kills the session behind a pane ref', async () => {
    await Effect.runPromise(new TmuxBackend().close({
      backend: 'tmux',
      workspaceId: 'agent-pan-3917',
      paneId: 'agent-pan-3917',
      terminalId: 'agent-pan-3917',
      agentName: 'agent-pan-3917',
    }));
    expect(killed).toEqual(['agent-pan-3917']);
  });

  it('invalidates the live-agent inventory cache on close (PAN-6482)', async () => {
    const before = inventoryCacheGeneration();
    await Effect.runPromise(new TmuxBackend().close({
      backend: 'tmux',
      workspaceId: 'agent-pan-6482',
      paneId: 'agent-pan-6482',
      terminalId: 'agent-pan-6482',
      agentName: 'agent-pan-6482',
    }));
    expect(inventoryCacheGeneration()).toBeGreaterThan(before);
  });
});

describe('tmux adapter — prompt submit mode (PAN-4292)', () => {
  const sender = { id: 'conv-4292' };

  it('passes submit steer through to sendKeys', async () => {
    const result = await Effect.runPromise(new TmuxBackend().prompt(
      { agentName: 'agent-pan-4292' },
      'change course',
      { messageId: 'steer-1', sender, submit: 'steer' },
    ));

    expect(result).toEqual({ delivered: true, messageId: 'steer-1' });
    expect(sent).toEqual([{ session: 'agent-pan-4292', text: 'change course', options: { submit: 'steer' } }]);
  });

  it('passes no submit mode for a default prompt', async () => {
    await Effect.runPromise(new TmuxBackend().prompt(
      { agentName: 'agent-pan-4292' },
      'queue this',
      { messageId: 'enter-1', sender },
    ));

    expect(sent[0]?.options?.submit).toBeUndefined();
  });
});
