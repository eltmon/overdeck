/**
 * PAN-5754 WI-29: launches that go through a runtime's own spawnAgent — a Deacon crash
 * restart (service-crash.ts), a session rotation (session-rotation.ts) and the Codex runtime —
 * carry the isolation lines and never run an isolated agent with danger-full-access.
 * The real Codex runtime runs; tmux and the harness binary are mocked, and the mocked
 * tmuxCreateSession writes the rollout file Codex would, so the spawn completes.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const launches = vi.hoisted(() => [] as Array<{ session: string; command: string }>);

vi.mock('../../runtimes/tmux-cli.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  tmuxCreateSession: vi.fn(async (session: string, _cwd: string, command: string) => {
    launches.push({ session, command });
    const { mkdirSync: mkdir, writeFileSync: write } = await import('node:fs');
    const { join: joinPath } = await import('node:path');
    const { homedir: home } = await import('node:os');
    const sessions = joinPath(home(), '.overdeck', 'agents', session, 'codex-home-v2', 'sessions');
    mkdir(sessions, { recursive: true });
    write(joinPath(sessions, 'rollout-2026-12-03T00-00-00-0198a9c3-0000-7000-8000-000000000001.jsonl'), '{}\n');
  }),
  tmuxSessionExists: vi.fn(async () => false),
  tmuxKillSession: vi.fn(async () => undefined),
}));
vi.mock('../../harness-binary.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  prepareHarnessLaunch: vi.fn(async () => ({ binaryPath: '/usr/bin/codex', pathExport: 'export PATH="$PATH"' })),
}));
const runtimeFor = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('../../runtimes/index.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getRuntimeForAgent: vi.fn(() => runtimeFor.current),
}));

const { createCodexRuntime } = await import('../../runtimes/codex.js');
const { saveAgentStateSync } = await import('../../agents/agent-state.js');
const { restartAgent } = await import('../service-crash.js');
const { rotateSpecialistSession } = await import('../session-rotation.js');

let home: string;
let workspace: string;
const originalHome = process.env.OVERDECK_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-5754-runtime-'));
  workspace = mkdtempSync(join(tmpdir(), 'pan-5754-runtime-ws-'));
  process.env.OVERDECK_HOME = home;
  launches.length = 0;
  runtimeFor.current = createCodexRuntime();
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
  rmSync(join(homedir(), '.overdeck', 'agents'), { recursive: true, force: true });
});

function saveState(id: string, role: string): void {
  saveAgentStateSync({
    id, issueId: 'PAN-5754', workspace, harness: 'codex', role, model: 'gpt-5.6', status: 'running',
    startedAt: new Date().toISOString(), sessionId: '0198a9c3-0000-7000-8000-000000000001',
  } as never);
}

/** The script inside `bash -c '<script>'` (the isolation wrapper), or the command itself. */
function script(command: string): string {
  const match = /^bash -c '([\s\S]*)'$/.exec(command);
  return match ? match[1]!.replaceAll("'\\''", "'") : command;
}

function expectIsolatedLaunch(command: string, agentId: string): void {
  command = script(command);
  expect(command).toContain(`export OVERDECK_AGENT_TOKEN_FILE='${join(home, 'agent-tokens', 'agent', agentId, 'mcp-token')}'`);
  expect(command).toContain('unset OVERDECK_INTERNAL_TOKEN');
  expect(command).toContain(join(home, 'isolation', 'roots', `${agentId}.json`));
}

describe('isolation at the runtime entry points (PAN-5754 WI-29)', () => {
  it('a Deacon crash restart of an isolated work agent launches with its own token', async () => {
    saveState('agent-pan-5754', 'work');
    await restartAgent({} as never, 'agent-pan-5754');
    await expect.poll(() => launches.length, { timeout: 5_000 }).toBe(1);
    expectIsolatedLaunch(launches[0]!.command, 'agent-pan-5754');
  });

  it('a session rotation of an isolated agent launches with its own token', async () => {
    // State lookups normalize the id, so the specialist's state lives under agent-specialist-merge-agent.
    saveState('agent-specialist-merge-agent', 'ship');
    const result = await rotateSpecialistSession('merge-agent' as never);
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expectIsolatedLaunch(launches[0]!.command, 'agent-specialist-merge-agent');
  });

  it('an isolated Codex runtime spawn configured for full access writes workspace-write', async () => {
    saveState('agent-pan-5754', 'work');
    const runtime = createCodexRuntime();
    await runtime.spawnAgent({ agentId: 'agent-pan-5754', workspace, codexSandboxMode: 'danger-full-access' } as never);
    expect(script(launches[0]!.command)).toContain("-s 'workspace-write'");
    expect(launches[0]!.command).not.toContain('danger-full-access');
    const config = readFileSync(join(homedir(), '.overdeck', 'agents', 'agent-pan-5754', 'codex-home-v2', 'config.toml'), 'utf8');
    expect(config).toContain('sandbox_mode = "workspace-write"');
  });

  it('a runtime spawn with no saved state counts as a work agent (fail safe)', async () => {
    await createCodexRuntime().spawnAgent({ agentId: 'agent-pan-unknown', workspace } as never);
    expect(script(launches[0]!.command)).toContain('unset OVERDECK_INTERNAL_TOKEN');
  });

  it('a Flywheel runtime spawn keeps full access and gets no isolation lines', async () => {
    saveState('agent-flywheel', 'flywheel');
    await createCodexRuntime().spawnAgent({ agentId: 'agent-flywheel', workspace, codexSandboxMode: 'danger-full-access' } as never);
    expect(launches[0]!.command).toContain("-s 'danger-full-access'");
    expect(launches[0]!.command).not.toContain('OVERDECK_AGENT_TOKEN_FILE');
  });
});
