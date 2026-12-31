import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentState } from '../agents.js';
import { eventually } from '../../../tests/helpers/eventually.js';
import { createOverdeckDatabase } from '../../../scripts/create-overdeck-db.js';
import { closeOverdeckDatabase } from '../overdeck/infra.js';

let tmpHome: string;
let workspace: string;
let packageRootDir: string;
let createSessionMock: ReturnType<typeof vi.fn>;
let sendRawKeystrokeMock: ReturnType<typeof vi.fn>;
let resolveHarnessMock: ReturnType<typeof vi.fn>;
let prepareHarnessLaunchMock: ReturnType<typeof vi.fn>;
let emitAgentEventMock: ReturnType<typeof vi.fn>;
let ensureLifecycleHooksMock: ReturnType<typeof vi.fn>;
let ensureAutoApproveHookReadyMock: ReturnType<typeof vi.fn>;
let deliverAgentMessageMock: ReturnType<typeof vi.fn>;
let deliverInitialPromptWithRetryMock: ReturnType<typeof vi.fn>;
let waitForPromptReadyMock: ReturnType<typeof vi.fn>;
let stopAgentMock: ReturnType<typeof vi.fn>;
let initCodexHomeMock: ReturnType<typeof vi.fn>;
let capturePaneText: string;
let channelsMcpEnabled: boolean;
const HEAVY_HOOK_TIMEOUT_MS = 20_000;

function baseState(partial: Partial<AgentState> = {}): AgentState {
  return {
    id: 'agent-pan-1405',
    issueId: 'PAN-1405',
    workspace,
    harness: 'claude-code',
    role: 'work',
    model: 'claude-sonnet-4-6',
    status: 'starting',
    startedAt: '2026-05-23T00:00:00.000Z',
    ...partial,
  };
}

function writeSupervisorArtifact(): string {
  const path = join(packageRootDir, 'dist', 'pty-supervisor.js');
  mkdirSync(join(packageRootDir, 'dist'), { recursive: true });
  writeFileSync(path, '#!/usr/bin/env node\n');
  return path;
}

function mockSpawnDependencies(): void {
  createSessionMock = vi.fn(() => undefined);
  sendRawKeystrokeMock = vi.fn(() => Effect.void);
  emitAgentEventMock = vi.fn(() => Effect.succeed(true));
  ensureLifecycleHooksMock = vi.fn(async () => undefined);
  ensureAutoApproveHookReadyMock = vi.fn(async () => undefined);
  deliverAgentMessageMock = vi.fn(async () => ({ ok: true, path: 'acp' }));
  deliverInitialPromptWithRetryMock = vi.fn(async () => ({ ok: true, path: 'supervisor' }));
  waitForPromptReadyMock = vi.fn(async () => true);
  stopAgentMock = vi.fn(() => Effect.void);
  resolveHarnessMock = vi.fn(async ({ explicit, model }: { explicit?: string; model: string }) => {
    if (explicit) return explicit;
    if (model === 'gpt-5.5') return 'codex';
    if (model === 'k3.1-pro') return 'ohmypi';
    return 'claude-code';
  });
  prepareHarnessLaunchMock = vi.fn(async (harness: string) => ({
    binaryPath: `/home/test/.local/bin/${harness === 'claude-code' ? 'claude' : harness === 'ohmypi' ? 'omp' : 'codex'}`,
    pathExport: `export PATH='/home/test/.local/bin':"$PATH"`,
  }));

  vi.doMock('../harness-resolve.js', () => ({
    resolveHarness: resolveHarnessMock,
  }));
  vi.doMock('../harness-binary.js', () => ({
    prepareHarnessLaunch: prepareHarnessLaunchMock,
  }));
  vi.doMock('../agent-runtime.js', () => ({
    emitAgentEvent: emitAgentEventMock,
  }));
  vi.doMock('../agents/hook-readiness.js', () => ({
    ensureLifecycleHooksBeforeLaunch: ensureLifecycleHooksMock,
    // PAN-5151: runtime-command.js (partially mocked below, real
    // getRoleRuntimeBaseCommand/getAgentRuntimeBaseCommand) imports this.
    ensureAutoApproveHookReady: ensureAutoApproveHookReadyMock,
  }));
  vi.doMock('../agents/delivery.js', async (importOriginal) => ({
    ...((await importOriginal()) as typeof import('../agents/delivery.js')),
    deliverAgentMessage: deliverAgentMessageMock,
    deliverInitialPromptWithRetry: (...args: unknown[]) => deliverInitialPromptWithRetryMock(...args),
  }));
  vi.doMock('../agents/runtime-command.js', async (importOriginal) => ({
    ...((await importOriginal()) as typeof import('../agents/runtime-command.js')),
    waitForPromptReady: waitForPromptReadyMock,
  }));
  vi.doMock('../agents/termination.js', async (importOriginal) => ({
    ...((await importOriginal()) as typeof import('../agents/termination.js')),
    stopAgent: stopAgentMock,
  }));
  vi.doMock('../agent-runtime-mirror.js', () => ({
    getRuntimeSnapshot: vi.fn(() => Effect.succeed(null)),
    isAgentStateServiceInProcess: vi.fn(() => Effect.succeed(true)),
  }));
  initCodexHomeMock = vi.fn();
  vi.doMock('../runtimes/codex.js', () => ({
    initCodexHome: initCodexHomeMock,
  }));
  vi.doMock('../codex-auth.js', () => ({
    assertCodexNativeAuthForSpawn: vi.fn(),
  }));
  vi.doMock('../runtimes/pi-fifo.js', () => ({
    PiNotReady: class PiNotReady extends Error {
      readonly code = 'PI_NOT_READY';
    },
    createPiFifo: vi.fn(async (agentId: string) => join(tmpHome, 'agents', agentId, 'rpc.in')),
    piFifoPaths: vi.fn((agentId: string) => ({
      agentDir: join(tmpHome, 'agents', agentId),
      readyPath: join(tmpHome, 'agents', agentId, 'ready.json'),
      fifoPath: join(tmpHome, 'agents', agentId, 'rpc.in'),
    })),
    writePiCommand: vi.fn(),
  }));

  vi.doMock('../paths.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../paths.js')>();
    return {
      ...actual,
      AGENTS_DIR: join(tmpHome, 'agents'),
      packageRoot: packageRootDir,
    };
  });

  // The tmux liveness path re-asks a false sessionExists through the
  // three-part probe; with tmux.js mocked it has no real tmux to ask.
  vi.doMock('../agents/tmux-session-query.js', async (importOriginal) => ({
    ...((await importOriginal()) as typeof import('../agents/tmux-session-query.js')),
    queryTmuxSession: vi.fn(async () => 'missing'),
  }));
  vi.doMock('../tmux.js', () => ({
    createSessionSync: vi.fn(),
    createSession: vi.fn((...args: unknown[]) => Effect.sync(() => createSessionMock(...args))),
    killSessionSync: vi.fn(),
    killSession: vi.fn(() => Effect.void),
    sendKeys: vi.fn(() => Effect.void),
    sendRawKeystroke: sendRawKeystrokeMock,
    sessionExistsSync: vi.fn(() => false),
    sessionExists: vi.fn(() => Effect.succeed(false)),
    getAgentSessionsSync: vi.fn(() => []),
    getAgentSessions: vi.fn(() => Effect.succeed([])),
    capturePaneSync: vi.fn(() => capturePaneText),
    capturePane: vi.fn(async () => capturePaneText),
    listPaneValuesSync: vi.fn(() => []),
    listPaneValues: vi.fn(async () => []),
    waitForClaudePrompt: vi.fn(async () => true),
    setOption: vi.fn(() => Effect.void),
    exactPaneTarget: vi.fn((name: string) => `=${name}:`),
    tmuxExecAsync: vi.fn(async () => ({ stdout: '', stderr: '' })),
    validateSessionName: vi.fn(),
  }));

  vi.doMock('../workspace/stack-health.js', () => ({
    getWorkspaceStackHealth: vi.fn(() => Effect.succeed({ healthy: true, reasons: [], lastObserved: null })),
  }));
  // PAN-3917 FR-5/W8: launchAgentPane auto-selects Herdr when the dev host has
  // a live `herdr` binary and `overdeck` session socket, which would make this
  // test drive the real Herdr session instead of the mocked tmux.js path. Force
  // tmux selection so createSessionMock stays the single source of truth.
  vi.doMock('../terminal-backends/select.js', async (importOriginal) => ({
    ...((await importOriginal()) as typeof import('../terminal-backends/select.js')),
    selectTerminalBackend: vi.fn(async () => ({ backend: 'tmux' as const, diagnostic: 'test: forced tmux backend' })),
  }));
  vi.doMock('../xbrief/io.js', async (importOriginal) => ({
    ...((await importOriginal()) as typeof import('../xbrief/io.js')),
    readWorkspacePlanSync: vi.fn(() => ({ plan: { items: [{ id: 'item-1' }] } })),
  }));
  vi.doMock('../activity-logger.js', () => ({
    emitActivityEntry: vi.fn(),
    emitActivityTts: vi.fn(),
  }));
  vi.doMock('../cloister/work-agent-prompt.js', () => ({
    writeStoryFeatureContext: vi.fn(async () => undefined),
  }));
  vi.doMock('../config-yaml.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../config-yaml.js')>();
    return {
      ...actual,
      isClaudeCodeChannelsMcpEnabled: () => channelsMcpEnabled,
      loadConfigSync: () => ({
        config: {
          workhorses: actual.DEFAULT_WORKHORSES,
          roles: actual.DEFAULT_ROLES,
          providerHarnesses: {},
          providerAuth: {},
          apiKeys: { kimi: 'test-kimi-key' },
          caveman: { enabled: false },
        },
      }),
    };
  });
  vi.doMock('../claude-auth.js', () => ({
    getClaudeAuthStatus: vi.fn(() => Effect.succeed({ loggedIn: true, hasAnthropicApiKey: true })),
  }));
  vi.doMock('../openai-auth.js', () => ({
    getOpenAIAuthStatus: vi.fn(async () => ({ loggedIn: true, hasOpenAIApiKey: false })),
  }));
  vi.doMock('../cliproxy.js', async (importOriginal) => ({
    ...((await importOriginal()) as typeof import('../cliproxy.js')),
    getCliproxyClientEnv: vi.fn(() => ({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:4141' })),
    isCliproxyRunning: vi.fn(async () => true),
  }));
  vi.doMock('../provider-health.js', () => ({
    validateProviderHealth: vi.fn(async () => undefined),
  }));
  vi.doMock('../projects.js', async (importOriginal) => ({
    ...((await importOriginal()) as typeof import('../projects.js')),
    findProjectByPath: vi.fn(() => null),
  }));
}

beforeEach(async () => {
  vi.resetModules();
  tmpHome = mkdtempSync(join(tmpdir(), 'pan-spawn-supervisor-home-'));
  workspace = mkdtempSync(join(tmpdir(), 'pan-spawn-supervisor-workspace-'));
  packageRootDir = mkdtempSync(join(tmpdir(), 'pan-spawn-supervisor-package-'));
  // Seed overdeck.db so saveAgentStateSync can find the migration SQL
  closeOverdeckDatabase();
  createOverdeckDatabase({ dbPath: join(tmpHome, 'overdeck.db') });
  closeOverdeckDatabase();
  process.env.OVERDECK_HOME = tmpHome;
  // fix10: this suite drives the real spawn path. Pin tmux so no selection
  // can reach a Herdr session and start a live agent in it.
  process.env.OVERDECK_TERMINAL_BACKEND = 'tmux';
  process.env.OVERDECK_AGENT_STARTED_BY = 'test:agents-spawn-supervisor';
  capturePaneText = 'Claude Code';
  channelsMcpEnabled = false;
  delete process.env.PAN_DOCKER;
  delete process.env.OVERDECK_DOCKER_WORKSPACE;
  mockSpawnDependencies();
  // PAN-7229: agents.js is large. Load it on the hook's time, not on the 5 s of each test.
  // A test that adds or removes a mock calls vi.resetModules() after it.
  await import('../agents.js');
}, HEAVY_HOOK_TIMEOUT_MS);

afterEach(() => {
  vi.doUnmock('../harness-resolve.js');
  vi.doUnmock('../harness-binary.js');
  vi.doUnmock('../agent-runtime.js');
  vi.doUnmock('../agents/hook-readiness.js');
  vi.doUnmock('../agents/delivery.js');
  vi.doUnmock('../agents/runtime-command.js');
  vi.doUnmock('../agents/termination.js');
  vi.doUnmock('../agent-runtime-mirror.js');
  vi.doUnmock('../runtimes/codex.js');
  vi.doUnmock('../codex-auth.js');
  vi.doUnmock('../runtimes/pi-fifo.js');
  vi.doUnmock('../paths.js');
  vi.doUnmock('../tmux.js');
  vi.doUnmock('../agents/tmux-session-query.js');
  vi.doUnmock('../workspace/stack-health.js');
  vi.doUnmock('../terminal-backends/select.js');
  vi.doUnmock('../xbrief/io.js');
  vi.doUnmock('../activity-logger.js');
  vi.doUnmock('../review-status.js');
  vi.doUnmock('../cloister/merge-agent.js');
  vi.doUnmock('../cloister/work-agent-prompt.js');
  vi.doUnmock('../config-yaml.js');
  vi.doUnmock('../claude-auth.js');
  vi.doUnmock('../openai-auth.js');
  vi.doUnmock('../cliproxy.js');
  vi.doUnmock('../provider-health.js');
  vi.doUnmock('../overdeck/control-settings.js');
  vi.doUnmock('../projects.js');
  vi.doUnmock('../terminal-backends/launch.js');
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  delete process.env.OVERDECK_AGENT_STARTED_BY;
  delete process.env.PAN_DOCKER;
  delete process.env.OVERDECK_DOCKER_WORKSPACE;
  rmSync(tmpHome, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
  rmSync(packageRootDir, { recursive: true, force: true });
}, HEAVY_HOOK_TIMEOUT_MS);

describe('spawnAgent PTY supervisor wiring', () => {
  it('decides supervisor eligibility from Docker and harness only', async () => {
    const { decideSupervisorForWorkAgent } = await import('../agents.js');

    expect(decideSupervisorForWorkAgent('agent-pan-1405', {} as any, baseState())).toEqual({ eligible: true });

    process.env.PAN_DOCKER = '1';
    expect(decideSupervisorForWorkAgent('agent-pan-1405', {} as any, baseState())).toEqual({
      eligible: false,
      reason: 'docker-not-supported-yet',
    });
    delete process.env.PAN_DOCKER;

    process.env.OVERDECK_DOCKER_WORKSPACE = '1';
    expect(decideSupervisorForWorkAgent('agent-pan-1405', {} as any, baseState())).toEqual({
      eligible: false,
      reason: 'docker-not-supported-yet',
    });
    delete process.env.OVERDECK_DOCKER_WORKSPACE;

    expect(decideSupervisorForWorkAgent('agent-pan-1405', {} as any, baseState({ harness: 'pi' }))).toEqual({
      eligible: false,
      reason: 'harness-pi',
    });
  });

  it.each([
    ['Anthropic', 'claude-sonnet-4-6', {}],
    ['GPT', 'gpt-5.4', {}],
    ['Kimi', 'k3.1-pro', {}],
    ['MiniMax', 'minimax-m2.7', {}],
    ['Bedrock', 'claude-sonnet-4-6', { CLAUDE_CODE_USE_BEDROCK: '1' }],
    ['Vertex', 'claude-sonnet-4-6', { CLAUDE_CODE_USE_VERTEX: '1' }],
    ['Foundry', 'claude-sonnet-4-6', { CLAUDE_CODE_USE_FOUNDRY: '1' }],
  ])('keeps %s-routed Claude Code work agents supervisor-eligible', async (_label, model, env) => {
    const { decideSupervisorForWorkAgent } = await import('../agents.js');
    const previous = {
      CLAUDE_CODE_USE_BEDROCK: process.env.CLAUDE_CODE_USE_BEDROCK,
      CLAUDE_CODE_USE_VERTEX: process.env.CLAUDE_CODE_USE_VERTEX,
      CLAUDE_CODE_USE_FOUNDRY: process.env.CLAUDE_CODE_USE_FOUNDRY,
    };
    delete process.env.CLAUDE_CODE_USE_BEDROCK;
    delete process.env.CLAUDE_CODE_USE_VERTEX;
    delete process.env.CLAUDE_CODE_USE_FOUNDRY;
    Object.assign(process.env, env);

    try {
      expect(decideSupervisorForWorkAgent('agent-pan-1405', {} as any, baseState({ model }))).toEqual({ eligible: true });
    } finally {
      for (const key of Object.keys(previous) as Array<keyof typeof previous>) {
        const value = previous[key];
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });

  it('persists supervisorEnabled through state read/write', async () => {
    const { getAgentState, saveAgentStateSync } = await import('../agents.js');

    saveAgentStateSync({ ...baseState(), supervisorEnabled: true });

    expect(getAgentState('agent-pan-1405')?.supervisorEnabled).toBe(true);
  });

  it('writes pty-token, skips Channels MCP by default, persists supervisorEnabled, and wraps the launcher', async () => {
    const supervisorScriptPath = writeSupervisorArtifact();
    const { spawnAgent } = await import('../agents.js');

    const state = await spawnAgent({
      issueId: 'PAN-1405',
      workspace,
      role: 'work',
      model: 'claude-sonnet-4-6',
    });

    const agentDir = join(tmpHome, 'agents', 'agent-pan-1405');
    const launcher = readFileSync(join(agentDir, 'launcher.sh'), 'utf8');
    const persisted = JSON.parse(readFileSync(join(agentDir, 'state.json'), 'utf8'));
    expect(existsSync(join(agentDir, 'pty-token'))).toBe(true);
    expect(existsSync(join(workspace, '.pan', 'agent-mcp.json'))).toBe(false);
    expect(existsSync(join(tmpHome, 'bridge-tokens', 'agent-pan-1405.token'))).toBe(false);
    expect(state.supervisorEnabled).toBe(true);
    expect(state.channelsEnabled).toBeUndefined();
    expect(persisted.supervisorEnabled).toBe(true);
    expect(persisted.channelsEnabled).toBeUndefined();
    expect(launcher).toContain(`exec node '${supervisorScriptPath}' claude`);
    // The Channels bridge config is the space form; the overdeck MCP server (PAN-4932) is the equals form.
    expect(launcher).not.toContain(`--mcp-config '${join(workspace, '.pan', 'agent-mcp.json')}'`);
    expect(launcher).not.toContain('--dangerously-load-development-channels');
    expect(launcher).toContain(`--mcp-config='${join(agentDir, 'overdeck-mcp.json')}'`);
    expect(sendRawKeystrokeMock).not.toHaveBeenCalled();
    expect(ensureLifecycleHooksMock).toHaveBeenCalledWith('agent-pan-1405', 'claude-code');
    expect(ensureLifecycleHooksMock.mock.invocationCallOrder[0]).toBeLessThan(
      createSessionMock.mock.invocationCallOrder[0],
    );
    expect(createSessionMock).toHaveBeenCalledWith(
      'agent-pan-1405',
      workspace,
      `nice -n 10 -- bash ${join(agentDir, 'launcher.sh')}`,
      expect.objectContaining({
        env: expect.objectContaining({ OVERDECK_AGENT_STARTED_BY: 'test:agents-spawn-supervisor' }),
      }),
    );
  });

  it('lets an explicit operator start proceed when planning consent is unreadable', async () => {
    writeSupervisorArtifact();
    const consentDir = join(tmpHome, 'agents', 'planning-pan-1405');
    mkdirSync(consentDir, { recursive: true });
    writeFileSync(join(consentDir, 'auto-spawn-on-finalize.json'), '{invalid-json');
    const { spawnAgent } = await import('../agents.js');

    await expect(spawnAgent({
      issueId: 'PAN-1405',
      workspace,
      role: 'work',
      model: 'claude-sonnet-4-6',
      startedBy: 'operator:cli:pan-start',
    })).resolves.toMatchObject({ status: 'running' });

    expect(createSessionMock).toHaveBeenCalledOnce();
  });

  it('lets non-consent autonomous release sources ignore unreadable consent', async () => {
    writeSupervisorArtifact();
    const consentDir = join(tmpHome, 'agents', 'planning-pan-1405');
    mkdirSync(consentDir, { recursive: true });
    writeFileSync(join(consentDir, 'auto-spawn-on-finalize.json'), '{invalid-json');
    const { spawnRun } = await import('../agents.js');

    await expect(spawnRun('PAN-1405', 'work', {
      workspace,
      model: 'claude-sonnet-4-6',
      startedBy: 'reactive-lifecycle',
      autoSpawnConsentRequired: false,
    })).resolves.toMatchObject({ status: 'running' });

    expect(createSessionMock).toHaveBeenCalledOnce();
  });

  it('spends autonomous consent when runtime setup fails after tmux accepts the session', async () => {
    writeSupervisorArtifact();
    const { writeAutoSpawnOnFinalizeFlag, readAutoSpawnOnFinalizeFlagAsync } = await import('../planning/auto-spawn-consent.js');
    const { spawnAgent } = await import('../agents.js');
    await writeAutoSpawnOnFinalizeFlag('PAN-1405', true);
    emitAgentEventMock.mockReturnValue(Effect.fail(new Error('runtime state persistence failed')));

    await expect(spawnAgent({
      issueId: 'PAN-1405',
      workspace,
      role: 'work',
      model: 'claude-sonnet-4-6',
      startedBy: 'reactive-lifecycle',
      autoSpawnConsentRequired: true,
    })).rejects.toThrow('runtime state persistence failed');

    expect(createSessionMock).toHaveBeenCalledOnce();
    await expect(readAutoSpawnOnFinalizeFlagAsync('PAN-1405')).resolves.toBe(false);
  });

  it('applies the consent work model over the caller model for a consent-bearing spawnAgent (PAN-3022)', async () => {
    writeSupervisorArtifact();
    const { writeAutoSpawnOnFinalizeFlag } = await import('../planning/auto-spawn-consent.js');
    const { spawnAgent } = await import('../agents.js');
    await writeAutoSpawnOnFinalizeFlag('PAN-1405', true, { workModel: 'claude-opus-5-5' });

    const state = await spawnAgent({
      issueId: 'PAN-1405',
      workspace,
      role: 'work',
      model: 'claude-sonnet-4-6',
      startedBy: 'planning-auto-handoff',
      autoSpawnConsentRequired: true,
    });

    expect(state.model).toBe('claude-opus-5-5');
  });

  // PAN-5529: the route read the override before the child claimed; a new
  // planning cycle in that window must not start the child in host mode.
  it('starts in host mode when the claimed consent generation granted --host', async () => {
    writeSupervisorArtifact();
    const { writeAutoSpawnOnFinalizeFlag } = await import('../planning/auto-spawn-consent.js');
    const { spawnAgent } = await import('../agents.js');
    await writeAutoSpawnOnFinalizeFlag('PAN-1405', true, { hostOverride: true });
    const hostCycle = await spawnAgent({
      issueId: 'PAN-1405', workspace, role: 'work', model: 'claude-sonnet-4-6',
      startedBy: 'planning-auto-handoff', autoSpawnConsentRequired: true,
    });
    expect(hostCycle.hostOverride).toBe(true);
  });

  it('starts without host mode when the claimed generation granted none', async () => {
    writeSupervisorArtifact();
    const { writeAutoSpawnOnFinalizeFlag } = await import('../planning/auto-spawn-consent.js');
    const { spawnAgent } = await import('../agents.js');
    await writeAutoSpawnOnFinalizeFlag('PAN-1405', true, { hostOverride: true });
    await writeAutoSpawnOnFinalizeFlag('PAN-1405', true, { hostOverride: false });
    const state = await spawnAgent({
      issueId: 'PAN-1405', workspace, role: 'work', model: 'claude-sonnet-4-6',
      startedBy: 'planning-auto-handoff', autoSpawnConsentRequired: true,
    });
    expect(state.hostOverride).toBeUndefined();
  });

  it('keeps the caller model and leaves consent granted for an operator-started spawnAgent (PAN-3022)', async () => {
    writeSupervisorArtifact();
    const { writeAutoSpawnOnFinalizeFlag, readAutoSpawnOnFinalizeFlagAsync } = await import('../planning/auto-spawn-consent.js');
    const { spawnAgent } = await import('../agents.js');
    await writeAutoSpawnOnFinalizeFlag('PAN-1405', true, { workModel: 'claude-opus-5-5' });

    const state = await spawnAgent({
      issueId: 'PAN-1405',
      workspace,
      role: 'work',
      model: 'claude-sonnet-4-6',
      startedBy: 'operator:cli:pan-start',
    });

    expect(state.model).toBe('claude-sonnet-4-6');
    await expect(readAutoSpawnOnFinalizeFlagAsync('PAN-1405')).resolves.toBe(true);
  });

  it('pins and persists a fresh Claude work-agent session before hooks run', async () => {
    writeSupervisorArtifact();
    const { spawnAgent } = await import('../agents.js');

    const state = await spawnAgent({
      issueId: 'PAN-1409',
      workspace,
      role: 'work',
      model: 'claude-sonnet-4-6',
    });

    const agentDir = join(tmpHome, 'agents', 'agent-pan-1409');
    const persisted = JSON.parse(readFileSync(join(agentDir, 'state.json'), 'utf8')) as AgentState;
    const history = readFileSync(join(agentDir, 'sessions.json'), 'utf8').trim().split('\n').map(
      (line) => JSON.parse(line) as { sessionId: string; source: string },
    );
    const sessionId = history[0]?.sessionId;
    const launcher = readFileSync(join(agentDir, 'launcher.sh'), 'utf8');
    const lifecycle = readFileSync(join(agentDir, 'lifecycle.log'), 'utf8');

    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(state.sessionId).toBe(sessionId);
    expect(persisted.sessionId).toBe(sessionId);
    expect(history).toEqual([expect.objectContaining({ sessionId, source: 'launcher' })]);
    expect(launcher).toContain(`--session-id '${sessionId}'`);
    expect(lifecycle).toContain(`session identity allocated: harness=claude-code sessionId=${sessionId}`);
    expect(lifecycle).toContain('indexPersisted=true');
    expect(lifecycle).toContain(`launcher session pinned: sessionId=${sessionId}`);
    expect(emitAgentEventMock).toHaveBeenCalledWith(
      'agent-pan-1409',
      expect.objectContaining({
        kind: 'model_set',
        claudeSessionId: sessionId,
        sessionHarness: 'claude-code',
      }),
    );
  });

  it('persists the caller-supplied effort and source on AgentState and the launcher (PAN-4253)', async () => {
    writeSupervisorArtifact();
    const { spawnAgent } = await import('../agents.js');

    await spawnAgent({
      issueId: 'PAN-4253',
      workspace,
      role: 'work',
      model: 'claude-opus-5-5',
      effort: 'max',
      effortSource: 'role',
    });

    const agentDir = join(tmpHome, 'agents', 'agent-pan-4253');
    const persisted = JSON.parse(readFileSync(join(agentDir, 'state.json'), 'utf8')) as AgentState;
    const launcher = readFileSync(join(agentDir, 'launcher.sh'), 'utf8');

    expect(persisted.effort).toBe('max');
    expect(persisted.effortSource).toBe('role');
    expect(launcher).toContain('--effort max');
  });

  it('writes no effort key on AgentState when spawnAgent is not given one (PAN-4253)', async () => {
    writeSupervisorArtifact();
    const { spawnAgent } = await import('../agents.js');

    await spawnAgent({
      issueId: 'PAN-4254',
      workspace,
      role: 'work',
      model: 'claude-opus-5-5',
    });

    const agentDir = join(tmpHome, 'agents', 'agent-pan-4254');
    const raw = JSON.parse(readFileSync(join(agentDir, 'state.json'), 'utf8')) as Record<string, unknown>;

    expect('effort' in raw).toBe(false);
    expect('effortSource' in raw).toBe(false);
  });

  it.each(['review', 'test', 'worker'] as const)(
    'role-file runs honor an explicit effort over the roles/%s.md frontmatter (PAN-4256)',
    async (role) => {
      writeSupervisorArtifact();
      const { spawnRun } = await import('../agents.js');
      const agentId = role === 'worker' ? 'agent-pan-1405-worker-1' : undefined;

      await spawnRun('PAN-1405', role, {
        workspace,
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        effortSource: 'role',
        ...(agentId ? { agentId, registerConversation: false } : {}),
      });

      const resolvedAgentId = agentId ?? `agent-pan-1405-${role}`;
      const agentDir = join(tmpHome, 'agents', resolvedAgentId);
      const launcher = readFileSync(join(agentDir, 'launcher.sh'), 'utf8');
      const persisted = JSON.parse(readFileSync(join(agentDir, 'state.json'), 'utf8')) as AgentState;

      expect(launcher).toContain('--effort medium');
      expect(launcher).not.toContain('--effort high');
      expect(persisted.effort).toBe('medium');
      expect(persisted.effortSource).toBe('role');
    },
  );

  it('gives claude-code role runs the overdeck MCP server with one allow-list (PAN-4932)', async () => {
    writeSupervisorArtifact();
    const { spawnRun } = await import('../agents.js');

    await spawnRun('PAN-1405', 'review', { workspace, model: 'claude-sonnet-4-6' });
    await spawnRun('PAN-1405', 'worker', { workspace, model: 'claude-sonnet-4-6', agentId: 'agent-pan-1405-worker-9', registerConversation: false });

    const reviewDir = join(tmpHome, 'agents', 'agent-pan-1405-review');
    const review = readFileSync(join(reviewDir, 'launcher.sh'), 'utf8');
    expect(review).toContain(`--mcp-config='${join(reviewDir, 'overdeck-mcp.json')}'`);
    const allowLists = review.match(/--allowedTools[= ]'?[^ ]*/g) ?? [];
    expect(allowLists).toHaveLength(1);
    expect(allowLists[0]).toContain('mcp__overdeck');
    expect(review).not.toContain('odk_');

    const workerDir = join(tmpHome, 'agents', 'agent-pan-1405-worker-9');
    const worker = readFileSync(join(workerDir, 'launcher.sh'), 'utf8');
    expect(worker).toContain(`--mcp-config='${join(workerDir, 'overdeck-mcp.json')}'`);
    expect(worker).toContain('--allowedTools=mcp__overdeck');
  });

  it('persists provider-default harnesses from resolveHarness for OpenAI and Kimi work agents', async () => {
    writeSupervisorArtifact();
    process.env.KIMI_API_KEY = 'test-kimi-key';
    try {
      const { spawnAgent } = await import('../agents.js');

      const openaiState = await spawnAgent({
        issueId: 'PAN-1406',
        workspace,
        role: 'work',
        model: 'gpt-5.5',
      });
      const kimiState = await spawnAgent({
        issueId: 'PAN-1407',
        workspace,
        role: 'work',
        model: 'k3.1-pro',
      });

      expect(openaiState.harness).toBe('codex');
      expect(openaiState.lastActivity).toBeUndefined();
      expect(openaiState.costSoFar).toBeUndefined();
      expect(kimiState.harness).toBe('ohmypi');
      expect(kimiState.lastActivity).toEqual(expect.any(String));
      expect(kimiState.costSoFar).toBeUndefined();
      expect(resolveHarnessMock).toHaveBeenCalledWith({ explicit: undefined, role: 'work', model: 'gpt-5.5' });
      expect(resolveHarnessMock).toHaveBeenCalledWith({ explicit: undefined, role: 'work', model: 'k3.1-pro' });
      expect(prepareHarnessLaunchMock).toHaveBeenCalledWith('codex', { model: 'gpt-5.5' });
      expect(prepareHarnessLaunchMock).toHaveBeenCalledWith('ohmypi', { model: 'k3.1-pro' });
    } finally {
      delete process.env.KIMI_API_KEY;
    }
  });

  it('gives a gpt-5.5 work agent the overdeck MCP server with approve mode (PAN-4933)', async () => {
    writeSupervisorArtifact();
    const { spawnAgent } = await import('../agents.js');
    const { listAccessTokens } = await import('../access-tokens.js');

    const state = await spawnAgent({
      issueId: 'PAN-4933',
      workspace,
      role: 'work',
      model: 'gpt-5.5',
    });

    const call = initCodexHomeMock.mock.calls.find(([, opts]) => (opts as { mcpServers?: Record<string, unknown> })?.mcpServers?.overdeck);
    expect(call).toBeDefined();
    const overdeck = (call![1] as { mcpServers: Record<string, { env: Record<string, string>; defaultToolsApprovalMode: string }> }).mcpServers.overdeck;
    expect(overdeck.env.OVERDECK_MCP_TOKEN_FILE).toBe(join(tmpHome, 'agent-tokens', 'agent', state.id, 'mcp-token'));
    expect(overdeck.defaultToolsApprovalMode).toBe('approve');

    const tokens = await listAccessTokens();
    expect(tokens.filter((t) => t.agentId === state.id && t.role === 'work' && !t.revokedAt)).toHaveLength(1);
  });

  it('gives a gpt-5.5 review run the overdeck MCP server for its own token (PAN-4933)', async () => {
    const { spawnRun } = await import('../agents.js');
    const { listAccessTokens } = await import('../access-tokens.js');

    const state = await spawnRun('PAN-1405', 'review', { workspace, model: 'gpt-5.5' });

    const call = initCodexHomeMock.mock.calls.find(([, opts]) => (opts as { mcpServers?: Record<string, unknown> })?.mcpServers?.overdeck);
    expect(call).toBeDefined();
    const overdeck = (call![1] as { mcpServers: Record<string, { env: Record<string, string> }> }).mcpServers.overdeck;
    expect(overdeck.env.OVERDECK_MCP_TOKEN_FILE).toBe(join(tmpHome, 'agent-tokens', 'agent', state.id, 'mcp-token'));

    const tokens = await listAccessTokens();
    expect(tokens.filter((t) => t.agentId === state.id && t.role === 'review' && !t.revokedAt)).toHaveLength(1);
  });

  it('persists fresh work-agent session origin when the tmux session is created', async () => {
    writeSupervisorArtifact();
    const { spawnAgent } = await import('../agents.js');

    await spawnAgent({
      issueId: 'PAN-1408',
      workspace,
      role: 'work',
      model: 'gpt-5.5',
    });

    expect(emitAgentEventMock).toHaveBeenCalledWith(
      'agent-pan-1408',
      expect.objectContaining({
        kind: 'model_set',
        model: 'unknown',
        sessionModel: 'gpt-5.5',
        sessionHarness: 'codex',
      }),
    );
  });

  it('claims planning consent for fresh autonomous spawnRun work launches', async () => {
    writeSupervisorArtifact();
    const { writeAutoSpawnOnFinalizeFlag, readAutoSpawnOnFinalizeFlagAsync } = await import('../planning/auto-spawn-consent.js');
    const { spawnRun } = await import('../agents.js');
    await writeAutoSpawnOnFinalizeFlag('PAN-1405', true);

    await spawnRun('PAN-1405', 'work', {
      workspace,
      model: 'claude-sonnet-4-6',
      startedBy: 'reactive-lifecycle',
      autoSpawnConsentRequired: true,
    });

    await expect(readAutoSpawnOnFinalizeFlagAsync('PAN-1405')).resolves.toBe(false);
  });

  it('applies the consent work model over the caller model for a consent-bearing spawnRun (PAN-3022)', async () => {
    writeSupervisorArtifact();
    const { writeAutoSpawnOnFinalizeFlag } = await import('../planning/auto-spawn-consent.js');
    const { spawnRun } = await import('../agents.js');
    await writeAutoSpawnOnFinalizeFlag('PAN-1405', true, { workModel: 'claude-opus-5-5' });

    const state = await spawnRun('PAN-1405', 'work', {
      workspace,
      model: 'claude-sonnet-4-6',
      startedBy: 'reactive-lifecycle',
      autoSpawnConsentRequired: true,
    });

    expect(state.model).toBe('claude-opus-5-5');
  });

  it('does not inspect planning consent for specialist spawnRun launches', async () => {
    const consentDir = join(tmpHome, 'agents', 'planning-pan-1405');
    mkdirSync(consentDir, { recursive: true });
    writeFileSync(join(consentDir, 'auto-spawn-on-finalize.json'), '{invalid-json');
    const { spawnRun } = await import('../agents.js');

    await expect(spawnRun('PAN-1405', 'review', {
      workspace,
      model: 'gpt-5.5',
      startedBy: 'reactive-lifecycle',
    })).resolves.toMatchObject({ role: 'review' });
  });

  it('never threads legacy flywheel run-id env into spawnRun work agents', async () => {
    const supervisorScriptPath = writeSupervisorArtifact();
    const { spawnRun } = await import('../agents.js');

    await spawnRun('PAN-1405', 'work', {
      workspace,
      model: 'claude-sonnet-4-6',
    });

    const agentDir = join(tmpHome, 'agents', 'agent-pan-1405');
    const launcher = readFileSync(join(agentDir, 'launcher.sh'), 'utf8');
    expect(launcher).toContain(`exec node '${supervisorScriptPath}' claude`);
    expect(launcher).not.toContain('OVERDECK_FLYWHEEL_RUN_ID');
    expect(launcher).not.toContain('OVERDECK_FLYWHEEL_AGENT_ROLE');
    const sessionOptions = createSessionMock.mock.calls[0][3] as { env: Record<string, string> };
    expect(sessionOptions.env.OVERDECK_FLYWHEEL_RUN_ID).toBeUndefined();
    expect(sessionOptions.env.OVERDECK_FLYWHEEL_AGENT_ROLE).toBeUndefined();
  });

  it('records the role run\'s backend pane in its state, as spawnAgent does (PAN-3923)', async () => {
    // stopAgent falls back to the recorded pane once a Herdr restore has
    // dropped the pane's tokens, so a role run needs it as much as a work agent.
    const { spawnRun, getAgentState } = await import('../agents.js');

    await spawnRun('PAN-1405', 'review', { workspace, model: 'gpt-5.5' });

    expect(getAgentState('agent-pan-1405-review')).toMatchObject({
      backend: 'tmux',
      paneId: expect.any(String),
      terminalId: expect.any(String),
    });
  });

  // PAN-3923 review (F2): both roles sit idle at their prompt on Herdr while
  // their work is in progress. A re-dispatch of the role (reDispatchVerification,
  // the tier hooks' ensureSupervisor) must refuse, never reap them.
  it('refuses a re-dispatch over an idle review parent or tier supervisor on Herdr, and never stops them', async () => {
    const isAliveMock = vi.fn(async () => ({ alive: true as const, paneAlive: true as const, backendState: 'idle' as const }));
    vi.doMock('../terminal-backends/launch.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../terminal-backends/launch.js')),
      agentPaneExists: vi.fn(async () => true),
    }));
    vi.doMock('../agents/liveness.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../agents/liveness.js')),
      isAlive: isAliveMock,
      // Work activity long stale: only the role allowlist keeps them.
      idleAgeMs: vi.fn(() => 60 * 60_000),
    }));
    vi.resetModules();
    const { spawnRun, saveAgentStateSync } = await import('../agents.js');
    saveAgentStateSync(baseState({ id: 'agent-pan-1405-review', role: 'review', status: 'running', reviewRunId: 'run-1' }));
    saveAgentStateSync(baseState({
      id: 'agent-pan-1405-review-supervisor', role: 'review', status: 'running', reviewSubRole: 'supervisor',
    }));

    await expect(spawnRun('PAN-1405', 'review', { workspace, model: 'claude-sonnet-4-6' }))
      .rejects.toThrow('Role run agent-pan-1405-review already running');
    await expect(spawnRun('PAN-1405', 'review', {
      workspace, model: 'claude-sonnet-4-6', agentId: 'agent-pan-1405-review-supervisor', subRole: 'supervisor',
    })).rejects.toThrow('Role run agent-pan-1405-review-supervisor already running');

    expect(isAliveMock).toHaveBeenCalledWith('agent-pan-1405-review');
    expect(isAliveMock).toHaveBeenCalledWith('agent-pan-1405-review-supervisor');
    expect(stopAgentMock).not.toHaveBeenCalled();
    expect(createSessionMock).not.toHaveBeenCalled();
    vi.doUnmock('../terminal-backends/launch.js');
    vi.doUnmock('../agents/liveness.js');
  });

  // PAN-3923 review 2 (positive control for the refusal above): a finished
  // sequencer — idle at its prompt on two probes with stale work activity — is
  // reaped through stopAgent and relaunched by the real spawnRun.
  it('reaps a finished sequencer idle on Herdr and relaunches it', async () => {
    // The id and call shape startSequencerAgent uses (sequencer-agent.ts).
    const agentId = 'sequencer-runner';
    const isAliveMock = vi.fn(async () => ({ alive: true as const, paneAlive: true as const, backendState: 'idle' as const }));
    // Present at dispatch, gone once the reap has stopped it.
    const agentPaneExistsMock = vi.fn(async () => stopAgentMock.mock.calls.length === 0);
    vi.doMock('../terminal-backends/launch.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../terminal-backends/launch.js')),
      agentPaneExists: agentPaneExistsMock,
    }));
    vi.doMock('../agents/liveness.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../agents/liveness.js')),
      isAlive: isAliveMock,
      idleAgeMs: vi.fn(() => 60 * 60_000),
    }));
    vi.resetModules();
    // Skip only the 5 s wait before the second probe; every other timer is real.
    const realSetTimeout = globalThis.setTimeout;
    const reprobeWaits: number[] = [];
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      handler: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (ms === 5_000) reprobeWaits.push(ms);
      return realSetTimeout(handler, ms === 5_000 ? 0 : ms, ...args);
    }) as typeof setTimeout);
    try {
      const { spawnRun, saveAgentStateSync } = await import('../agents.js');
      saveAgentStateSync(baseState({ id: agentId, issueId: agentId, role: 'sequencer', status: 'running' }));

      await spawnRun(agentId, 'sequencer', { agentId, workspace, model: 'claude-sonnet-4-6', prompt: 'rank the backlog' });

      expect(reprobeWaits).toEqual([5_000]);
      expect(isAliveMock.mock.calls.filter(([id]) => id === agentId)).toHaveLength(2);
      expect(stopAgentMock).toHaveBeenCalledWith(agentId);
      expect(createSessionMock).toHaveBeenCalledWith(agentId, workspace, expect.any(String), expect.anything());
      expect(stopAgentMock.mock.invocationCallOrder[0]).toBeLessThan(createSessionMock.mock.invocationCallOrder[0]);
    } finally {
      setTimeoutSpy.mockRestore();
      vi.doUnmock('../terminal-backends/launch.js');
      vi.doUnmock('../agents/liveness.js');
    }
  });

  it('persists fresh role-run session origin beside the Claude session id', async () => {
    const { spawnRun } = await import('../agents.js');

    await spawnRun('PAN-1405', 'review', {
      workspace,
      model: 'gpt-5.5',
    });

    expect(emitAgentEventMock).toHaveBeenCalledWith(
      'agent-pan-1405-review',
      expect.objectContaining({
        kind: 'model_set',
        model: 'unknown',
        claudeSessionId: expect.any(String),
        sessionModel: 'gpt-5.5',
        sessionHarness: 'codex',
      }),
    );
    expect(createSessionMock).toHaveBeenCalledWith(
      'agent-pan-1405-review',
      workspace,
      expect.any(String),
      expect.objectContaining({
        env: expect.objectContaining({ OVERDECK_AGENT_STARTED_BY: 'test:agents-spawn-supervisor' }),
      }),
    );
  });

  it('PAN-3920: launches a codex worker with its parent, the read-only guard, and a post-launch brief', async () => {
    const { spawnRun } = await import('../agents.js');
    const agentId = 'agent-pan-1405-worker-1';
    mkdirSync(join(tmpHome, 'agents', agentId), { recursive: true });

    await spawnRun('PAN-1405', 'worker', {
      workspace,
      agentId,
      model: 'gpt-5.5',
      harness: 'codex',
      prompt: 'Review the diff and report.',
      parentId: 'conv-orchestrator',
      gitGuardMode: 'read-only',
      registerConversation: false,
      startedBy: 'pan-worker',
    });

    // Codex reads no prompt file on this path: the brief goes in after launch, sent as the parent.
    expect(existsSync(join(tmpHome, 'agents', agentId, 'initial-prompt.md'))).toBe(false);
    expect(deliverAgentMessageMock).toHaveBeenCalledWith(
      agentId,
      expect.stringContaining('Review the diff and report.'),
      'spawnRun:initial-prompt',
      undefined,
      { sender: { id: 'conv-orchestrator' } },
    );
    const persisted = JSON.parse(readFileSync(join(tmpHome, 'agents', agentId, 'state.json'), 'utf8')) as AgentState;
    expect(persisted).toMatchObject({ role: 'worker', parentId: 'conv-orchestrator', startedBy: 'pan-worker' });
    const launcher = readFileSync(join(tmpHome, 'agents', agentId, 'launcher.sh'), 'utf8');
    expect(launcher).toContain('This worker is read-only');
    // The pane launches in the worker's own directory.
    expect(createSessionMock).toHaveBeenCalledWith(agentId, workspace, expect.any(String), expect.anything());
  });

  it('PAN-7018: stops a codex worker whose host never became ready, so no unbriefed agent stays up', async () => {
    waitForPromptReadyMock.mockRejectedValueOnce(new Error('Timed out waiting for Codex app-server readiness'));
    const { spawnRun } = await import('../agents.js');
    const agentId = 'agent-pan-1405-worker-3';
    mkdirSync(join(tmpHome, 'agents', agentId), { recursive: true });

    await expect(spawnRun('PAN-1405', 'worker', {
      workspace,
      agentId,
      model: 'gpt-5.5',
      harness: 'codex',
      prompt: 'Review the diff and report.',
      gitGuardMode: 'read-only',
      registerConversation: false,
      startedBy: 'pan-worker',
    })).rejects.toThrow('Timed out waiting for Codex app-server readiness');

    expect(stopAgentMock).toHaveBeenCalledWith(agentId);
    expect(deliverAgentMessageMock).not.toHaveBeenCalled();
  });

  it.each([
    { stated: 'default' as const, readOnly: false },
    { stated: undefined, readOnly: true },
  ])('PAN-6872: a first worker launch, before worker.json exists, follows the stated guard mode ($stated)', async ({ stated, readOnly }) => {
    const { spawnRun } = await import('../agents.js');
    const agentId = 'agent-pan-1405-worker-2';
    mkdirSync(join(tmpHome, 'agents', agentId), { recursive: true });

    await spawnRun('PAN-1405', 'worker', {
      workspace,
      agentId,
      model: 'gpt-5.5',
      harness: 'codex',
      prompt: 'Make the change and report.',
      gitGuardMode: stated,
      registerConversation: false,
      startedBy: 'pan-worker',
    });

    expect(existsSync(join(tmpHome, 'agents', agentId, 'worker.json'))).toBe(false);
    const launcher = readFileSync(join(tmpHome, 'agents', agentId, 'launcher.sh'), 'utf8');
    expect(launcher.includes('This worker is read-only')).toBe(readOnly);
  });

  it.each(['acp', 'opencode'] as const)('stops and rejects a %s role when its initial prompt fails', async (harness) => {
    deliverAgentMessageMock.mockRejectedValueOnce(new Error('provider rejected prompt'));
    const { spawnRun } = await import('../agents.js');

    await expect(spawnRun('PAN-1405', 'review', {
      workspace,
      model: harness === 'opencode' ? 'opencode/kimi-k3' : 'k3.1-pro',
      harness,
      prompt: 'review the change',
    })).rejects.toThrow('Agent agent-pan-1405-review kickoff delivery failed: provider rejected prompt');

    expect(waitForPromptReadyMock).toHaveBeenCalledWith('agent-pan-1405-review', harness, 30);
    expect(stopAgentMock).toHaveBeenCalledWith('agent-pan-1405-review');
    const persisted = JSON.parse(
      readFileSync(join(tmpHome, 'agents', 'agent-pan-1405-review', 'state.json'), 'utf8'),
    ) as AgentState;
    expect(persisted.status).toBe('starting');
  });

  // PAN-4506: the terminal backend answers a malformed kickoff with
  // `ok:false, failure: 'invalid_request: …'` — Herdr's serde_json rejecting a
  // lone surrogate in the wire payload. Unlike an ordinary refusal, this must
  // fail the spawn loudly and tear the agent down, or the stall detector
  // re-dispatches the same doomed text forever.
  it('fails the kickoff for claude-code when the backend rejects it as invalid_request, and stops the agent (PAN-4506)', async () => {
    vi.doUnmock('../agents/termination.js');
    vi.resetModules();
    deliverAgentMessageMock.mockResolvedValueOnce({
      ok: false,
      path: 'tmux',
      failure: 'invalid_request: invalid request: unexpected end of hex escape at line 1 column 4021',
    });
    const { spawnRun } = await import('../agents.js');

    await expect(spawnRun('PAN-1405', 'review', {
      workspace,
      model: 'claude-sonnet-4-6',
      prompt: 'review the change',
    })).rejects.toThrow('kickoff rejected by the terminal backend: invalid_request');

    const persisted = JSON.parse(
      readFileSync(join(tmpHome, 'agents', 'agent-pan-1405-review', 'state.json'), 'utf8'),
    ) as AgentState;
    expect(persisted.status).toBe('stopped');
  });

  it('leaves today\'s behavior alone for an ordinary claude-code refusal (not invalid_request)', async () => {
    deliverAgentMessageMock.mockResolvedValueOnce({ ok: false, path: 'tmux', failure: 'refused: guard' });
    const { spawnRun } = await import('../agents.js');

    await expect(spawnRun('PAN-1405', 'review', {
      workspace,
      model: 'claude-sonnet-4-6',
      prompt: 'review the change',
    })).resolves.toMatchObject({ role: 'review' });
    expect(stopAgentMock).not.toHaveBeenCalled();
  });

  it('preserves role-run session origin on resume by not rewriting origin fields', async () => {
    const { spawnRun } = await import('../agents.js');

    await spawnRun('PAN-1405', 'review', {
      workspace,
      model: 'k3.1-pro',
      resumeSessionId: 'existing-session',
    });

    expect(emitAgentEventMock).toHaveBeenCalledWith(
      'agent-pan-1405-review',
      expect.objectContaining({
        kind: 'model_set',
        model: 'unknown',
        claudeSessionId: 'existing-session',
      }),
    );
    const modelSetCall = emitAgentEventMock.mock.calls.find(([, event]) => event.kind === 'model_set');
    expect(modelSetCall?.[1]).not.toHaveProperty('sessionModel');
    expect(modelSetCall?.[1]).not.toHaveProperty('sessionHarness');
  });

  it('never threads legacy flywheel run-id env into the flywheel orchestrator launch', async () => {
    const { spawnRun } = await import('../agents.js');

    await spawnRun('RUN-777', 'flywheel', {
      agentId: 'flywheel-orchestrator',
      workspace,
      model: 'claude-opus-4-7',
      allowHost: true,
      startedBy: 'flywheel:conv-flywheel',
    });

    const agentDir = join(tmpHome, 'agents', 'flywheel-orchestrator');
    const launcher = readFileSync(join(agentDir, 'launcher.sh'), 'utf8');
    expect(launcher).not.toContain('OVERDECK_FLYWHEEL_RUN_ID');
    expect(launcher).not.toContain('OVERDECK_FLYWHEEL_AGENT_ROLE');
    const sessionOptions = createSessionMock.mock.calls[0][3] as { env: Record<string, string> };
    expect(sessionOptions.env.OVERDECK_FLYWHEEL_RUN_ID).toBeUndefined();
    expect(sessionOptions.env.OVERDECK_FLYWHEEL_AGENT_ROLE).toBeUndefined();
  });

  it('spawns a knowledge role as a specialist live session without requiring a work checklist', async () => {
    writeSupervisorArtifact();
    const { spawnRun } = await import('../agents.js');

    const state = await spawnRun('PAN-2468', 'knowledge', {
      workspace,
      model: 'claude-sonnet-4-6',
    });

    expect(state.id).toBe('agent-pan-2468-knowledge');
    expect(state.role).toBe('knowledge');
    expect(createSessionMock).toHaveBeenCalledWith(
      'agent-pan-2468-knowledge',
      workspace,
      expect.stringContaining('launcher.sh'),
      expect.any(Object),
    );
  });

  it('writes Channels MCP config and bridge token when the MCP override is enabled', async () => {
    vi.useFakeTimers();
    try {
      channelsMcpEnabled = true;
      capturePaneText = 'WARNING: Loading development channels';
      writeSupervisorArtifact();
      const { spawnAgent } = await import('../agents.js');

      const state = await spawnAgent({
        issueId: 'PAN-1405',
        workspace,
        role: 'work',
        model: 'claude-sonnet-4-6',
      });

      const agentDir = join(tmpHome, 'agents', 'agent-pan-1405');
      const launcher = readFileSync(join(agentDir, 'launcher.sh'), 'utf8');
      const persisted = JSON.parse(readFileSync(join(agentDir, 'state.json'), 'utf8'));
      // PAN-8345: the dismissal loads its pane backend first, so wait for its key press.
      await eventually(() => expect(sendRawKeystrokeMock).toHaveBeenCalled());
      expect(existsSync(join(workspace, '.pan', 'agent-mcp.json'))).toBe(true);
      expect(existsSync(join(tmpHome, 'bridge-tokens', 'agent-pan-1405.token'))).toBe(true);
      expect(state.channelsEnabled).toBe(true);
      expect(persisted.channelsEnabled).toBe(true);
      expect(launcher).toContain(`--mcp-config '${join(workspace, '.pan', 'agent-mcp.json')}'`);
      expect(launcher).toContain('--dangerously-load-development-channels');
      expect(sendRawKeystrokeMock).toHaveBeenCalledWith(
        'agent-pan-1405',
        'Enter',
        'channels:dismiss-dev-dialog',
      );
      capturePaneText = '';
      await vi.advanceTimersByTimeAsync(150);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails before launcher or tmux creation when the supervisor artifact is missing', async () => {
    const { spawnAgent } = await import('../agents.js');

    await expect(spawnAgent({
      issueId: 'PAN-1405',
      workspace,
      role: 'work',
      model: 'claude-sonnet-4-6',
    })).rejects.toThrow('pty-supervisor build artifact missing — run `npm run build`.');

    const agentDir = join(tmpHome, 'agents', 'agent-pan-1405');
    expect(createSessionMock).not.toHaveBeenCalled();
    expect(existsSync(join(agentDir, 'launcher.sh'))).toBe(false);
    expect(existsSync(join(agentDir, 'pty-token'))).toBe(false);
  });
});


describe('Muse lifecycle review regressions', () => {
  beforeEach(() => {
    mkdirSync(join(packageRootDir, 'roles'), { recursive: true });
    for (const role of ['work', 'review']) writeFileSync(join(packageRootDir, 'roles', `${role}.md`), `Act as ${role}.`);
  });
  it('rejects a role launch that never reaches the Muse prompt', async () => {
    writeSupervisorArtifact();
    waitForPromptReadyMock.mockResolvedValue(false);
    const { spawnRun } = await import('../agents.js');
    await expect(spawnRun('PAN-1405', 'review', {
      workspace, model: 'muse-spark-1.3', harness: 'muse', prompt: 'Review this change',
    })).rejects.toThrow('did not become ready within 60s');
    expect(waitForPromptReadyMock).toHaveBeenCalledWith('agent-pan-1405-review', 'muse', 60);
    expect(deliverAgentMessageMock).not.toHaveBeenCalled();
    const persisted = JSON.parse(readFileSync(join(tmpHome, 'agents', 'agent-pan-1405-review', 'state.json'), 'utf8'));
    expect(persisted.status).toBe('starting');
  });

  it.each([true, false])('recovers native Muse without API keys (ready=%s)', async ready => {
    writeSupervisorArtifact();
    waitForPromptReadyMock.mockResolvedValue(ready);
    const { saveAgentStateSync } = await import('../agents/agent-state.js');
    deliverInitialPromptWithRetryMock.mockResolvedValue({ ok: true, path: 'supervisor' });
    const kickoff = deliverInitialPromptWithRetryMock;
    const recMod = await import('../agents/recovery.js');
    const { recoverAgent } = recMod;
    const { museDataHome } = await import('../runtimes/storage/muse.js');
    const state = baseState({ harness: 'muse', model: 'muse-spark-1.3-contributor', status: 'stopped' });
    saveAgentStateSync(state);
    const nativeId = '01a081d0-8263-7782-b2ef-0c7f4e1b948c';
    const nativeDir = join(museDataHome(state.id), 'muse', 'sessions', '2026', '09', '08', nativeId);
    mkdirSync(nativeDir, { recursive: true });
    writeFileSync(join(nativeDir, 'session.jsonl'), '{}\n');
    const recovery = recoverAgent(state.id);
    if (ready) await expect(recovery).resolves.toMatchObject({ action: 'respawned', state: { status: 'running' } });
    else await expect(recovery).rejects.toThrow('Muse recovery readiness timed out');
    const launcher = readFileSync(join(tmpHome, 'agents', state.id, 'launcher.sh'), 'utf8');
    expect(launcher).toContain(`resume '${nativeId}'`);
    expect(launcher).toContain('XDG_DATA_HOME=');
    expect(launcher).toContain(museDataHome(state.id));
    expect(launcher).toContain('pty-supervisor.js');
    expect(launcher).not.toContain('--resume');
    expect(waitForPromptReadyMock).toHaveBeenCalledWith(state.id, 'muse', 60);
    if (ready) expect(kickoff).toHaveBeenCalledWith(state.id, expect.any(String), 'recoverAgent:muse-recovery-prompt');
    else {
      expect(kickoff).not.toHaveBeenCalled();
      expect(stopAgentMock).toHaveBeenCalledWith(state.id);
    }
  });
});

describe('Prime Agent work launch (PAN-3668 WI-12)', () => {
  let resolvePrimeAgentCredentialMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resolvePrimeAgentCredentialMock = vi.fn(async () => ({ provider: 'openai', envExports: { OPENAI_API_KEY: 'sk-prime-test' } }));
    vi.doMock('../prime-agent/provider-map.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../prime-agent/provider-map.js')),
      resolvePrimeAgentCredential: resolvePrimeAgentCredentialMock,
    }));
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock('../prime-agent/provider-map.js');
  });

  it('launches the Prime host with the credential in the pane env and delivers the prompt over the host', async () => {
    const { spawnAgent } = await import('../agents.js');

    await spawnAgent({
      issueId: 'PAN-1405',
      workspace,
      role: 'work',
      model: 'gpt-5.4',
      harness: 'prime-agent',
      prompt: 'Implement the next item.',
    });

    const agentDir = join(tmpHome, 'agents', 'agent-pan-1405');
    const launcher = readFileSync(join(agentDir, 'launcher.sh'), 'utf8');
    expect(launcher).toMatch(/exec node '.+\/dist\/prime-agent-host\.js' --agent 'agent-pan-1405'/);
    expect(launcher).toContain("--provider 'openai'");
    expect(launcher).not.toContain('sk-prime-test');
    expect(launcher).not.toContain('unset OPENAI_API_KEY');
    expect(existsSync(join(agentDir, 'prime-agent-context.md'))).toBe(true);
    expect(existsSync(join(agentDir, 'initial-prompt.md'))).toBe(false);
    expect(resolvePrimeAgentCredentialMock).toHaveBeenCalledWith('gpt-5.4', expect.anything());
    expect(createSessionMock).toHaveBeenCalledWith(
      'agent-pan-1405',
      workspace,
      `nice -n 10 -- bash ${join(agentDir, 'launcher.sh')}`,
      expect.objectContaining({ env: expect.objectContaining({ OPENAI_API_KEY: 'sk-prime-test' }) }),
    );
    expect(waitForPromptReadyMock).toHaveBeenCalledWith('agent-pan-1405', 'prime-agent', 30);
    expect(deliverAgentMessageMock).toHaveBeenCalledWith('agent-pan-1405', expect.stringContaining('Implement the next item.'), 'spawnAgent:initial-prompt');
    expect(waitForPromptReadyMock.mock.invocationCallOrder[0]).toBeLessThan(deliverAgentMessageMock.mock.invocationCallOrder[0]);
  });

  it('recovers a Prime agent by resuming its recorded session file', async () => {
    const { saveAgentStateSync } = await import('../agents/agent-state.js');
    const { recoverAgent } = await import('../agents/recovery.js');
    const state = baseState({ harness: 'prime-agent', model: 'gpt-5.4', status: 'stopped' });
    saveAgentStateSync(state);
    const agentDir = join(tmpHome, 'agents', state.id);
    const sessionFile = join(agentDir, 'prime-sessions', '01a0.jsonl');
    mkdirSync(join(agentDir, 'prime-sessions'), { recursive: true });
    writeFileSync(sessionFile, '{"type":"session"}\n');
    writeFileSync(join(agentDir, 'prime-agent-session-file'), `${sessionFile}\n`);
    writeFileSync(join(agentDir, 'prime-agent-session-id'), 'prime-session-1\n');

    await expect(recoverAgent(state.id)).resolves.toMatchObject({ action: 'respawned', state: { status: 'running' } });

    const launcher = readFileSync(join(agentDir, 'launcher.sh'), 'utf8');
    expect(launcher).toMatch(/dist\/prime-agent-host\.js' --agent 'agent-pan-1405'/);
    expect(launcher).toContain(`--resume '${sessionFile}'`);
    expect(deliverInitialPromptWithRetryMock).toHaveBeenCalledWith(state.id, expect.any(String), 'recoverAgent:prime-agent-recovery-prompt');
  });

  it('propagates a credential error before any pane is launched', async () => {
    resolvePrimeAgentCredentialMock.mockRejectedValue(new Error('Prime Agent cannot launch "gpt-5.4": no credential for Prime provider "openai".'));
    const { spawnAgent } = await import('../agents.js');

    await expect(spawnAgent({
      issueId: 'PAN-1405',
      workspace,
      role: 'work',
      model: 'gpt-5.4',
      harness: 'prime-agent',
      prompt: 'Implement the next item.',
    })).rejects.toThrow('no credential for Prime provider "openai"');
    expect(createSessionMock).not.toHaveBeenCalled();
  });
});

/**
 * PAN-5243: a duplicate start must never stop or kill a live or starting
 * agent. These drive the real spawnAgent against an in-memory Herdr: panes
 * keyed by live agent name, and a `stopAgent` that closes by name the way the
 * real one does — so a loser that stopped by name would visibly kill the winner.
 */
describe('spawnAgent duplicate start (PAN-5243)', () => {
  let panes: Map<string, string>;
  let launches: number;
  let launchGate: Promise<void> | null;
  let onLaunch: (() => void) | null;
  let launchFailure: (() => Error) | null;

  function mockHerdrLaunch(): void {
    panes = new Map();
    launches = 0;
    launchGate = null;
    onLaunch = null;
    launchFailure = null;
    stopAgentMock = vi.fn((agentId: string) => Effect.sync(() => { panes.delete(agentId); }));
    vi.doMock('../terminal-backends/launch.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../terminal-backends/launch.js')>();
      const { AgentNameTakenError } = await import('../terminal-backends/types.js');
      return {
        ...actual,
        resolveLaunchBackend: vi.fn(async () => ({ name: 'herdr' })),
        agentPaneExists: vi.fn(async (agentId: string) => panes.has(agentId)),
        closeBackendPane: vi.fn(async (pane: { agentName: string; paneId: string } | null) => {
          if (pane && panes.get(pane.agentName) === pane.paneId) panes.delete(pane.agentName);
        }),
        launchAgentPane: vi.fn(async (request: { agentId: string }) => {
          launches += 1;
          const paneId = `w1Y5:p${launches + 3}`;
          onLaunch?.();
          if (launchGate) await launchGate;
          if (launchFailure) throw launchFailure();
          if (panes.has(request.agentId)) throw new AgentNameTakenError(request.agentId, 'agent_name_taken');
          panes.set(request.agentId, paneId);
          return { backend: 'herdr', workspaceId: 'w1Y5', paneId, terminalId: `term_${paneId}`, agentName: request.agentId };
        }),
      };
    });
    vi.resetModules();
  }

  const startOptions = () => ({ issueId: 'PAN-1405', workspace, role: 'work' as const, model: 'claude-sonnet-4-6' });

  beforeEach(() => mockHerdrLaunch());

  it('leaves a live Herdr pane running and its state intact', async () => {
    const { spawnAgent, saveAgentStateSync, getAgentState } = await import('../agents.js');
    const { AgentAlreadyRunningError } = await import('../agents/start-claim.js');
    panes.set('agent-pan-1405', 'w1Y5:p3');
    saveAgentStateSync(baseState({ status: 'running', paneId: 'w1Y5:p3', sessionId: 'winner-session' }));

    const error = await spawnAgent(startOptions()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AgentAlreadyRunningError);
    expect((error as Error).message).toContain('already running');
    expect(panes.get('agent-pan-1405')).toBe('w1Y5:p3');
    expect(launches).toBe(0);
    expect(stopAgentMock).not.toHaveBeenCalled();
    expect(getAgentState('agent-pan-1405')).toMatchObject({ status: 'running', paneId: 'w1Y5:p3', sessionId: 'winner-session' });
  });

  it('ends a start racing the post-planning auto-start with exactly one agent', async () => {
    const { spawnAgent, getAgentState } = await import('../agents.js');
    const { AgentAlreadyRunningError, startClaimPath } = await import('../agents/start-claim.js');
    let openGate!: () => void;
    launchGate = new Promise<void>((resolve) => { openGate = resolve; });
    const firstLaunching = new Promise<void>((resolve) => { onLaunch = resolve; });

    const autoStart = spawnAgent(startOptions());
    await firstLaunching; // the auto-start is mid-launch: pane opened, name not yet bound
    const recoveryStart = await spawnAgent(startOptions()).catch((caught: unknown) => caught);
    openGate();
    const winner = await autoStart;

    expect(recoveryStart).toBeInstanceOf(AgentAlreadyRunningError);
    expect((recoveryStart as InstanceType<typeof AgentAlreadyRunningError>).phase).toBe('starting');
    expect(launches).toBe(1);
    expect([...panes.entries()]).toEqual([['agent-pan-1405', 'w1Y5:p4']]);
    expect(stopAgentMock).not.toHaveBeenCalled();
    expect(winner).toMatchObject({ status: 'running', paneId: 'w1Y5:p4' });
    expect(getAgentState('agent-pan-1405')).toMatchObject({ status: 'running', paneId: 'w1Y5:p4', sessionId: winner.sessionId });
    expect(existsSync(startClaimPath('agent-pan-1405'))).toBe(false);
  });

  it('reports a name taken by an unclaimed launch as already running without stopping it', async () => {
    const { spawnAgent, getAgentState } = await import('../agents.js');
    const { AgentAlreadyRunningError } = await import('../agents/start-claim.js');
    onLaunch = () => panes.set('agent-pan-1405', 'w1Y5:p3'); // another launcher binds the name first

    const error = await spawnAgent(startOptions()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AgentAlreadyRunningError);
    expect(panes.get('agent-pan-1405')).toBe('w1Y5:p3');
    expect(stopAgentMock).not.toHaveBeenCalled();
    expect(getAgentState('agent-pan-1405')?.lastFailureReason).toBeUndefined();
  });

  it('still records a real launch failure and does not stop by name when no pane of its own exists', async () => {
    const { spawnAgent, getAgentState } = await import('../agents.js');
    launchFailure = () => new Error('herdr detected no agent in pane w1Y5:p4 within 60000ms');

    await expect(spawnAgent(startOptions())).rejects.toThrow('herdr detected no agent');

    expect(stopAgentMock).not.toHaveBeenCalled();
    expect(getAgentState('agent-pan-1405')).toMatchObject({ status: 'stopped', lastFailureReason: expect.stringContaining('launch failed') });
  });

  it('reclaims a stale start claim left by a dead pid', async () => {
    const { spawnSync } = await import('node:child_process');
    const { spawnAgent } = await import('../agents.js');
    const { startClaimPath } = await import('../agents/start-claim.js');
    const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
    mkdirSync(join(tmpHome, 'agents', 'agent-pan-1405'), { recursive: true });
    writeFileSync(startClaimPath('agent-pan-1405'), JSON.stringify({ pid: deadPid, claimedAt: new Date().toISOString(), token: 'crashed-start' }));

    await expect(spawnAgent(startOptions())).resolves.toMatchObject({ status: 'running', paneId: 'w1Y5:p4' });
    expect(existsSync(startClaimPath('agent-pan-1405'))).toBe(false);
  });
});
