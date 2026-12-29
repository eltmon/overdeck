import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { readdir as readdirAsync } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmuxMocks = vi.hoisted(() => ({
  tmuxCreateSession: vi.fn(),
  tmuxKillSession: vi.fn(),
  tmuxSessionExists: vi.fn(),
}));

vi.mock('../tmux-cli.js', () => ({
  tmuxCreateSession: tmuxMocks.tmuxCreateSession,
  tmuxKillSession: tmuxMocks.tmuxKillSession,
  tmuxSessionExists: tmuxMocks.tmuxSessionExists,
}));

const livenessMocks = vi.hoisted(() => ({
  isRuntimeAgentAlive: vi.fn(async (): Promise<boolean> => false),
}));
vi.mock('../runtime-liveness.js', () => ({
  isRuntimeAgentAlive: livenessMocks.isRuntimeAgentAlive,
}));

const agentStateMocks = vi.hoisted(() => ({ getAgentState: vi.fn(), saveAgentStateSync: vi.fn() }));
vi.mock('../../agents/agent-state.js', () => ({
  getAgentState: agentStateMocks.getAgentState,
  saveAgentStateSync: agentStateMocks.saveAgentStateSync,
}));

import {
  createKimiCodeRuntime,
  kimiCaptureLockPath,
  launchAndCaptureManagedKimiSession,
  KimiCodeRuntimeSync,
  waitForNewKimiSessionAsync,
  withKimiSessionCaptureLock,
  writeKimiSessionId,
} from '../kimi-code.js';
import {
  findKimiWirePath,
  findKimiWirePathAsync,
  findLatestKimiSession,
  findLatestKimiSessionAsync,
  kimiSessionsRoot,
  kimiWorkDirKey,
} from '../storage/kimi-code.js';
import { readSessionIndex } from '../../session-history.js';
import { registerTerminalBackend } from '../../terminal-backends/registry.js';
import { fakeTerminalBackend, type FakeTerminalBackend } from '../../../../tests/helpers/fake-terminal-backend.js';
import { writesHaveEnded } from '../../../../tests/helpers/writes-have-ended.js';

/** A recording fake backend whose startAgent runs `onStart` first (the harness writing its session). */
function launchingBackend(name: 'tmux' | 'herdr', onStart: () => void = () => {}): FakeTerminalBackend {
  const backend = fakeTerminalBackend(name);
  const start = backend.startAgent.bind(backend);
  return Object.assign(backend, {
    startAgent: vi.fn((...args: Parameters<typeof start>) => {
      onStart();
      return start(...args);
    }),
  });
}

const tempHomes: string[] = [];

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'overdeck-kimi-code-runtime-'));
  tempHomes.push(home);
  return home;
}

function writeWireFixture(kimiHome: string, workDir: string, sessionId: string, contents = '{}\n'): string {
  const dir = join(kimiSessionsRoot(kimiHome, workDir), sessionId, 'agents', 'main');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'wire.jsonl');
  writeFileSync(path, contents);
  return path;
}

let originalOverdeckHome: string | undefined;

beforeEach(() => {
  tmuxMocks.tmuxCreateSession.mockReset();
  tmuxMocks.tmuxKillSession.mockReset();
  tmuxMocks.tmuxSessionExists.mockReset();
  agentStateMocks.getAgentState.mockReset();
  agentStateMocks.saveAgentStateSync.mockReset();
  originalOverdeckHome = process.env.OVERDECK_HOME;
});

afterEach(() => {
  vi.useRealTimers();
  tempHomes.splice(0).forEach((home) => rmSync(home, { recursive: true, force: true }));
  if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalOverdeckHome;
});

describe('kimiWorkDirKey (D2 — verified against installed kimi 0.29.2)', () => {
  it('derives wd_<basename>_<sha256[:12]> from the working directory', () => {
    expect(kimiWorkDirKey('/tmp/kimi-fixture-scratch')).toBe('wd_kimi-fixture-scratch_ef33f89ad7cf');
    expect(kimiWorkDirKey('/home/eltmon/Projects/overdeck')).toBe('wd_overdeck_b289e7acb782');
    expect(kimiWorkDirKey('/home/eltmon/Projects/overdeck/workspaces/feature-pan-2858')).toBe('wd_feature-pan-2858_1dc66dc5021d');
  });
});

describe('findKimiWirePath / findLatestKimiSession', () => {
  it('resolves the captured session id under the workspace bucket', () => {
    const kimiHome = makeHome();
    const workDir = '/tmp/some-workspace';
    const wirePath = writeWireFixture(kimiHome, workDir, 'session_captured');
    writeWireFixture(kimiHome, workDir, 'session_other');

    expect(findKimiWirePath(kimiHome, workDir, 'session_captured')).toBe(wirePath);
  });

  it('falls back to the newest session dir when no id is captured (AC2)', async () => {
    const kimiHome = makeHome();
    const workDir = '/tmp/some-workspace';
    writeWireFixture(kimiHome, workDir, 'session_older');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const newer = writeWireFixture(kimiHome, workDir, 'session_newer');

    expect(findKimiWirePath(kimiHome, workDir, null)).toBe(newer);
    expect(findLatestKimiSession(kimiHome, workDir)).toBe(newer);
  });

  it('falls back to the newest session dir when the captured id has no wire.jsonl', () => {
    const kimiHome = makeHome();
    const workDir = '/tmp/some-workspace';
    const fallback = writeWireFixture(kimiHome, workDir, 'session_real');

    expect(findKimiWirePath(kimiHome, workDir, 'session_stale-never-written')).toBe(fallback);
  });

  it('returns null when the bucket does not exist', () => {
    const kimiHome = makeHome();
    expect(findLatestKimiSession(kimiHome, '/tmp/never-launched')).toBeNull();
  });
});

describe('launchAndCaptureManagedKimiSession', () => {
  it('captures and persists a fresh native identity before launch delivery can continue', async () => {
    const kimiHome = makeHome();
    const overdeckHome = makeHome();
    process.env.OVERDECK_HOME = overdeckHome;
    const workspace = '/tmp/kimi-managed-fresh';
    const agentId = 'agent-kimi-managed-fresh';
    mkdirSync(join(overdeckHome, 'agents', agentId), { recursive: true });

    const sessionId = await launchAndCaptureManagedKimiSession({
      agentId,
      workspace,
      kimiHome,
      overdeckHome,
      timeoutMs: 1_000,
      launch: async () => { writeWireFixture(kimiHome, workspace, 'session-managed-fresh'); },
    });

    expect(sessionId).toBe('session-managed-fresh');
    expect(readFileSync(join(overdeckHome, 'agents', agentId, 'kimi-session-id'), 'utf8'))
      .toBe('session-managed-fresh');
    expect(readSessionIndex(agentId)).toEqual([
      expect.objectContaining({
        sessionId: 'session-managed-fresh',
        source: 'capture',
        harness: 'kimi-code',
        path: join(kimiSessionsRoot(kimiHome, workspace), 'session-managed-fresh', 'agents', 'main', 'wire.jsonl'),
      }),
    ]);
  });

  it('persists the exact -S resume identity without waiting for a new session directory', async () => {
    const kimiHome = makeHome();
    const overdeckHome = makeHome();
    process.env.OVERDECK_HOME = overdeckHome;
    const workspace = '/tmp/kimi-managed-resume';
    const agentId = 'agent-kimi-managed-resume';
    mkdirSync(join(overdeckHome, 'agents', agentId), { recursive: true });
    const launch = vi.fn(async () => undefined);

    const sessionId = await launchAndCaptureManagedKimiSession({
      agentId,
      workspace,
      kimiHome,
      overdeckHome,
      resumeSessionId: 'session-existing-resume',
      launch,
    });

    expect(sessionId).toBe('session-existing-resume');
    expect(launch).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(overdeckHome, 'agents', agentId, 'kimi-session-id'), 'utf8'))
      .toBe('session-existing-resume');
    expect(existsSync(kimiSessionsRoot(kimiHome, workspace))).toBe(false);
    expect(readSessionIndex(agentId)).toEqual([
      expect.objectContaining({
        sessionId: 'session-existing-resume',
        source: 'capture',
        harness: 'kimi-code',
        path: join(kimiSessionsRoot(kimiHome, workspace), 'session-existing-resume', 'agents', 'main', 'wire.jsonl'),
      }),
    ]);
  });
});

describe('findKimiWirePathAsync / findLatestKimiSessionAsync (PAN-1837 review fix, P2)', () => {
  it('resolves the captured session id under the workspace bucket', async () => {
    const kimiHome = makeHome();
    const workDir = '/tmp/some-workspace';
    const wirePath = writeWireFixture(kimiHome, workDir, 'session_captured');
    writeWireFixture(kimiHome, workDir, 'session_other');

    await expect(findKimiWirePathAsync(kimiHome, workDir, 'session_captured')).resolves.toBe(wirePath);
  });

  it('falls back to the newest session dir when no id is captured, matching the sync version', async () => {
    const kimiHome = makeHome();
    const workDir = '/tmp/some-workspace';
    writeWireFixture(kimiHome, workDir, 'session_older');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const newer = writeWireFixture(kimiHome, workDir, 'session_newer');

    await expect(findKimiWirePathAsync(kimiHome, workDir, null)).resolves.toBe(newer);
    await expect(findLatestKimiSessionAsync(kimiHome, workDir)).resolves.toBe(newer);
  });

  it('returns null when the bucket does not exist', async () => {
    const kimiHome = makeHome();
    await expect(findLatestKimiSessionAsync(kimiHome, '/tmp/never-launched')).resolves.toBeNull();
  });
});

describe('KimiCodeRuntimeSync', () => {
  it('uses the resolved wire.jsonl mtime for activity and heartbeat; no cost data when the transcript has no usage.record yet', () => {
    const kimiHome = makeHome();
    const overdeckHome = makeHome();
    const workDir = '/tmp/activity-workspace';
    agentStateMocks.getAgentState.mockReturnValue({ workspace: workDir });
    mkdirSync(join(overdeckHome, 'agents', 'agent-activity'), { recursive: true });
    writeFileSync(join(overdeckHome, 'agents', 'agent-activity', 'kimi-session-id'), 'session_activity\n');
    const wirePath = writeWireFixture(kimiHome, workDir, 'session_activity');

    const runtime = new KimiCodeRuntimeSync({ overdeckHome, kimiHome });

    expect(runtime.getSessionPath('agent-activity')).toBe(wirePath);
    expect(runtime.getLastActivity('agent-activity')).toEqual(expect.any(Date));
    expect(runtime.getHeartbeat('agent-activity')).toMatchObject({
      agentId: 'agent-activity',
      source: 'jsonl',
      confidence: 'medium',
    });
    expect(runtime.getTokenUsage('agent-activity')).toBeNull();
    expect(runtime.getSessionCost('agent-activity')).toBeNull();
  });

  it('getTokenUsage/getSessionCost return real, non-zero values via wi8b parseKimiSession (AC3)', () => {
    const kimiHome = makeHome();
    const overdeckHome = makeHome();
    const workDir = '/tmp/cost-workspace';
    agentStateMocks.getAgentState.mockReturnValue({ workspace: workDir });
    mkdirSync(join(overdeckHome, 'agents', 'agent-cost'), { recursive: true });
    writeFileSync(join(overdeckHome, 'agents', 'agent-cost', 'kimi-session-id'), 'session_cost\n');
    const wireDir = join(kimiSessionsRoot(kimiHome, workDir), 'session_cost', 'agents', 'main');
    mkdirSync(wireDir, { recursive: true });
    writeFileSync(join(wireDir, 'wire.jsonl'), [
      JSON.stringify({ type: 'usage.record', model: 'kimi-code/k3', usage: { inputOther: 100, output: 20, inputCacheRead: 500, inputCacheCreation: 0 }, usageScope: 'turn', time: 1 }),
    ].join('\n') + '\n');

    const runtime = new KimiCodeRuntimeSync({ overdeckHome, kimiHome });

    expect(runtime.getTokenUsage('agent-cost')).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 500,
      cacheWriteTokens: 0,
    });
    const cost = runtime.getSessionCost('agent-cost');
    expect(cost?.totalCost).toBeGreaterThan(0);
    expect(cost?.currency).toBe('USD');
  });

  it('returns null session info for an agent with no known workspace', () => {
    const overdeckHome = makeHome();
    agentStateMocks.getAgentState.mockReturnValue(null);
    const runtime = new KimiCodeRuntimeSync({ overdeckHome, kimiHome: makeHome() });

    expect(runtime.getSessionPath('agent-unknown')).toBeNull();
    expect(runtime.getLastActivity('agent-unknown')).toBeNull();
    expect(runtime.getHeartbeat('agent-unknown')).toBeNull();
  });

  it('spawns via the wi6 launcher command, captures the newly-appeared session id, and persists it (AC1/AC2)', async () => {
    const kimiHome = makeHome();
    const overdeckHome = makeHome();
    process.env.OVERDECK_HOME = overdeckHome;
    const workspace = '/tmp/kimi-spawn-workspace';
    // A pre-existing session in the bucket must NOT be mistaken for the new one.
    writeWireFixture(kimiHome, workspace, 'session_preexisting');

    const backend = launchingBackend('tmux', () => writeWireFixture(kimiHome, workspace, 'session_fresh'));
    tmuxMocks.tmuxSessionExists.mockResolvedValue(true);

    const writePtyTokenFor = vi.fn(async (agentId: string) => {
      const dir = join(overdeckHome, 'agents', agentId);
      mkdirSync(dir, { recursive: true });
      const token = 'test-pty-token';
      writeFileSync(join(dir, 'pty-token'), `${token}\n`);
      return token;
    });
    agentStateMocks.getAgentState.mockReturnValue({ id: 'agent-kimi-spawn', workspace });
    // PAN-5720: a launcher written before the owner-only change is world-readable; the spawn replaces it.
    mkdirSync(join(overdeckHome, 'agents', 'agent-kimi-spawn'), { recursive: true });
    writeFileSync(join(overdeckHome, 'agents', 'agent-kimi-spawn', 'launcher.sh'), '#!/bin/bash\n', { mode: 0o755 });

    const deliverMessage = vi.fn(async () => ({ ok: true }));
    const runtime = new KimiCodeRuntimeSync({
      overdeckHome,
      kimiHome,
      prepareLaunch: async () => ({
        binaryPath: '/home/eltmon/.kimi-code/bin/kimi',
        pathExport: 'export PATH=\'/home/eltmon/.kimi-code/bin\':"$PATH"',
      }),
      deliverMessage,
      resolveSupervisorScriptPath: () => '/dist/pty-supervisor.js',
      writePtyTokenFor,
      resolveBackend: async () => backend,
    });

    const agent = await runtime.spawnAgent({
      agentId: 'agent-kimi-spawn',
      workspace,
      model: 'k3',
      runtime: 'kimi-code',
      effort: 'low',
      env: { EXTRA: 'value' },
    });

    expect(agent).toMatchObject({
      id: 'agent-kimi-spawn',
      sessionId: 'session_fresh',
      runtime: 'kimi-code',
      model: 'k3',
      workspace,
    });
    // PAN-3936: launched through launchAgentPane on the tmux backend, never a
    // direct tmux-cli createSession.
    const launcherScript = join(overdeckHome, 'agents', 'agent-kimi-spawn', 'launcher.sh');
    expect(tmuxMocks.tmuxCreateSession).not.toHaveBeenCalled();
    expect(backend.starts).toHaveLength(1);
    expect(backend.starts[0]!.spec).toMatchObject({
      name: 'agent-kimi-spawn',
      cwd: workspace,
      argv: ['nice', '-n', '10', '--', 'bash', launcherScript],
      env: { EXTRA: 'value' },
      tokens: { harness: 'kimi-code', model: 'k3', role: 'work' },
    });
    expect(existsSync(launcherScript)).toBe(true);
    expect(statSync(launcherScript).mode & 0o077).toBe(0);
    const launcherContent = readFileSync(launcherScript, 'utf-8');
    // The launcher chokepoint translates the stored model id to what the kimi
    // CLI's -m flag accepts: KIMI_LEGACY_MODEL_TO_NATIVE_ALIAS maps k3 →
    // kimi-code/k3-256k. The agent record above keeps the operator's own 'k3'.
    expect(launcherContent).toMatch(/kimi -m 'kimi-code\/k3-256k' --yolo/);
    expect(launcherContent).toContain('unset ANTHROPIC_BASE_URL');
    expect(launcherContent).toContain("export KIMI_MODEL_THINKING_EFFORT='low'");
    expect(launcherContent).toContain("node '/dist/pty-supervisor.js'");

    const persistedId = readFileSync(join(overdeckHome, 'agents', 'agent-kimi-spawn', 'kimi-session-id'), 'utf-8');
    expect(persistedId).toBe('session_fresh');
    expect(readSessionIndex('agent-kimi-spawn')).toEqual([
      expect.objectContaining({
        sessionId: 'session_fresh',
        source: 'capture',
        harness: 'kimi-code',
        path: join(kimiSessionsRoot(kimiHome, workspace), 'session_fresh', 'agents', 'main', 'wire.jsonl'),
      }),
    ]);
    expect(deliverMessage).toHaveBeenCalledTimes(1);
    expect(deliverMessage).toHaveBeenCalledWith(
      'agent-kimi-spawn',
      expect.stringContaining('<overdeck-managed-context version="1">'),
      expect.objectContaining({ sessionId: 'session_fresh', contextIncluded: true }),
    );

    // FIX 3 (inspection finding): the PTY supervisor tier of deliverAgentMessage
    // requires a readable pty-token file — spawnAgent must write it, and write
    // it BEFORE the tmux session (and thus the supervisor process) exists.
    expect(writePtyTokenFor).toHaveBeenCalledWith('agent-kimi-spawn');
    expect(writePtyTokenFor.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(backend.startAgent).mock.invocationCallOrder[0]!,
    );
    const tokenPath = join(overdeckHome, 'agents', 'agent-kimi-spawn', 'pty-token');
    expect(existsSync(tokenPath)).toBe(true);
    expect(readFileSync(tokenPath, 'utf-8')).toBe('test-pty-token\n');

    // FIX 1: the agent state is marked supervisor-enabled so relaunch re-supervises.
    expect(agentStateMocks.saveAgentStateSync).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'agent-kimi-spawn', supervisorEnabled: true }),
    );
  });

  it('launches on Herdr through launchAgentPane and keeps the PTY supervisor as its delivery path (PAN-3936)', async () => {
    const kimiHome = makeHome();
    const overdeckHome = makeHome();
    process.env.OVERDECK_HOME = overdeckHome;
    const workspace = '/tmp/kimi-herdr-workspace';
    const backend = launchingBackend('herdr', () => writeWireFixture(kimiHome, workspace, 'session_herdr'));
    const state: Record<string, unknown> = {
      id: 'agent-pan-3936-review', issueId: 'PAN-3936', role: 'review', workspace,
    };
    agentStateMocks.getAgentState.mockReturnValue(state);
    const writePtyTokenFor = vi.fn(async () => 'test-token');
    const resolveSupervisorScriptPath = vi.fn(() => '/dist/pty-supervisor.js');

    const runtime = new KimiCodeRuntimeSync({
      overdeckHome,
      kimiHome,
      prepareLaunch: async () => ({ binaryPath: '/opt/kimi/bin/kimi', pathExport: 'export PATH=/opt/kimi/bin:"$PATH"' }),
      deliverMessage: vi.fn(async () => ({ ok: true })),
      resolveSupervisorScriptPath,
      writePtyTokenFor,
      resolveBackend: async () => backend,
    });

    const agent = await runtime.spawnAgent({
      agentId: 'agent-pan-3936-review',
      workspace,
      model: 'k3',
      runtime: 'kimi-code',
    });

    expect(agent.sessionId).toBe('session_herdr');
    expect(tmuxMocks.tmuxCreateSession).not.toHaveBeenCalled();
    expect(backend.starts).toHaveLength(1);
    const launcherScript = join(overdeckHome, 'agents', 'agent-pan-3936-review', 'launcher.sh');
    expect(backend.starts[0]!.workspace.issueId).toBe('PAN-3936');
    expect(backend.starts[0]!.spec).toMatchObject({
      name: 'agent-pan-3936-review',
      cwd: workspace,
      argv: ['nice', '-n', '10', '--', 'bash', launcherScript],
      detection: 'not-required',
      tokens: { issue: 'PAN-3936', role: 'review', harness: 'kimi-code', model: 'k3' },
    });
    const launcherContent = readFileSync(launcherScript, 'utf-8');
    // Herdr holds no agent record for a pane-bound kimi, so the supervisor
    // socket is its delivery path: the wrapper and its token stay (PAN-3921 rule).
    expect(launcherContent).toContain("node '/dist/pty-supervisor.js'");
    expect(launcherContent).toMatch(/kimi -m 'kimi-code\/k3-256k' --yolo/);
    expect(writePtyTokenFor).toHaveBeenCalledWith('agent-pan-3936-review');
    expect(writePtyTokenFor.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(backend.startAgent).mock.invocationCallOrder[0]!,
    );
    // The state records the Herdr pane and the supervisor.
    expect(state).toMatchObject({ backend: 'herdr', paneId: 'w1:p-agent-pan-3936-review', supervisorEnabled: true });
  });

  it('closes the Herdr pane when no new session appears within the readiness timeout (PAN-3936)', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const kimiHome = makeHome();
    const overdeckHome = makeHome();
    const backend = launchingBackend('herdr');
    registerTerminalBackend(backend);
    tmuxMocks.tmuxSessionExists.mockResolvedValue(false);

    const runtime = new KimiCodeRuntimeSync({
      overdeckHome,
      kimiHome,
      prepareLaunch: async () => ({ binaryPath: '/opt/kimi/bin/kimi', pathExport: 'export PATH=/opt/kimi/bin:"$PATH"' }),
      resolveSupervisorScriptPath: () => '/dist/pty-supervisor.js',
      writePtyTokenFor: vi.fn(async () => 'test-token'),
      resolveBackend: async () => backend,
    });

    const spawn = runtime.spawnAgent({
      agentId: 'agent-kimi-herdr-timeout',
      workspace: '/tmp/kimi-herdr-timeout-workspace',
      model: 'k3',
      runtime: 'kimi-code',
    });
    const rejection = expect(spawn).rejects.toThrow('did not write a new session under its workDirKey bucket');
    await drainFakeTimersUntilSettled(spawn, 250);

    await rejection;
    expect(backend.closes).toEqual([
      expect.objectContaining({ backend: 'herdr', paneId: 'w1:p-agent-kimi-herdr-timeout' }),
    ]);
    expect(tmuxMocks.tmuxKillSession).not.toHaveBeenCalled();
  }, 30_000);

  it('kills the tmux session and throws when no new session appears within the readiness timeout', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const kimiHome = makeHome();
    const overdeckHome = makeHome();
    const workspace = '/tmp/kimi-timeout-workspace';
    tmuxMocks.tmuxSessionExists.mockResolvedValue(true);

    const runtime = new KimiCodeRuntimeSync({
      overdeckHome,
      kimiHome,
      prepareLaunch: async () => ({ binaryPath: '/opt/kimi/bin/kimi', pathExport: 'export PATH=/opt/kimi/bin:"$PATH"' }),
      resolveSupervisorScriptPath: () => '/dist/pty-supervisor.js',
      writePtyTokenFor: vi.fn(async () => 'test-token'),
      resolveBackend: async () => fakeTerminalBackend('tmux'),
    });

    const spawn = runtime.spawnAgent({
      agentId: 'agent-kimi-timeout',
      workspace,
      model: 'k3',
      runtime: 'kimi-code',
    });
    const rejection = expect(spawn).rejects.toThrow(
      'did not write a new session under its workDirKey bucket',
    );
    await drainFakeTimersUntilSettled(spawn, 250);

    await rejection;
    expect(tmuxMocks.tmuxKillSession).toHaveBeenCalledWith('agent-kimi-timeout');
  }, 30_000);

  it('sendMessage delegates to deliverAgentMessage and throws on failure (AC3)', async () => {
    const deliverMessage = vi.fn(async (_agentId: string, _message: string) => ({ ok: true }));
    const runtime = new KimiCodeRuntimeSync({ overdeckHome: makeHome(), kimiHome: makeHome(), deliverMessage });

    await runtime.sendMessage('agent-deliver', 'hello kimi');
    expect(deliverMessage).toHaveBeenCalledWith('agent-deliver', 'hello kimi');

    const failing = new KimiCodeRuntimeSync({
      overdeckHome: makeHome(),
      kimiHome: makeHome(),
      deliverMessage: vi.fn(async () => ({ ok: false, failure: 'socket-missing' })),
    });
    await expect(failing.sendMessage('agent-deliver-fail', 'hello')).rejects.toThrow(
      'Kimi Code agent agent-deliver-fail: message delivery failed (socket-missing)',
    );
  });

  // AC3 (no sync sendKeys/execSync primitive) is exercised at runtime, not by
  // reading source text: the killAgent escalation-ladder tests below run
  // under vi.useFakeTimers() and only resolve once every awaited step
  // (tmuxSessionExists polls, execCommand calls) actually yields to the event
  // loop — a sync execSync/sendKeysSync call would block the fake-timer
  // advance instead of interleaving with it.

  it('killAgent Ctrl-C\'s the pane then escalates to SIGTERM once the first poll window lapses (AC4)', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let terminated = false;
    tmuxMocks.tmuxSessionExists.mockImplementation(async () => !terminated);
    const execCommand = vi.fn(async (command: string) => {
      if (command.includes('list-panes')) return { stdout: '4242\n' };
      if (command.includes('kill -TERM')) terminated = true;
      return { stdout: '' };
    });
    const runtime = new KimiCodeRuntimeSync({ overdeckHome: makeHome(), kimiHome: makeHome(), execCommand });

    const killPromise = runtime.killAgent('agent-kill');
    await vi.advanceTimersByTimeAsync(2_000); // exhausts the post-Ctrl-C poll window
    await vi.advanceTimersByTimeAsync(300); // SIGTERM fires; the second poll notices it's gone
    await killPromise;

    expect(execCommand).toHaveBeenCalledWith(expect.stringContaining('send-keys -t \'agent-kill\' C-c'));
    expect(execCommand).toHaveBeenCalledWith(expect.stringContaining('list-panes'));
    expect(execCommand).toHaveBeenCalledWith(expect.stringContaining('kill -TERM'));
    expect(tmuxMocks.tmuxKillSession).not.toHaveBeenCalled();
  });

  it('falls back to tmuxKillSession when the escalation ladder cannot confirm exit', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    tmuxMocks.tmuxSessionExists.mockResolvedValue(true);
    const execCommand = vi.fn(async (command: string) => {
      if (command.includes('list-panes')) return { stdout: '' };
      return { stdout: '' };
    });
    const runtime = new KimiCodeRuntimeSync({ overdeckHome: makeHome(), kimiHome: makeHome(), execCommand });

    const killPromise = runtime.killAgent('agent-kill-fallback');
    await vi.advanceTimersByTimeAsync(2_000); // first poll window
    await vi.advanceTimersByTimeAsync(5_000); // second poll window (session never dies — no pane pid to signal)
    await killPromise;

    expect(tmuxMocks.tmuxKillSession).toHaveBeenCalledWith('agent-kill-fallback');
  });

  it('isRunning answers through the backend-aware liveness oracle (AC4, #4116)', async () => {
    livenessMocks.isRuntimeAgentAlive.mockResolvedValueOnce(true);
    const runtime = new KimiCodeRuntimeSync({ overdeckHome: makeHome(), kimiHome: makeHome() });
    await expect(runtime.isRunning('agent-x')).resolves.toBe(true);
    expect(livenessMocks.isRuntimeAgentAlive).toHaveBeenCalledWith('agent-x', 'kimi-code');
    expect(tmuxMocks.tmuxSessionExists).not.toHaveBeenCalledWith('agent-x');
  });

  it('listSessions returns only kimi-code agents with a captured session id (AC4)', () => {
    const kimiHome = makeHome();
    const overdeckHome = makeHome();
    const workspace = '/tmp/list-sessions-workspace';
    writeWireFixture(kimiHome, workspace, 'session_listed');
    mkdirSync(join(overdeckHome, 'agents', 'agent-listed'), { recursive: true });
    writeFileSync(join(overdeckHome, 'agents', 'agent-listed', 'kimi-session-id'), 'session_listed');

    const runtime = new KimiCodeRuntimeSync({
      overdeckHome,
      kimiHome,
      listAgentStates: () => ([
        { id: 'agent-listed', harness: 'kimi-code', workspace, model: 'k3', startedAt: new Date().toISOString() },
        { id: 'agent-other-harness', harness: 'claude-code', workspace, model: 'sonnet', startedAt: new Date().toISOString() },
        { id: 'agent-no-session-id', harness: 'kimi-code', workspace, model: 'k3', startedAt: new Date().toISOString() },
      ] as never),
    });

    const sessions = runtime.listSessions(workspace);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ id: 'session_listed', agentId: 'agent-listed', workspace });
  });

  it('createKimiCodeRuntime builds a usable instance named kimi-code', () => {
    const runtime = createKimiCodeRuntime();
    expect(runtime.name).toBe('kimi-code');
    expect(runtime.getHarnessBehavior().transcriptKind).toBe('kimi-wire-jsonl');
  });
});

/**
 * PAN-3305: the drain-driven lock tests interleave fake timers with real fs
 * I/O, so their wall-clock cost tracks how contended the machine is — on a
 * box running several agents they can take seconds where they take
 * milliseconds idle. The 5s default testTimeout left no margin for that and
 * turned load spikes into red builds. The assertions are unchanged; only the
 * patience is. Keep this above drainFakeTimersUntilSettled's own real-time
 * bound so a genuine deadlock reports that helper's message rather than a
 * bare timeout.
 */
const DRAIN_DRIVEN_TEST_TIMEOUT_MS = 30_000;

/**
 * Repeatedly advance the fake clock in small steps until `promise` settles.
 * A single large `advanceTimersByTimeAsync` cannot drive this: real fs I/O
 * (readdirAsync) sits between fake `setTimeout` calls, so a new timer
 * scheduled only after real I/O resolves would never fire once the one big
 * advance window has already closed. Small repeated advances give the real
 * I/O a chance to resolve and schedule its next timer between each step.
 *
 * PAN-3305: this used to stop after a fixed 300 steps (3s of fake time).
 * That budget is not actually generous — two launches serialized through the
 * lock each poll waitForNewKimiSessionAsync for up to 2s of fake time, and
 * every contended acquire burns more of it on delay(KIMI_CAPTURE_LOCK_POLL_MS)
 * retries, with how many retries happen depending on real disk speed. When
 * the budget ran out first, this returned with the promise still pending and
 * the caller's next `await` parked on a fake clock nobody advances again —
 * which is why the flake surfaced as a bare "Test timed out in 5000ms"
 * rather than a failed assertion. Advancing until the work actually settles
 * removes the cliff; the bound is now real elapsed time, purely so a genuine
 * deadlock still fails with a legible message instead of spinning.
 *
 * The bound has to read `vi.getRealSystemTime()`: under fake timers Date,
 * performance.now(), and process.hrtime() are all faked, so each of them
 * would measure the fake clock we are ourselves advancing.
 */
async function drainFakeTimersUntilSettled(promise: Promise<unknown>, stepMs = 10, realTimeoutMs = 20_000): Promise<void> {
  let isSettled = false;
  promise.then(() => { isSettled = true; }, () => { isSettled = true; });
  const startedAt = vi.getRealSystemTime();
  while (!isSettled) {
    if (vi.getRealSystemTime() - startedAt > realTimeoutMs) {
      throw new Error(`drainFakeTimersUntilSettled: promise did not settle within ${realTimeoutMs}ms of real time`);
    }
    await vi.advanceTimersByTimeAsync(stepMs);
  }
}

describe('withKimiSessionCaptureLock (PAN-1837 review fix — concurrent same-cwd conversations)', () => {
  // PAN-1837 review fix (P2): repository policy requires fake timers for any
  // delay-based test — real setTimeout delays here (however small) keep the
  // test's timer/microtask state alive longer than necessary and are the
  // documented source of flake/OOM under parallel workers.
  let previousOverdeckHome: string | undefined;
  let lockOverdeckHome: string;

  beforeEach(() => {
    vi.useFakeTimers();
    // PAN-1837 review fix (cycle 7): the lock is now a cross-process
    // filesystem lock rooted at getOverdeckHome(), not an in-memory Map —
    // point it at a throwaway home so these tests never touch the real
    // ~/.overdeck/locks/kimi-capture/.
    previousOverdeckHome = process.env.OVERDECK_HOME;
    lockOverdeckHome = makeHome();
    process.env.OVERDECK_HOME = lockOverdeckHome;
  });

  afterEach(() => {
    vi.useRealTimers();
    if (previousOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = previousOverdeckHome;
  });

  it('serializes two concurrent launches sharing one cwd so each captures its own distinct session id', async () => {
    const kimiHome = makeHome();
    const workDir = '/tmp/concurrent-conversations-workspace';
    const bucketDir = kimiSessionsRoot(kimiHome, workDir);

    // Mirrors the real conversation-runtime.ts usage: the "existing sessions"
    // snapshot is taken freshly INSIDE the locked callback, right before the
    // new session directory is created — not shared/precomputed across
    // launches. That is what makes serialization correct: launch B's snapshot
    // (which only runs once launch A's callback has fully released the lock)
    // already contains launch A's captured directory, so only launch B's own
    // new directory is ever "fresh" for it.
    const launch = (sessionId: string) =>
      withKimiSessionCaptureLock(kimiHome, workDir, async () => {
        let existingBefore: Set<string>;
        try {
          existingBefore = new Set(await readdirAsync(bucketDir));
        } catch {
          existingBefore = new Set();
        }
        // Simulate the real gap between "tmux session created" and "Kimi's
        // own process has written its session directory" — this delay is
        // exactly what let two unlocked launches both observe both
        // directories as fresh in the pre-fix implementation.
        await new Promise((resolve) => setTimeout(resolve, 5));
        writeWireFixture(kimiHome, workDir, sessionId);
        return waitForNewKimiSessionAsync(kimiHome, workDir, existingBefore, 2_000);
      });

    const result1 = launch('session_alpha');
    const result2 = launch('session_beta');
    const both = Promise.all([result1, result2]);

    await drainFakeTimersUntilSettled(both);

    const [captured1, captured2] = await both;

    expect(captured1).not.toBeNull();
    expect(captured2).not.toBeNull();
    expect(captured1).not.toBe(captured2);
    expect(new Set([captured1, captured2])).toEqual(new Set(['session_alpha', 'session_beta']));
  }, DRAIN_DRIVEN_TEST_TIMEOUT_MS);

  it('lets a second bucket proceed immediately — the lock is per-workDirKey, not global', async () => {
    // PAN-3305: this used to hold the first bucket's lock open for a fixed
    // 30ms of fake time and then compare completion indices in a shared
    // array. That is a race — acquiring the second bucket's lock is several
    // real fs round-trips (mkdir, writeFile, rename) with no timers of its
    // own, so whether it landed before the 30ms timer fired depended on how
    // fast the disk was. Two changes make it deterministic:
    //
    // 1. Real timers. Unlike its sibling tests, nothing on this path is
    //    delay-based: both buckets are uncontended, so acquire never reaches
    //    its `delay(KIMI_CAPTURE_LOCK_POLL_MS)` retry and no callback sleeps.
    //    Under fake timers the only way to let real fs I/O land is
    //    drainFakeTimersUntilSettled's fixed step budget, and on a loaded
    //    machine that budget can expire before the I/O completes — which is
    //    the flake. With no timers to fake, awaiting the real promise is
    //    both simpler and immune to how busy the box is. The repo's
    //    fake-timer rule targets delay-based code; there is none here.
    // 2. The first bucket's lock is held until the test explicitly releases
    //    it, so "the second bucket finished while the first lock was still
    //    held" is a fact rather than an interleaving that usually works out.
    vi.useRealTimers();

    const kimiHome = makeHome();
    let releaseSlow!: () => void;
    const slowMayFinish = new Promise<void>((resolve) => { releaseSlow = resolve; });
    let slowFinished = false;

    const slow = withKimiSessionCaptureLock(kimiHome, '/tmp/workspace-one', async () => {
      await slowMayFinish;
      slowFinished = true;
    });
    const fast = withKimiSessionCaptureLock(kimiHome, '/tmp/workspace-two', async () => 'fast-done');

    // A global lock would park `fast` behind the still-held first lock
    // forever; bound the wait so that shows up as a clear assertion rather
    // than a bare test timeout. The timer only ever elapses on failure.
    let blockedTimer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      fast,
      new Promise<string>((resolve) => { blockedTimer = setTimeout(() => resolve('still-blocked'), 2_000); }),
    ]);
    if (blockedTimer) clearTimeout(blockedTimer);

    // The unrelated-bucket task ran to completion while the first bucket's
    // lock was still held.
    expect(outcome).toBe('fast-done');
    expect(slowFinished).toBe(false);

    releaseSlow();
    await Promise.all([slow, fast]);
    expect(slowFinished).toBe(true);
  });

  it('pins distinct ids when a work/restart-shaped launch and a conversation-shaped launch race in the same cwd (PAN-1837 review fix)', async () => {
    // PAN-1837 review cycle 6: the lock was previously wired into
    // spawnConversationSession() only; spawnAgent(), restartAgent(), and
    // recoverAgent() snapshotted/polled outside it, so a work agent and a
    // conversation launched concurrently against the same cwd could each
    // capture the OTHER's session directory. All four owners now route
    // through this same withKimiSessionCaptureLock — this proves two
    // DIFFERENT identity shapes (a work-agent id, a conversation tmux-session
    // id) racing on one cwd each still pin their own, distinct session.
    const kimiHome = makeHome();
    const overdeckHome = makeHome();
    const workDir = '/tmp/cross-owner-workspace';
    const bucketDir = kimiSessionsRoot(kimiHome, workDir);
    // writeKimiSessionId doesn't create parent dirs — real callers always run
    // after the agent/conversation dir already exists (getAgentDir mkdir's it
    // at spawn time); mirror that here.
    mkdirSync(join(overdeckHome, 'agents', 'agent-work-1'), { recursive: true });
    mkdirSync(join(overdeckHome, 'agents', 'conv-abc'), { recursive: true });

    const launch = (identityId: string, sessionId: string) =>
      withKimiSessionCaptureLock(kimiHome, workDir, async () => {
        let existingBefore: Set<string>;
        try {
          existingBefore = new Set(await readdirAsync(bucketDir));
        } catch {
          existingBefore = new Set();
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
        writeWireFixture(kimiHome, workDir, sessionId);
        const captured = await waitForNewKimiSessionAsync(kimiHome, workDir, existingBefore, 2_000);
        if (captured) writeKimiSessionId(identityId, captured, overdeckHome);
        return captured;
      });

    const workLaunch = launch('agent-work-1', 'session_work');
    const conversationLaunch = launch('conv-abc', 'session_conversation');
    const both = Promise.all([workLaunch, conversationLaunch]);
    await drainFakeTimersUntilSettled(both);
    const [workCaptured, conversationCaptured] = await both;

    expect(workCaptured).not.toBeNull();
    expect(conversationCaptured).not.toBeNull();
    expect(workCaptured).not.toBe(conversationCaptured);
    expect(readFileSync(join(overdeckHome, 'agents', 'agent-work-1', 'kimi-session-id'), 'utf-8').trim()).toBe(workCaptured);
    expect(readFileSync(join(overdeckHome, 'agents', 'conv-abc', 'kimi-session-id'), 'utf-8').trim()).toBe(conversationCaptured);
  }, DRAIN_DRIVEN_TEST_TIMEOUT_MS);

  // PAN-1837 review fix (P2): a lock directory can exist with no owner.json
  // (the holder died between mkdir succeeding and the owner record being
  // written) or a corrupt owner.json (a torn write from a hard kill mid-write,
  // pre-atomic-rename). Either way the lock must still be reclaimable once its
  // directory mtime is older than KIMI_CAPTURE_LOCK_STALE_AGE_MS — otherwise a
  // single crashed holder wedges every future launch against that cwd forever.
  it('reclaims a stale lock directory that has no owner.json (holder died before writing it)', async () => {
    const kimiHome = makeHome();
    const workDir = '/tmp/ownerless-lock-workspace';
    const bucketKey = kimiSessionsRoot(kimiHome, workDir);
    const lockPath = kimiCaptureLockPath(bucketKey);

    // Simulate a crashed holder: the lock directory exists (mkdir succeeded)
    // but no owner.json was ever written inside it.
    mkdirSync(lockPath, { recursive: true, mode: 0o700 });
    const staleMtime = new Date(Date.now() - 90_000);
    utimesSync(lockPath, staleMtime, staleMtime);

    const result = withKimiSessionCaptureLock(kimiHome, workDir, async () => 'acquired-after-ownerless-reclaim');
    await drainFakeTimersUntilSettled(result);

    await expect(result).resolves.toBe('acquired-after-ownerless-reclaim');
    // The lock is released again once the callback completes.
    expect(existsSync(lockPath)).toBe(false);
  }, DRAIN_DRIVEN_TEST_TIMEOUT_MS);

  it('reclaims a stale lock directory whose owner.json is corrupt JSON', async () => {
    const kimiHome = makeHome();
    const workDir = '/tmp/corrupt-owner-lock-workspace';
    const bucketKey = kimiSessionsRoot(kimiHome, workDir);
    const lockPath = kimiCaptureLockPath(bucketKey);

    mkdirSync(lockPath, { recursive: true, mode: 0o700 });
    // A torn/partial write — not valid JSON — mirrors a holder killed mid-write
    // before the atomic write-then-rename in acquireKimiCaptureLock existed.
    writeFileSync(join(lockPath, 'owner.json'), '{"pid": 123, "acquiredA', 'utf-8');
    const staleMtime = new Date(Date.now() - 90_000);
    utimesSync(lockPath, staleMtime, staleMtime);

    const result = withKimiSessionCaptureLock(kimiHome, workDir, async () => 'acquired-after-corrupt-owner-reclaim');
    await drainFakeTimersUntilSettled(result);

    await expect(result).resolves.toBe('acquired-after-corrupt-owner-reclaim');
    expect(existsSync(lockPath)).toBe(false);
  }, DRAIN_DRIVEN_TEST_TIMEOUT_MS);

  it('does NOT reclaim a lock directory still owned by a live process, even once its directory mtime is stale', async () => {
    // Guards against a regression that reclaims by directory age alone,
    // ignoring a valid owner.json for a still-alive PID. The current process
    // (process.pid) is unambiguously alive for the duration of this test.
    const kimiHome = makeHome();
    const workDir = '/tmp/live-owner-lock-workspace';
    const bucketKey = kimiSessionsRoot(kimiHome, workDir);
    const lockPath = kimiCaptureLockPath(bucketKey);

    mkdirSync(lockPath, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(lockPath, 'owner.json'),
      JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }, null, 2),
      'utf-8',
    );
    const staleMtime = new Date(Date.now() - 90_000);
    utimesSync(lockPath, staleMtime, staleMtime);

    let acquired = false;
    const result = withKimiSessionCaptureLock(kimiHome, workDir, async () => {
      acquired = true;
      return 'should-not-happen';
    });
    result.catch(() => {});

    // Drain only up to just under the wait budget — the lock must still be
    // held by the "live" owner throughout, never reclaimed by age alone.
    for (let i = 0; i < 80; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(acquired).toBe(false);

    // Release the simulated live owner's lock manually so the pending
    // acquire (and its timeout timer) don't leak past this test. The pending
    // acquire may be trying its mkdir at this moment; let that end first.
    await writesHaveEnded();
    rmSync(lockPath, { recursive: true, force: true });
    await drainFakeTimersUntilSettled(result);
  }, DRAIN_DRIVEN_TEST_TIMEOUT_MS);
});
