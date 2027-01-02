/**
 * PAN-3921 FR-2/FR-3/FR-4: conversations launch through the terminal-backend
 * launch door, stamped with the conversation's tokens, and the PTY supervisor
 * wraps the harness only on tmux.
 */
import { Effect } from 'effect';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PlacePane } from '../conversation-runtime.js';
import type { AgentPaneRef, PaneTokens, StartAgentSpec, TerminalBackend } from '../../terminal-backends/types.js';

const launcherConfigs = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const writePtyToken = vi.hoisted(() => vi.fn(async () => {}));
const setOption = vi.hoisted(() => vi.fn(() => Effect.succeed(undefined)));
const closeConversationPane = vi.hoisted(() => vi.fn(async () => {}));
const claudeSystemPromptFiles = vi.hoisted(() => vi.fn(async (): Promise<string[]> => []));
const initCodexHomeMock = vi.hoisted(() => vi.fn());

vi.mock('../../harness-binary.js', () => ({
  prepareHarnessLaunch: vi.fn(async () => ({ binaryPath: '/usr/bin/claude', pathExport: "export PATH='/usr/bin':\"$PATH\"" })),
}));
const ensureAutoApproveHookReady = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../agents/hook-readiness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/hook-readiness.js')>()),
  ensureAutoApproveHookReady,
}));
vi.mock('../../launcher-generator.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../launcher-generator.js')>()),
  generateLauncherScript: vi.fn((config: Record<string, unknown>) => {
    launcherConfigs.push(config);
    return '#!/bin/bash\n';
  }),
}));
vi.mock('../../pty-token.js', () => ({ writePtyToken }));
vi.mock('../../channels/pty-supervisor-locate.js', () => ({
  resolvePtySupervisorScriptPath: vi.fn(() => '/opt/pty-supervisor.js'),
}));
vi.mock('../../config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config-yaml.js')>()),
}));
vi.mock('../../agents.js', () => ({
  deliverAgentMessage: vi.fn(),
  clearReadySignal: vi.fn(),
  waitForReadySignal: vi.fn(async () => true),
  getAgentRuntimeBaseCommand: vi.fn(async () => 'claude --model claude-sonnet-4-6'),
  getProviderExportsForModel: vi.fn(async () => ''),
  getProviderAuthMode: vi.fn(async () => 'anthropic'),
}));
vi.mock('../../agents/runtime-command.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/runtime-command.js')>()),
  claudeSystemPromptFiles,
}));
vi.mock('../../briefing-freshness.js', () => ({
  ensureSessionContextBriefingFile: vi.fn(async () => undefined),
}));
vi.mock('../companion-terminal/index.js', () => ({
  closeCompanionTerminalForOwner: vi.fn(async () => {}),
}));
vi.mock('../../../dashboard/server/event-store.js', () => ({
  getEventStore: vi.fn(() => ({ emitOnly: vi.fn() })),
}));
vi.mock('../../tmux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tmux.js')>()),
  setOption,
  killSession: vi.fn(() => Effect.succeed(undefined)),
  sessionExists: vi.fn(() => Effect.succeed(true)),
}));
vi.mock('../conversation-liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversation-liveness.js')>()),
  closeConversationPane,
}));
// PAN-4933: spy on the real initCodexHome (keeping its behavior) so Codex
// launch cases can assert the mcpServers it was given.
vi.mock('../../runtimes/codex.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../runtimes/codex.js')>();
  return {
    ...actual,
    initCodexHome: (...args: Parameters<typeof actual.initCodexHome>) => {
      initCodexHomeMock(...args);
      return actual.initCodexHome(...args);
    },
  };
});

const { conversationUsesSupervisor, spawnConversationSession } = await import('../conversation-runtime.js');
const { toPaneRole } = await import('../../terminal-backends/prompt-guard.js');

let overdeckHome: string;

interface FakeBackend {
  backend: TerminalBackend;
  starts: StartAgentSpec[];
}

function fakeBackend(name: 'herdr' | 'tmux'): FakeBackend {
  const starts: StartAgentSpec[] = [];
  const backend = {
    name,
    workspaceFor: (issueId: string) => Effect.succeed({ backend: name, workspaceId: `ws-${issueId}` }),
    startAgent: (_workspace: unknown, spec: StartAgentSpec) => Effect.sync((): AgentPaneRef => {
      starts.push(spec);
      if (name === 'tmux') {
        // The supervisor wait looks for the socket the supervisor would bind.
        const socketDir = join(overdeckHome, 'sockets');
        mkdirSync(socketDir, { recursive: true });
        writeFileSync(join(socketDir, `pty-${spec.name}.sock`), '', { mode: 0o600 });
      }
      return {
        backend: name,
        workspaceId: 'ws-1',
        paneId: name === 'tmux' ? spec.name! : 'p-1',
        terminalId: 't-1',
        agentName: spec.name!,
      };
    }),
  } as unknown as TerminalBackend;
  return { backend, starts };
}

function spawn(name: string, backend: TerminalBackend, opts: { issueId?: string; role?: PaneTokens['role'] } = {}) {
  return spawnConversationSession(
    name,
    overdeckHome,
    '11111111-1111-4111-8111-111111111111',
    undefined,
    'high',
    opts.issueId,
    false,
    'claude-code',
    false,
    { backend, ...(opts.role ? { role: opts.role } : {}) },
  );
}

beforeEach(() => {
  overdeckHome = join(tmpdir(), `pan-conv-launch-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(overdeckHome, { recursive: true });
  process.env.OVERDECK_HOME = overdeckHome;
  launcherConfigs.length = 0;
  writePtyToken.mockClear();
  setOption.mockClear();
  closeConversationPane.mockClear();
  initCodexHomeMock.mockClear();
});

afterEach(() => {
  delete process.env.OVERDECK_HOME;
  rmSync(overdeckHome, { recursive: true, force: true });
});

describe('spawnConversationSession through the launch door (PAN-3921)', () => {
  it('launches an operator conversation on Herdr as conv-<name> with role conversation and no issue token', async () => {
    const { backend, starts } = fakeBackend('herdr');
    await spawn('conv-x', backend);

    expect(starts).toHaveLength(1);
    expect(starts[0]!.name).toBe('conv-x');
    expect(starts[0]!.tokens).toEqual({ role: 'conversation', harness: 'claude-code', model: 'default' });
    expect(starts[0]!.argv).toEqual(['bash', join(overdeckHome, 'conversations', 'conv-x', 'launcher.sh')]);
  });

  it('stamps the issue token for an issue-scoped conversation', async () => {
    const { backend, starts } = fakeBackend('herdr');
    await spawn('conv-x', backend, { issueId: 'PAN-1' });

    expect(starts[0]!.tokens).toEqual({ issue: 'PAN-1', role: 'conversation', harness: 'claude-code', model: 'default' });
  });

  it('names the missing agent, not the approval hook, when both are missing (PAN-8169)', async () => {
    const { prepareHarnessLaunch } = await import('../../harness-binary.js');
    vi.mocked(prepareHarnessLaunch).mockRejectedValueOnce(new Error('Claude Code executable "claude" was not found.'));
    ensureAutoApproveHookReady.mockReset().mockRejectedValue(new Error('approval hook is not registered'));
    await expect(spawn('conv-nothing', fakeBackend('herdr').backend)).rejects.toThrow(/Claude Code executable/);
    expect(ensureAutoApproveHookReady).not.toHaveBeenCalled();
    ensureAutoApproveHookReady.mockReset().mockResolvedValue(undefined);
  });

  it('runs no PTY supervisor and sets no tmux options on Herdr, and exports the agent id for the hooks', async () => {
    const { backend } = fakeBackend('herdr');
    await spawn('conv-x', backend);

    expect(launcherConfigs[0]!['useSupervisor']).toBe(false);
    expect(launcherConfigs[0]!['keepAlive']).toBe(false);
    expect(launcherConfigs[0]!['execConversationHarness']).toBe(true);
    expect((launcherConfigs[0]!['overdeckEnv'] as { agentId?: string }).agentId).toBe('conv-x');
    expect(writePtyToken).not.toHaveBeenCalled();
    expect(setOption).not.toHaveBeenCalled();
  });

  it('gives an operator conversation a count-only gh shim (PAN-4343)', async () => {
    await spawn('conv-x', fakeBackend('herdr').backend);
    expect(launcherConfigs[0]!['ghShim']).toEqual({ id: 'conv-x', denyGrantLabels: false });
  });

  it('gives the Flywheel conversation the grant-label deny (PAN-4343)', async () => {
    await spawn('conv-flywheel', fakeBackend('herdr').backend);
    expect(launcherConfigs[0]!['ghShim']).toEqual({ id: 'conv-flywheel', denyGrantLabels: true });
  });

  it('keeps the PTY supervisor and both tmux session options for claude-code on tmux', async () => {
    const { backend, starts } = fakeBackend('tmux');
    await spawn('conv-x', backend);

    expect(starts).toHaveLength(1);
    expect(launcherConfigs[0]!['useSupervisor']).toBe(true);
    expect(launcherConfigs[0]!['keepAlive']).toBe(true);
    expect(launcherConfigs[0]!['execConversationHarness']).toBe(false);
    expect(writePtyToken).toHaveBeenCalledWith('conv-x');
    expect(setOption).toHaveBeenCalledWith('conv-x', 'destroy-unattached', 'off');
    expect(setOption).toHaveBeenCalledWith(expect.stringContaining('conv-x'), 'remain-on-exit', 'on');
  });

  it('closes the previous pane of the same name on either backend before launching', async () => {
    const { backend } = fakeBackend('herdr');
    await spawn('conv-x', backend);

    expect(closeConversationPane).toHaveBeenCalledWith('conv-x');
  });

  it('replaces the pane only inside placePane, and not at all when that refuses (PAN-8248)', async () => {
    const { backend, starts } = fakeBackend('herdr');
    const spawnWith = (placePane: PlacePane) => spawnConversationSession(
      'conv-x', overdeckHome, '11111111-1111-4111-8111-111111111111', undefined, 'high', undefined, false, 'claude-code', false, { backend, placePane },
    );
    const launcher = join(overdeckHome, 'conversations', 'conv-x', 'launcher.sh');
    await expect(spawnWith(async () => { throw new Error('replaced'); })).rejects.toThrow('replaced');
    expect(closeConversationPane).not.toHaveBeenCalled();
    expect(starts).toHaveLength(0);
    // The launcher of the newer start stays as it is, too, and this one leaves no file.
    expect(readdirSync(join(launcher, '..')).filter((file) => file.startsWith('launcher.sh'))).toEqual([]);

    const order: string[] = [];
    closeConversationPane.mockImplementationOnce(async () => { order.push(`close, ${starts.length} launched`); });
    await spawnWith(async (place) => {
      order.push('enter');
      const placed = await place();
      order.push(`leave, ${starts.length} launched`);
      return placed;
    });
    expect(order).toEqual(['enter', 'close, 0 launched', 'leave, 1 launched']);
    expect(existsSync(launcher)).toBe(true);
  });

  it('persists a launch role and stamps it on every later spawn of that conversation', async () => {
    const { backend, starts } = fakeBackend('herdr');
    await spawn('conv-r', backend, { issueId: 'PAN-1', role: 'review' });
    expect(readFileSync(join(overdeckHome, 'conversations', 'conv-r', 'pane-role'), 'utf-8').trim()).toBe('review');

    await spawn('conv-r', backend, { issueId: 'PAN-1' });
    expect(starts.map((start) => start.tokens.role)).toEqual(['review', 'review']);
  });

  it('launches a gauntlet lane row under the lane nice level (PAN-4311)', async () => {
    const { createConversation } = await import('../conversations.js');
    createConversation({ name: 'lane-root', tmuxSession: 'conv-lane-root', cwd: overdeckHome, workspaceId: null });
    createConversation({
      name: 'lane-b1',
      tmuxSession: 'conv-lane-b1',
      cwd: overdeckHome,
      workspaceId: null,
      parentName: 'lane-root',
      lane: { run: 'alpha', key: 'b1', role: 'builder' },
    });
    const { backend, starts } = fakeBackend('herdr');

    await spawn('conv-lane-b1', backend);
    await spawn('conv-lane-root', backend);

    const launcher = (name: string) => join(overdeckHome, 'conversations', name, 'launcher.sh');
    expect(starts[0]!.argv).toEqual(['nice', '-n', '15', '--', 'bash', launcher('conv-lane-b1')]);
    expect(starts[1]!.argv).toEqual(['bash', launcher('conv-lane-root')]);
  });

  it('passes the conversation role through the prompt guard unchanged', () => {
    expect(toPaneRole('conversation')).toBe('conversation');
  });
});

describe('conversationUsesSupervisor per harness (PAN-3921, review of #4104 F3)', () => {
  it.each([
    // harness, codex transport, tmux, herdr
    ['claude-code', undefined, true, false],
    ['kimi-code', undefined, true, true],
    ['muse', undefined, true, true],
    ['codex', 'tui', true, true],
    ['codex', 'app-server', false, false],
    ['ohmypi', undefined, false, false],
    ['acp', undefined, false, false],
  ] as const)('%s (%s): tmux %s, herdr %s', (harness, codexTransport, onTmux, onHerdr) => {
    const options = codexTransport ? { codexTransport } : {};
    expect(conversationUsesSupervisor(harness, 'tmux', options)).toBe(onTmux);
    expect(conversationUsesSupervisor(harness, 'herdr', options)).toBe(onHerdr);
  });
});

describe('bare conversations launch without Overdeck context (PAN-4185)', () => {
  const launchBare = (backend: TerminalBackend, context: { bareContext?: boolean; skipClaudeMd?: boolean }) =>
    spawnConversationSession('conv-b', overdeckHome, '11111111-1111-4111-8111-111111111111', undefined, 'high', undefined, false, 'claude-code', false, { backend, ...context });

  beforeEach(() => {
    claudeSystemPromptFiles.mockReset();
    claudeSystemPromptFiles.mockResolvedValue(['/ctx/claude-code-layers.md', '/ctx/session-context.md']);
  });

  it('includes the managed launch bundle for a normal conversation', async () => {
    await launchBare(fakeBackend('herdr').backend, {});

    expect(claudeSystemPromptFiles).toHaveBeenCalled();
    expect(launcherConfigs[0]!['appendSystemPromptFiles']).toEqual(['/ctx/claude-code-layers.md', '/ctx/session-context.md']);
    expect(launcherConfigs[0]!['extraEnvExports']).not.toContain('export OVERDECK_BARE_CONTEXT=1');
  });

  it('omits the launch bundle, skips its composition, and flags the hooks when bare', async () => {
    await launchBare(fakeBackend('herdr').backend, { bareContext: true });

    expect(claudeSystemPromptFiles).not.toHaveBeenCalled();
    expect(launcherConfigs[0]!['appendSystemPromptFiles']).toEqual([]);
    expect(launcherConfigs[0]!['extraEnvExports']).toContain('export OVERDECK_BARE_CONTEXT=1');
    // Observing identity the hooks need is still exported.
    expect((launcherConfigs[0]!['overdeckEnv'] as { agentId?: string }).agentId).toBe('conv-b');
  });

  it('exports the documented Claude Code switches when native CLAUDE.md is skipped', async () => {
    await launchBare(fakeBackend('herdr').backend, { bareContext: true, skipClaudeMd: true });

    expect(launcherConfigs[0]!['extraEnvExports']).toEqual(expect.arrayContaining([
      'export CLAUDE_CODE_DISABLE_CLAUDE_MDS=1',
      'export CLAUDE_CODE_DISABLE_AUTO_MEMORY=1',
    ]));
  });
});

describe('conversations get the overdeck MCP server (PAN-4932)', () => {
  const launch = (name: string, context: { bareContext?: boolean } = {}) =>
    spawnConversationSession(name, overdeckHome, '11111111-1111-4111-8111-111111111111', undefined, 'high', undefined, false, 'claude-code', false, { backend: fakeBackend('herdr').backend, ...context });

  afterEach(async () => {
    const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests } = await import('../../access-tokens.js');
    await _settleAccessTokenWritesForTests();
    _resetAccessTokensForTests();
  });

  async function tokenFor(agentId: string) {
    const { listAccessTokens } = await import('../../access-tokens.js');
    return (await listAccessTokens()).filter((record) => !record.revokedAt && record.agentId === agentId);
  }

  it('mints a conversation token and passes the config under the conversation state dir', async () => {
    const { createConversation } = await import('../conversations.js');
    createConversation({ name: 'op', tmuxSession: 'conv-op', cwd: overdeckHome, workspaceId: null });

    await launch('conv-op');

    expect(launcherConfigs[0]!['overdeckMcpConfig']).toBe(join(overdeckHome, 'conversations', 'conv-op', 'overdeck-mcp.json'));
    expect(await tokenFor('op')).toEqual([expect.objectContaining({ agentKind: 'conversation', role: 'conversation' })]);
    // PAN-5754 FR-11: an operator conversation is never isolated.
    expect(launcherConfigs[0]!['isolation']).toBeUndefined();
  });

  it('passes no config for a bare conversation', async () => {
    const { createConversation } = await import('../conversations.js');
    createConversation({ name: 'bare', tmuxSession: 'conv-bare', cwd: overdeckHome, workspaceId: null });

    await launch('conv-bare', { bareContext: true });

    expect(launcherConfigs[0]!['overdeckMcpConfig']).toBeUndefined();
    expect(await tokenFor('bare')).toEqual([]);
  });

  it('puts the bare session of a managed bot behind its boundary at every launch', async () => {
    const { createConversation } = await import('../conversations.js');
    const { insertManagedBot } = await import('../managed-bot-records.js');
    const { getManagedBotJob, insertManagedBotJob, startManagedBotJob } = await import('../managed-bot-authority-records.js');
    const botId = `mb_${'a'.repeat(32)}`;
    insertManagedBot({
      id: botId, ownerId: 'operator:here', hostId: 'here', hostLabel: 'Desk', hostIsLocal: true, handle: 'ops', name: 'Ops', purpose: '', avatar: 'bot',
      runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: [], skills: [],
    }, { id: 'create-ops', fingerprint: 'ops' }, 1);
    createConversation({ name: 'mbot-1', tmuxSession: 'conv-mbot-1', cwd: overdeckHome, workspaceId: null });
    insertManagedBotJob({
      jobId: 'mbj_1', parentJobId: null, principal: { kind: 'operator', id: 'here', label: 'You' }, installation: 'here', source: 'dashboard',
      botId, hostId: 'here', projectKey: null, text: 'Hello', messageId: null, createdAtMs: 1,
    }, { id: 'first-job', fingerprint: 'job' }, 1);
    expect(startManagedBotJob('mbj_1', { kind: 'conversation', id: 'mbot-1' }, 1).ok).toBe(true);

    await launch('conv-mbot-1', { bareContext: true });

    const isolation = launcherConfigs[0]!['isolation'] as { settingsFile?: string; builtInTools?: string[]; managedBotContext?: { file: string; bundle: string } } | undefined;
    expect(isolation?.settingsFile).toBe(join(overdeckHome, 'isolation', 'conversation', 'mbot-1', 'claude-settings.json'));
    expect(isolation?.builtInTools).toEqual(['Read', 'Glob', 'Grep']);
    expect(launcherConfigs[0]!['mcpStrict']).toBe(true);
    expect(getManagedBotJob('mbj_1')?.mode).toBe('brokered');
    // It is told who it is from the store of its bot (PAN-8189). The operator's own context stays out.
    const store = join(overdeckHome, 'managed-bot-memory', botId, 'launch');
    expect(isolation?.managedBotContext).toEqual({ file: join(store, 'mbj_1.md'), bundle: join(store, 'mbj_1-prompt.md') });
    expect(readFileSync(join(store, 'mbj_1.md'), 'utf8')).toMatch(/^# You are Ops/);
    expect(launcherConfigs[0]!['appendSystemPromptFiles']).toEqual([]);
  });

  it('passes no config for a conversation without a row', async () => {
    await launch('conv-norow');
    expect(launcherConfigs[0]!['overdeckMcpConfig']).toBeUndefined();
    expect(await tokenFor('norow')).toEqual([]);
  });

  it('mints a worker token for a lane row', async () => {
    const { createConversation } = await import('../conversations.js');
    createConversation({ name: 'lane-root2', tmuxSession: 'conv-lane-root2', cwd: overdeckHome, workspaceId: null });
    createConversation({
      name: 'lane-c1',
      tmuxSession: 'conv-lane-c1',
      cwd: overdeckHome,
      workspaceId: null,
      parentName: 'lane-root2',
      lane: { run: 'beta', key: 'c1', role: 'builder' },
    });

    await launch('conv-lane-c1');

    expect(launcherConfigs[0]!['overdeckMcpConfig']).toBe(join(overdeckHome, 'conversations', 'conv-lane-c1', 'overdeck-mcp.json'));
    expect(await tokenFor('lane-c1')).toEqual([expect.objectContaining({ agentKind: 'conversation', role: 'worker' })]);
    expect((await tokenFor('lane-c1'))[0]!.scopes).not.toContain('approve');
    // PAN-5754 D-1: a lane conversation (token role worker) is isolated.
    const isolation = launcherConfigs[0]!['isolation'] as { settingsFile?: string; env: Record<string, string> } | undefined;
    expect(isolation?.settingsFile).toBe(join(overdeckHome, 'isolation', 'conversation', 'lane-c1', 'claude-settings.json'));
    expect(isolation?.env.OVERDECK_AGENT_TOKEN_FILE).toBe(join(overdeckHome, 'agent-tokens', 'conversation', 'lane-c1', 'mcp-token'));
  });

  it('gives a Codex conversation the overdeck MCP server under its own [mcp_servers.overdeck] table (PAN-4933)', async () => {
    const { createConversation } = await import('../conversations.js');
    createConversation({ name: 'cx', tmuxSession: 'conv-cx', cwd: overdeckHome, workspaceId: null });

    await spawnConversationSession(
      'conv-cx', overdeckHome, '11111111-1111-4111-8111-111111111111', 'gpt-5.5', 'high',
      undefined, false, 'codex', false, { backend: fakeBackend('herdr').backend },
    );

    expect(initCodexHomeMock).toHaveBeenCalledTimes(1);
    const opts = initCodexHomeMock.mock.calls[0]![1] as {
      mcpServers?: Record<string, { env: Record<string, string>; defaultToolsApprovalMode?: string }>;
    };
    expect(opts.mcpServers?.overdeck?.env.OVERDECK_MCP_TOKEN_FILE).toBe(join(overdeckHome, 'agent-tokens', 'conversation', 'cx', 'mcp-token'));
    expect(opts.mcpServers?.overdeck?.defaultToolsApprovalMode).toBe('approve');
    expect(await tokenFor('cx')).toEqual([expect.objectContaining({ agentKind: 'conversation', role: 'conversation' })]);

    const config = readFileSync(join(overdeckHome, 'agents', 'conv-cx', 'codex-home-v2', 'config.toml'), 'utf8');
    expect(config).toContain('[mcp_servers.overdeck]');
    expect(config).not.toContain('odk_');
  });

  it('signs a Codex conversation in with the OpenAI API key, only in its own Codex home (PAN-8474)', async () => {
    const key = ['sk', 'conversation', 'launch'].join('-');
    vi.stubEnv('HOME', overdeckHome);
    vi.stubEnv('OPENAI_API_KEY', key);
    const logged = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    const { backend, starts } = fakeBackend('herdr');
    try {
      await spawnConversationSession(
        'conv-codex-key', overdeckHome, '11111111-1111-4111-8111-111111111111', 'gpt-6.2-sol', 'high',
        undefined, false, 'codex', false, { backend, bareContext: true },
      );

      const authPath = join(overdeckHome, 'agents', 'conv-codex-key', 'codex-home-v2', 'auth.json');
      expect(JSON.parse(readFileSync(authPath, 'utf8'))).toEqual({ auth_mode: 'apikey', OPENAI_API_KEY: key });
      expect(statSync(authPath).mode & 0o777).toBe(0o600);
      expect(existsSync(join(overdeckHome, '.codex', 'auth.json'))).toBe(false);
      // Neither the launcher, nor the pane's command and environment, nor a log line holds the key.
      const { env: _inherited, ...spec } = starts[0]!;
      expect(JSON.stringify([launcherConfigs, spec, logged.map((spy) => spy.mock.calls)])).not.toContain(key);
    } finally {
      vi.unstubAllEnvs();
      logged.forEach((spy) => spy.mockRestore());
    }
  });

  it('asks for the own ChatGPT login of Oh My Pi only without an exported OpenAI API key (PAN-8474)', async () => {
    vi.stubEnv('HOME', overdeckHome);
    const launch = () => spawnConversationSession(
      'conv-omp-key', overdeckHome, '11111111-1111-4111-8111-111111111111', 'gpt-6.2-sol', 'high',
      undefined, false, 'ohmypi', false, { backend: fakeBackend('herdr').backend, bareContext: true },
    );
    try {
      await expect(launch()).rejects.toThrow(/ohmypi ChatGPT\/Codex login/);
      const { getProviderExportsForModel } = await import('../../agents.js');
      const providerExports = `export OPENAI_API_KEY='${['sk', 'omp'].join('-')}'`;
      vi.mocked(getProviderExportsForModel).mockResolvedValueOnce(providerExports);
      await launch();
      expect(launcherConfigs.at(-1)).toMatchObject({ harness: 'ohmypi', model: 'gpt-6.2-sol', providerExports });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('gives a Pi conversation of an xAI model its model and the key export (PAN-8570)', async () => {
    vi.stubEnv('HOME', overdeckHome);
    const { getProviderExportsForModel } = await import('../../agents.js');
    const providerExports = `export XAI_API_KEY='${['xai', 'test'].join('-')}'`;
    vi.mocked(getProviderExportsForModel).mockResolvedValueOnce(providerExports);
    try {
      await spawnConversationSession(
        'conv-xai-pi', overdeckHome, '11111111-1111-4111-8111-111111111111', 'grok-4.7', 'high',
        undefined, false, 'pi', false, { backend: fakeBackend('herdr').backend, bareContext: true },
      );
      expect(getProviderExportsForModel).toHaveBeenCalledWith('grok-4.7', 'pi');
      expect(launcherConfigs.at(-1)).toMatchObject({ harness: 'pi', model: 'grok-4.7', providerExports });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('passes mcpServers undefined and mints no token for a bare Codex conversation (PAN-4933)', async () => {
    await spawnConversationSession(
      'conv-codex-bare', overdeckHome, '11111111-1111-4111-8111-111111111111', 'gpt-5.5', 'high',
      undefined, false, 'codex', false, { backend: fakeBackend('herdr').backend, bareContext: true },
    );

    expect(initCodexHomeMock).toHaveBeenCalledTimes(1);
    const opts = initCodexHomeMock.mock.calls[0]![1] as { mcpServers?: unknown };
    expect(opts.mcpServers).toBeUndefined();
    expect(await tokenFor('conv-codex-bare')).toEqual([]);
  });
});
