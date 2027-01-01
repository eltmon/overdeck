/**
 * `pan spawn` against a fake terminal backend (PAN-3917 W9, AC-9).
 *
 * The adapters land with W8; this pins the contract `pan spawn` codes against:
 * the pane carries the FR-5 tokens with role `worker`, and every worker gets
 * its own item worktree unless `--shared` (PAN-4340).
 */

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AgentPaneRef,
  StartAgentSpec,
  TerminalBackend,
  WorkspaceRef,
} from '../../../../src/lib/terminal-backends/types.js';

const mocks = vi.hoisted(() => ({
  readPlan: vi.fn(),
  exists: vi.fn(() => true),
}));

vi.mock('../../../../src/lib/projects.js', () => ({
  resolveProjectFromIssueSync: () => ({ projectKey: 'test', projectPath: '/tmp/proj' }),
}));
vi.mock('../../../../src/lib/issue-id.js', () => ({ resolveIssueId: (id: string) => id.toUpperCase() }));
vi.mock('../../../../src/lib/xbrief/io.js', () => ({ readWorkspacePlanSync: mocks.readPlan }));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  // The shutdown record (PAN-5342) is absent: spawn refuses while it exists.
  existsSync: (path: string) => (String(path).endsWith('shutdown.json') ? false : mocks.exists(path)),
}));

import { VendorBoundaryError } from '../../../../src/lib/fleet/owner-restrict.js';
import { spawnCommand as runSpawn, type SpawnDeps, type SpawnOptions } from '../../../../src/cli/commands/spawn.js';

const WORKER_SETTINGS = '{"skillOverrides":{"docx":"name-only"}}';

/** Isolation off, harness binaries under /bin and fixed role settings, so no test reads the host's config or PATH. */
const spawnCommand = (options: SpawnOptions, deps: SpawnDeps): Promise<void> => runSpawn(options, {
  isolationActive: () => false,
  boundary: () => {},
  prepareHarness: async (harness) => ({ binaryPath: harness === 'codex' ? '/bin/codex' : '/bin/claude' }),
  workerSettings: async () => WORKER_SETTINGS,
  ...deps,
});

// HOME is a temp dir for every test in this file: a Claude Code worker spawn
// pre-trusts its cwd in ~/.claude.json (PAN-3905), and the only one it may
// touch is the one seeded here, never the operator's.
let tempHome: string;
let claudeJsonPath: string;
let prevHome: string | undefined;
let prevOverdeckHome: string | undefined;

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'pan-3905-spawn-home-'));
  prevHome = process.env.HOME;
  process.env.HOME = tempHome;
  prevOverdeckHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = join(tempHome, '.overdeck');
  claudeJsonPath = join(tempHome, '.claude.json');
  writeFileSync(claudeJsonPath, JSON.stringify({ projects: {} }));
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = prevOverdeckHome;
  rmSync(tempHome, { recursive: true, force: true });
});

interface Started {
  workspace: WorkspaceRef;
  spec: StartAgentSpec;
}

function fakeBackend(started: Started[]): TerminalBackend {
  const pane: AgentPaneRef = {
    backend: 'herdr',
    workspaceId: 'w1',
    paneId: 'w1:p2',
    terminalId: 'w1:p2',
    agentName: 'worker',
  };
  return {
    name: 'herdr',
    workspaceFor: (issueId: string, cwd: string) =>
      Effect.succeed({ backend: 'herdr', workspaceId: 'w1', issueId, cwd } as WorkspaceRef),
    startAgent: (workspace: WorkspaceRef, spec: StartAgentSpec) => {
      started.push({ workspace, spec });
      return Effect.succeed(pane);
    },
  } as unknown as TerminalBackend;
}

function plan(metadata?: Record<string, unknown>) {
  return { plan: { id: 'PAN-1', items: [{ id: 'item-a', title: 'A', status: 'pending', metadata }], edges: [] } };
}

/** The role flags of the `item-a` worker (PAN-7457). */
const roleArgs = () => ['--no-chrome', '--settings', join(tempHome, '.overdeck', 'launch', 'pan-1-item-a', 'role-settings.json')];

const itemWorktree = vi.fn(async (workspacePath: string, itemId: string) => `${workspacePath}/.swarm/${itemId}`);

describe('pan spawn', () => {
  let started: Started[];
  let printed: string[];

  beforeEach(() => {
    started = [];
    printed = [];
    vi.clearAllMocks();
    mocks.exists.mockReturnValue(true);
    mocks.readPlan.mockReturnValue(plan());
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { printed.push(String(line)); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('starts a worker for an item with no files_scope in its own item worktree and prints the pane id', async () => {
    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'opus', harness: 'claude-code' },
      { resolveBackend: async () => fakeBackend(started), createWorktree: itemWorktree },
    );

    expect(itemWorktree).toHaveBeenCalledWith('/tmp/proj/workspaces/feature-pan-1', 'item-a');
    expect(started).toHaveLength(1);
    expect(started[0].workspace.issueId).toBe('PAN-1');
    expect(started[0].workspace.cwd).toBe('/tmp/proj/workspaces/feature-pan-1');
    expect(started[0].spec.cwd).toBe('/tmp/proj/workspaces/feature-pan-1/.swarm/item-a');
    expect(printed).toEqual(['w1:p2']);
  });

  it.each([
    ['while one agent alone writes at a vendor, because its pane has no boundary', new VendorBoundaryError('vendor-boundary', 'One agent alone writes at GitHub.'), 'pan worker run'],
    ['when it cannot check that, and says so', new Error('unable to open database file'), 'Could not check whether a vendor has one writer'],
  ])('starts nothing %s (PAN-8213)', async (_when, refusal, said) => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const boundary = vi.fn(() => { throw refusal; });
    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'opus', harness: 'claude-code' },
      { resolveBackend: async () => fakeBackend(started), createWorktree: itemWorktree, boundary },
    );
    expect(boundary).toHaveBeenCalledWith('claude-code', false);
    expect(exit).toHaveBeenCalledWith(1);
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain(said);
    expect(itemWorktree).not.toHaveBeenCalled();
    expect(started).toHaveLength(0);
    exit.mockRestore();
  });

  it('prints the conflicts of its item on stderr before it creates the worktree, and only those (PAN-7864)', async () => {
    const START = 'start one job per event';
    const items = [
      { id: 'handler', metadata: { owns: [START] } },
      { id: 'queue', metadata: { owns: [START] } },
      { id: 'audit', metadata: { reviews: ['send the invoice'] } },
      { id: 'item-a', metadata: {} },
    ].map((entry) => ({ title: entry.id, status: 'pending', ...entry }));
    mocks.readPlan.mockReturnValue({ plan: { id: 'PAN-1', items, edges: [] } });
    const errors = () => vi.mocked(console.error).mock.calls.flat().join('\n');
    let before = '';
    const spawn = (item: string) => spawnCommand(
      { issue: 'PAN-1', item, model: 'opus', harness: 'claude-code' },
      {
        resolveBackend: async () => fakeBackend(started),
        createWorktree: async (workspacePath, itemId) => { before = errors(); return itemWorktree(workspacePath, itemId); },
      },
    );

    await spawn('handler');
    expect(before).toContain('Ownership and interface conflicts in the plan of PAN-1:');
    expect(before).toContain(`Items handler and queue own "${START}"`);
    expect(before).not.toContain('audit');
    expect(started).toHaveLength(1);
    expect(printed).toEqual(['w1:p2']);

    vi.mocked(console.error).mockClear();
    await spawn('item-a');
    expect(errors()).toBe('');
    expect(started).toHaveLength(2);
  });

  it('stamps the FR-5 metadata tokens with role worker', async () => {
    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'sonnet', harness: 'codex' },
      { resolveBackend: async () => fakeBackend(started), createWorktree: itemWorktree },
    );

    expect(started[0].spec.tokens).toEqual({
      issue: 'PAN-1',
      role: 'worker',
      harness: 'codex',
      model: 'sonnet',
    });
    expect(started[0].spec.kind).toBe('codex');
  });

  it('stamps OVERDECK_CLAIM_ID with the pane agent name (PAN-4339 FR-7)', async () => {
    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'opus', harness: 'claude-code' },
      { resolveBackend: async () => fakeBackend(started), createWorktree: itemWorktree },
    );

    expect(started[0].spec.name).toBe('pan-1-item-a');
    expect(started[0].spec.env?.OVERDECK_CLAIM_ID).toBe('pan-1-item-a');
    expect(started[0].spec.env?.OVERDECK_CLAIM_ID).toBe(started[0].spec.name);
    expect(started[0].spec.env?.OVERDECK_ISSUE_ID).toBe('PAN-1');
    expect(started[0].spec.env?.OVERDECK_ITEM_ID).toBe('item-a');
    expect(started[0].spec.env).not.toHaveProperty('OVERDECK_AGENT_ID');
  });

  it('starts a Claude Code item worker without the advisor (PAN-7479)', async () => {
    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'opus', harness: 'claude-code' },
      { resolveBackend: async () => fakeBackend(started), createWorktree: itemWorktree, env: {} },
    );

    expect(started[0].spec.env?.CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe('1');
  });

  it('passes the worker settings to Claude Code in a mode 0600 file (PAN-7457)', async () => {
    const workerSettings = vi.fn(async () => WORKER_SETTINGS);
    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'opus', harness: 'claude-code' },
      { resolveBackend: async () => fakeBackend(started), createWorktree: itemWorktree, workerSettings },
    );

    expect(workerSettings).toHaveBeenCalledWith({ cwd: '/tmp/proj/workspaces/feature-pan-1/.swarm/item-a', issueId: 'PAN-1' });
    expect(started[0].spec.argv?.slice(-3)).toEqual(roleArgs());
    const file = roleArgs()[2]!;
    expect(readFileSync(file, 'utf-8')).toBe(WORKER_SETTINGS);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('starts the worker without --settings when they cannot be resolved (PAN-7457)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'opus', harness: 'claude-code' },
      {
        resolveBackend: async () => fakeBackend(started),
        createWorktree: itemWorktree,
        workerSettings: async () => { throw new Error('no catalog'); },
      },
    );

    expect(started[0].spec.argv).toContain('--no-chrome');
    expect(started[0].spec.argv).not.toContain('--settings');
    expect(warn.mock.calls.flat().join('\n')).toContain('no catalog');
    warn.mockRestore();
  });

  it('gives an item with a files_scope its own worktree under .swarm/', async () => {
    mocks.readPlan.mockReturnValue(plan({ files_scope: ['src/lib/**'] }));
    const createWorktree = vi.fn(async (workspacePath: string, itemId: string) => `${workspacePath}/.swarm/${itemId}`);

    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'opus' },
      { resolveBackend: async () => fakeBackend(started), createWorktree },
    );

    expect(createWorktree).toHaveBeenCalledWith('/tmp/proj/workspaces/feature-pan-1', 'item-a');
    expect(started[0].spec.cwd).toBe('/tmp/proj/workspaces/feature-pan-1/.swarm/item-a');
  });

  it('runs a --shared worker in the issue workspace without creating a worktree', async () => {
    mocks.readPlan.mockReturnValue(plan({ files_scope: ['src/lib/**'] }));

    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'opus', shared: true },
      { resolveBackend: async () => fakeBackend(started), createWorktree: itemWorktree, env: {} },
    );

    expect(itemWorktree).not.toHaveBeenCalled();
    expect(started[0].spec.cwd).toBe('/tmp/proj/workspaces/feature-pan-1');
  });

  it('refuses --shared from a pan spawn worker pane', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'opus', shared: true },
      {
        resolveBackend: async () => fakeBackend(started),
        createWorktree: itemWorktree,
        env: { OVERDECK_ITEM_ID: 'other-item' },
      },
    );

    expect(exit).toHaveBeenCalledWith(1);
    expect(started).toHaveLength(0);
    expect(itemWorktree).not.toHaveBeenCalled();
    exit.mockRestore();
  });

  // PAN-4256: pan spawn resolves effort and appends the harness-specific flag.
  it('appends --effort for an explicit value on claude-code', async () => {
    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'opus', harness: 'claude-code', effort: 'medium' },
      { resolveBackend: async () => fakeBackend(started), createWorktree: itemWorktree },
    );

    expect(started[0].spec.argv).toEqual(['/bin/claude', '--model', 'opus', '--effort', 'medium', ...roleArgs()]);
  });

  it('falls back to item metadata.effort when no flag is given', async () => {
    mocks.readPlan.mockReturnValue(plan({ effort: 'low' }));

    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'opus', harness: 'claude-code' },
      { resolveBackend: async () => fakeBackend(started), createWorktree: itemWorktree },
    );

    expect(started[0].spec.argv).toEqual(['/bin/claude', '--model', 'opus', '--effort', 'low', ...roleArgs()]);
  });

  it('falls back to roles.worker.effort when neither flag nor item metadata is set', async () => {
    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'opus', harness: 'claude-code' },
      {
        resolveBackend: async () => fakeBackend(started),
        createWorktree: itemWorktree,
        effortConfig: { roles: { worker: { effort: 'medium' } }, tieredExecution: { tiers: {} } },
      },
    );

    expect(started[0].spec.argv).toEqual(['/bin/claude', '--model', 'opus', '--effort', 'medium', ...roleArgs()]);
  });

  it('maps effort to -c model_reasoning_effort=<level> on codex', async () => {
    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'sonnet', harness: 'codex', effort: 'high' },
      { resolveBackend: async () => fakeBackend(started), createWorktree: itemWorktree },
    );

    expect(started[0].spec.argv).toEqual(['/bin/codex', '--model', 'sonnet', '-c', 'model_reasoning_effort=high']);
  });

  it('exits 1 on an invalid --effort before creating a worktree or starting the agent', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'opus', harness: 'claude-code', effort: 'ultra' },
      { resolveBackend: async () => fakeBackend(started), createWorktree: itemWorktree },
    );

    expect(exit).toHaveBeenCalledWith(1);
    expect(itemWorktree).not.toHaveBeenCalled();
    expect(started).toHaveLength(0);
    exit.mockRestore();
  });

  // #4511: each refusal comes before a worktree or a pane exists.
  it.each([
    ['a harness it cannot launch directly, naming the supported ones', 'kimi-code', {}, /'kimi-code'.*claude-code, codex/],
    ['while agent isolation is on, naming pan worker run', 'claude-code', { isolationActive: () => true }, /pan worker run/],
    ['a harness whose binary is missing', 'codex', { prepareHarness: async () => { throw new Error('codex was not found'); } }, /codex was not found/],
  ] as Array<[string, string, SpawnDeps, RegExp]>)('refuses %s', async (_case, harness, deps, message) => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'opus', harness },
      { resolveBackend: async () => fakeBackend(started), createWorktree: itemWorktree, ...deps },
    );

    expect(exit).toHaveBeenCalledWith(1);
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toMatch(message);
    expect(itemWorktree).not.toHaveBeenCalled();
    expect(started).toHaveLength(0);
    exit.mockRestore();
  });

  it('refuses an item that is not in the issue xBRIEF', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    mocks.readPlan.mockReturnValue(plan());

    await spawnCommand(
      { issue: 'PAN-1', item: 'nope', model: 'opus' },
      { resolveBackend: async () => fakeBackend(started), createWorktree: itemWorktree },
    );

    expect(started).toHaveLength(0);
    expect(exit).toHaveBeenCalledWith(1);
    exit.mockRestore();
  });
});

describe('pan spawn pre-trusts the worker cwd (PAN-3905)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.exists.mockReturnValue(true);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('trusts the item worktree before starting a Claude Code worker in it', async () => {
    mocks.readPlan.mockReturnValue(plan({ files_scope: ['src/lib/**'] }));
    const itemCwd = '/tmp/proj/workspaces/feature-pan-1/.swarm/item-a';
    const started: Started[] = [];
    let trustedAtStart: boolean | undefined;
    const backend = fakeBackend(started);
    const startAgent = backend.startAgent.bind(backend);
    backend.startAgent = (workspace, spec) => {
      trustedAtStart = JSON.parse(readFileSync(claudeJsonPath, 'utf-8')).projects[itemCwd]?.hasTrustDialogAccepted;
      return startAgent(workspace, spec);
    };

    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'opus' },
      { resolveBackend: async () => backend, createWorktree: async () => itemCwd },
    );

    expect(started[0].spec.cwd).toBe(itemCwd);
    expect(trustedAtStart).toBe(true);
  });

  it('leaves ~/.claude.json alone for a worker on another harness', async () => {
    await spawnCommand(
      { issue: 'PAN-1', item: 'item-a', model: 'sonnet', harness: 'codex' },
      { resolveBackend: async () => fakeBackend([]), createWorktree: itemWorktree },
    );

    expect(readFileSync(claudeJsonPath, 'utf-8')).toBe(JSON.stringify({ projects: {} }));
  });
});
