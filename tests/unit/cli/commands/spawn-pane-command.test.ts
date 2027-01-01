/**
 * The command a `pan spawn` pane really runs, on both terminal backends (#4511).
 *
 * `spawn.test.ts` uses a fake backend, so it never saw that the pane ran
 * `--model opus` with no harness binary in front. These tests drive the real
 * tmux and Herdr adapters and assert the command line each one sends.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const created = vi.hoisted(() => [] as Array<{ name: string; cwd: string; command?: string; env?: Record<string, string> }>);

vi.mock('../../../../src/lib/projects.js', () => ({
  resolveProjectFromIssueSync: () => ({ projectKey: 'test', projectPath: '/tmp/proj' }),
}));
vi.mock('../../../../src/lib/issue-id.js', () => ({ resolveIssueId: (id: string) => id.toUpperCase() }));
vi.mock('../../../../src/lib/xbrief/io.js', () => ({
  readWorkspacePlanSync: () => ({ plan: { id: 'PAN-1', items: [{ id: 'item-a', title: 'A', status: 'pending' }], edges: [] } }),
}));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: (path: string) => !String(path).endsWith('shutdown.json'),
}));
vi.mock('../../../../src/lib/tmux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/tmux.js')>()),
  createSession: (name: string, cwd: string, command?: string, options?: { env?: Record<string, string> }) =>
    Effect.sync(() => { created.push({ name, cwd, command, env: options?.env }); }),
}));

import { spawnCommand, type SpawnDeps, type SpawnOptions } from '../../../../src/cli/commands/spawn.js';
import { HerdrBackend } from '../../../../src/lib/terminal-backends/herdr.js';
import { TmuxBackend } from '../../../../src/lib/terminal-backends/tmux.js';

const CWD = '/tmp/proj/workspaces/feature-pan-1/.swarm/item-a';
const BINARIES: Record<string, string> = { 'claude-code': '/opt/bin/claude', codex: '/opt/bin/codex' };

const deps: SpawnDeps = {
  createWorktree: async () => CWD,
  env: {},
  effortConfig: { roles: { worker: { effort: 'high' } }, tieredExecution: { tiers: {} } },
  isolationActive: () => false,
  boundary: () => {},
  prepareHarness: async (harness) => ({ binaryPath: BINARIES[harness]! }),
  workerSettings: async () => '{"skillOverrides":{"docx":"name-only"}}',
};

function options(harness: string, model: string): SpawnOptions {
  return { issue: 'PAN-1', item: 'item-a', model, harness };
}

interface Call { method: string; params: Record<string, unknown> }

/** A Herdr server that detects `detected` in the pane, or nothing at all. */
function herdr(detected?: string) {
  const log: Call[] = [];
  const pane = { pane_id: 'w1:p2', terminal_id: 't2', workspace_id: 'w1' };
  const api = {
    call: async (method: string, params: Record<string, unknown>) => {
      log.push({ method, params });
      if (method === 'workspace.create') return { workspace: { workspace_id: 'w1' } };
      if (method === 'workspace.list') return { workspaces: [] };
      if (method === 'tab.create') return { root_pane: pane };
      if (method === 'pane.get') return { pane: { ...pane, agent: detected } };
      return {};
    },
  };
  return { log, backend: new HerdrBackend(api as never, { detectTimeoutMs: 0 }) };
}

// A Claude Code spawn pre-trusts its cwd in ~/.claude.json (PAN-3905): never the operator's.
let tempHome: string;
let prevHome: string | undefined;
let prevOverdeckHome: string | undefined;

/** The Claude Code worker command, with its role settings file (PAN-7457). */
const claudeCommand = () => '/opt/bin/claude --model opus --effort high --no-chrome --settings '
  + join(tempHome, '.overdeck', 'launch', 'pan-1-item-a', 'role-settings.json');

beforeEach(() => {
  created.length = 0;
  tempHome = mkdtempSync(join(tmpdir(), 'pan-4511-spawn-home-'));
  prevHome = process.env.HOME;
  process.env.HOME = tempHome;
  prevOverdeckHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = join(tempHome, '.overdeck');
  writeFileSync(join(tempHome, '.claude.json'), JSON.stringify({ projects: {} }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = prevOverdeckHome;
  rmSync(tempHome, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('the command a pan spawn pane runs (#4511)', () => {
  it.each([
    ['claude-code', 'opus', claudeCommand],
    ['codex', 'gpt-6-sol', () => '/opt/bin/codex --model gpt-6-sol -c model_reasoning_effort=high'],
  ])('starts %s by its binary on tmux', async (harness, model, command) => {
    await spawnCommand(options(harness, model), { ...deps, resolveBackend: async () => new TmuxBackend() });

    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ name: 'pan-1-item-a', cwd: CWD, command: command() });
  });

  it('starts claude-code by its binary on Herdr and binds the detected agent', async () => {
    const { log, backend } = herdr('claude');

    await spawnCommand(options('claude-code', 'opus'), { ...deps, resolveBackend: async () => backend });

    expect(log.find(({ method }) => method === 'tab.create')?.params.cwd).toBe(CWD);
    expect(log.find(({ method }) => method === 'pane.send_input')?.params).toEqual({
      pane_id: 'w1:p2',
      text: claudeCommand(),
      keys: ['enter'],
    });
    expect(log.some(({ method }) => method === 'agent.rename')).toBe(true);
  });

  it('starts codex by its binary on Herdr without waiting for a detection', async () => {
    const { log, backend } = herdr();

    await spawnCommand(options('codex', 'gpt-6-sol'), { ...deps, resolveBackend: async () => backend });

    expect(log.find(({ method }) => method === 'pane.send_input')?.params).toEqual({
      pane_id: 'w1:p2',
      text: '/opt/bin/codex --model gpt-6-sol -c model_reasoning_effort=high',
      keys: ['enter'],
    });
    expect(log.some(({ method }) => method === 'pane.close')).toBe(false);
  });
});
