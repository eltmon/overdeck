import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import type { AgentState } from '../agents.js';
import { readSessionIndex } from '../session-history.js';

// Spawn/resume flows preflight the harness binary; CI runners have no claude/omp
// installed, so stub the filesystem probes while keeping the pure helpers real.
vi.mock('../harness-binary.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../harness-binary.js')>();
  const fakePath = (harness: Parameters<typeof actual.harnessBinaryName>[0]) =>
    `/home/test/.local/bin/${actual.harnessBinaryName(harness)}`;
  return {
    ...actual,
    resolveHarnessBinary: vi.fn(async (harness) => fakePath(harness)),
    requireHarnessBinary: vi.fn(async (harness) => fakePath(harness)),
    prepareHarnessLaunch: vi.fn(async (harness) => ({
      binaryPath: fakePath(harness),
      pathExport: `export PATH='/home/test/.local/bin':"$PATH"`,
    })),
  };
});

// PAN-4961: the spawn gate consults the disk-floor hold before rebuilding a
// stack. The real resolver runs git, docker and statfs, so report no hold.
vi.mock('../workspace/disk-cost.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workspace/disk-cost.js')>()),
  resolveIssueStackDiskHold: vi.fn(async () => null),
}));

let tempHome: string;

function ensurePtySupervisorArtifact(): void {
  const artifact = join(process.cwd(), 'dist', 'pty-supervisor.js');
  if (existsSync(artifact)) return;
  mkdirSync(join(process.cwd(), 'dist'), { recursive: true });
  writeFileSync(artifact, '#!/usr/bin/env node\n');
}

describe('AgentState role persistence', () => {
  beforeEach(() => {
    vi.resetModules();
    tempHome = mkdtempSync(join(tmpdir(), 'pan-agent-role-'));
    process.env.OVERDECK_HOME = tempHome;
    // fix10: this suite drives the real spawn path. Pin tmux so no selection
    // can reach a Herdr session and start a live agent in it.
    process.env.OVERDECK_TERMINAL_BACKEND = 'tmux';
    process.env.OVERDECK_AGENT_STARTED_BY = 'test:agent-state-role';
  });

  afterEach(() => {
    vi.doUnmock('../config-yaml.js');
    vi.doUnmock('../tmux.js');
    vi.doUnmock('../terminal-backends/select.js');
    vi.doUnmock('../workspace/stack-health.js');
    vi.doUnmock('../workspace/rebuild-stack.js');
    vi.doUnmock('../cloister/pr-facts.js');
    vi.doUnmock('../tasks-query.js');
    vi.doUnmock('../activity-logger.js');
    vi.doUnmock('../cloister/work-agent-prompt.js');
    vi.doUnmock('../projects.js');
    vi.doUnmock('../agents.js');
    vi.doUnmock('../agents/liveness.js');
    vi.doUnmock('../cloister/issue-closed.js');
    vi.doUnmock('../cloister/specialists.js');
    vi.doUnmock('../transcript-landing.js');
    vi.doUnmock('../agent-runtime-mirror.js');
    vi.doUnmock('../agent-runtime.js');
    vi.doUnmock('../agents/delivery.js');
    vi.doUnmock('../runtimes/pi-fifo.js');
    vi.doUnmock('../runtimes/ohmypi-fifo.js');
    vi.doUnmock('../harness-resolve.js');
    delete process.env.OVERDECK_HOME;
    delete process.env.OVERDECK_AGENT_STARTED_BY;
    rmSync(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('resolves the work role model through role config defaults', async () => {
    vi.doMock('../config-yaml.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../config-yaml.js')>();
      return {
        ...actual,
        loadConfigSync: () => ({
          config: {
            workhorses: actual.DEFAULT_WORKHORSES,
            roles: actual.DEFAULT_ROLES,
          },
        }),
      };
    });
    const { determineModel } = await import('../agents.js');

    // PAN-5124: the default workhorse:mid is Opus 5.5.
    expect(determineModel({ role: 'work' })).toBe('claude-opus-5-5');
    expect(determineModel({ role: 'work', model: 'claude-opus-4-7' })).toBe('claude-opus-4-7');
  }, 20_000);

  it('builds review role runtime commands from roles/review.md', async () => {
    const { getRoleRuntimeBaseCommand, roleAgentDefinitionPath, spawnRun } = await import('../agents.js');

    const rolePath = roleAgentDefinitionPath('review');
    expect(rolePath).toMatch(/\/roles\/review\.md$/);
    expect(existsSync(rolePath)).toBe(true);
    expect(spawnRun).toEqual(expect.any(Function));

    const command = await getRoleRuntimeBaseCommand('claude-opus-4-7', 'agent-pan-1048-review', 'review');
    // PAN-2087: role FILES are injected as a system prompt (Claude Code 2.1.195
    // dropped --agent file support), not passed to --agent.
    expect(command).not.toContain('--agent ');
    expect(command).toMatch(/--append-system-prompt-file '[^']*role-prompts\/review\.md'/);
    expect(command).toContain("--model 'claude-opus-4-7'");
    expect(command).toContain('--name agent-pan-1048-review');
    expect(command).not.toContain('pan-review-agent');
  });

  it('threads configured effort into claude-code role runtime commands', async () => {
    const { getRoleRuntimeBaseCommand } = await import('../agents.js');

    const command = await getRoleRuntimeBaseCommand('claude-opus-4-7', 'flywheel-orchestrator', 'flywheel', 'claude-code', undefined, 'low');
    expect(command).not.toContain('--agent ');
    expect(command).toMatch(/--append-system-prompt-file '[^']*role-prompts\/flywheel\.md'/);
    expect(command).toContain("--model 'claude-opus-4-7'");
    expect(command).toContain('--effort low');
  });

  it('PAN-2090: review role reconstitutes its tools: allow-list via --allowedTools (no MCP)', async () => {
    const { getRoleRuntimeBaseCommand } = await import('../agents.js');
    const command = await getRoleRuntimeBaseCommand('claude-opus-4-7', 'agent-pan-1-review', 'review');
    expect(command).toContain("--allowedTools 'Read,Grep,Glob,Bash,mcp__overdeck'");
    expect(command).not.toContain('--mcp-config'); // review.md declares no mcpServers
  });

  it('PAN-2090: test role reconstitutes mcpServers via --mcp-config and keeps playwright in --allowedTools', async () => {
    const { getRoleRuntimeBaseCommand } = await import('../agents.js');
    const command = await getRoleRuntimeBaseCommand('claude-opus-4-7', 'agent-pan-1-test', 'test');
    // playwright MCP wired, AND included in the allow-list so the strict list does not block it.
    expect(command).toMatch(/--mcp-config '[^']*role-prompts\/test\.mcp\.json'/);
    expect(command).toMatch(/--allowedTools 'Read,Grep,Glob,Bash,mcp__playwright,mcp__overdeck'/);
    // the generated config is valid JSON declaring the playwright stdio server.
    const m = command.match(/--mcp-config '([^']*)'/);
    const cfg = JSON.parse(readFileSync(m![1], 'utf-8'));
    expect(cfg.mcpServers.playwright).toMatchObject({ command: 'npx' });
  });

  it('preserves first-class runtime session ids during normalization', async () => {
    const { normalizeAgentId } = await import('../agents.js');

    expect(normalizeAgentId('flywheel-orchestrator')).toBe('flywheel-orchestrator');
    expect(normalizeAgentId('inspect-pan-1613-workspace-rn3ha')).toBe('inspect-pan-1613-workspace-rn3ha');
    expect(normalizeAgentId('PAN-1')).toBe('agent-pan-1');
  });

  it('does not pass --agent for review convoy sub-roles (prompts are harness-agnostic templates inlined by the orchestrator)', async () => {
    const { getRoleRuntimeBaseCommand, roleAgentDefinitionPath } = await import('../agents.js');

    for (const subRole of ['security', 'correctness', 'performance', 'requirements'] as const) {
      expect(roleAgentDefinitionPath('review', subRole)).toBeNull();

      const command = await getRoleRuntimeBaseCommand(
        'claude-sonnet-4-6',
        `agent-pan-1059-review-${subRole}`,
        'review',
        'claude-code',
        subRole,
      );
      expect(command).not.toContain('--agent');
      expect(command).not.toContain('.claude/agents');
      expect(command).toContain("--model 'claude-sonnet-4-6'");
      expect(command).toContain(`--name agent-pan-1059-review-${subRole}`);
    }
  });

  it('requires role and strips legacy state fields when persisting state.json', async () => {
    const { getAgentState, saveAgentStateSync } = await import('../agents.js');

    saveAgentStateSync({
      id: 'agent-pan-role',
      issueId: 'PAN-1048',
      workspace: '/tmp/workspace',
      harness: 'claude-code',
      role: 'work',
      model: 'claude-sonnet-4-6',
      status: 'running',
      startedAt: '2026-05-09T00:00:00.000Z',
      runtime: 'claude-code',
      phase: 'implementation',
      workType: 'feature',
      complexity: 'M',
      handoffCount: 3,
      agentPhase: 'implementation',
      type: 'work',
    } as any);

    const state = getAgentState('agent-pan-role');
    expect(state?.role).toBe('work');
    expect((state as any).runtime).toBeUndefined();
    expect((state as any).phase).toBeUndefined();

    const rawState = JSON.parse(readFileSync(join(tempHome, 'agents', 'agent-pan-role', 'state.json'), 'utf-8'));
    expect(rawState.role).toBe('work');
    expect(rawState.harness).toBe('claude-code');
    expect(rawState.runtime).toBeUndefined();
    expect(rawState.phase).toBeUndefined();
    expect(rawState.workType).toBeUndefined();
    expect(rawState.complexity).toBeUndefined();
    expect(rawState.handoffCount).toBeUndefined();
    expect(rawState.agentPhase).toBeUndefined();
    expect(rawState.type).toBeUndefined();
  });

  it('persists lastResumeAt through normal state save and load', async () => {
    const { getAgentState, saveAgentStateSync } = await import('../agents.js');
    const lastResumeAt = '2026-06-10T00:01:00.000Z';

    saveAgentStateSync({
      id: 'agent-pan-resume-state',
      issueId: 'PAN-1700',
      workspace: '/tmp/workspace',
      harness: 'claude-code',
      role: 'work',
      model: 'claude-sonnet-4-6',
      status: 'running',
      startedAt: '2026-06-10T00:00:00.000Z',
      lastResumeAt,
    } as any);

    expect(getAgentState('agent-pan-resume-state')?.lastResumeAt).toBe(lastResumeAt);
    const rawState = JSON.parse(readFileSync(join(tempHome, 'agents', 'agent-pan-resume-state', 'state.json'), 'utf-8'));
    expect(rawState.lastResumeAt).toBe(lastResumeAt);
  });

  it('accepts flywheel role in persisted state.json', async () => {
    const { getAgentState, saveAgentStateSync } = await import('../agents.js');

    saveAgentStateSync({
      id: 'agent-flywheel-orchestrator',
      issueId: 'RUN-1',
      workspace: '/tmp/workspace',
      harness: 'claude-code',
      role: 'flywheel',
      model: 'claude-opus-4-7',
      status: 'running',
      startedAt: '2026-05-18T00:00:00.000Z',
    } as any);

    expect(getAgentState('agent-flywheel-orchestrator')?.role).toBe('flywheel');
  });

  it('PAN-3920: persists a worker parentId through save and read', async () => {
    const { getAgentState, saveAgentStateSync } = await import('../agents.js');

    saveAgentStateSync({
      id: 'agent-pan-9-worker-1',
      issueId: 'PAN-9',
      workspace: '/tmp/workspace',
      harness: 'claude-code',
      role: 'worker',
      model: 'claude-sonnet-5',
      status: 'running',
      startedAt: '2026-09-23T00:00:00.000Z',
      startedBy: 'pan-worker',
      parentId: 'conv-orchestrator',
    });

    expect(getAgentState('agent-pan-9-worker-1')).toMatchObject({
      role: 'worker',
      parentId: 'conv-orchestrator',
      startedBy: 'pan-worker',
    });
    const raw = JSON.parse(readFileSync(join(tempHome, 'agents', 'agent-pan-9-worker-1', 'state.json'), 'utf-8'));
    expect(raw.parentId).toBe('conv-orchestrator');
  });

  it('defaults Channels MCP eligibility off for new work-agent spawns', async () => {
    vi.doMock('../config-yaml.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../config-yaml.js')),
      isClaudeCodeChannelsMcpEnabled: () => false,
    }));
    const { decideChannelsForWorkAgent } = await import('../agents.js');

    const state: AgentState = {
      id: 'agent-pan-channels',
      issueId: 'PAN-1048',
      workspace: '/tmp/workspace',
      harness: 'claude-code',
      role: 'work',
      model: 'claude-sonnet-4-6',
      status: 'starting',
      startedAt: '2026-05-09T00:00:00.000Z',
    };

    expect(decideChannelsForWorkAgent('agent-pan-channels', {} as any, state)).toEqual({
      eligible: false,
      reason: 'mcp-default-off',
    });
  });

  it('bases Channels MCP override eligibility on work role and claude-code harness', async () => {
    vi.doMock('../config-yaml.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../config-yaml.js')),
      isClaudeCodeChannelsMcpEnabled: () => true,
    }));
    const { decideChannelsForWorkAgent } = await import('../agents.js');

    const state: AgentState = {
      id: 'agent-pan-channels',
      issueId: 'PAN-1048',
      workspace: '/tmp/workspace',
      harness: 'claude-code',
      role: 'work',
      model: 'claude-sonnet-4-6',
      status: 'starting',
      startedAt: '2026-05-09T00:00:00.000Z',
    };

    expect(decideChannelsForWorkAgent('agent-pan-channels', {} as any, { ...state, role: 'review' })).toEqual({
      eligible: false,
      reason: 'not-a-work-agent',
    });
    expect(decideChannelsForWorkAgent('agent-pan-channels', {} as any, { ...state, harness: 'pi' })).toEqual({
      eligible: false,
      reason: 'harness-pi',
    });
  });

  it('blocks spawnAgent from cached stack health, confirmed by a new listing, before side effects', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'pan-stack-cache-gate-'));
    const createSessionAsync = vi.fn();
    const emitActivityEntry = vi.fn();
    const resolvedProject = {
      projectKey: 'overdeck',
      projectName: 'Overdeck',
      projectPath: workspace,
      linearTeam: 'PAN',
    };
    const projectConfig = { path: workspace, workspace: { docker: { compose_template: 'infra/.devcontainer-template' } } };
    vi.doMock('../projects.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../projects.js')),
      resolveProjectFromIssue: vi.fn(() => resolvedProject),
      resolveProjectFromIssueSync: vi.fn(() => resolvedProject),
      getProject: vi.fn(() => projectConfig),
      getProjectSync: vi.fn(() => projectConfig),
    }));
    // PAN-1618: the spawn gate now attempts an auto-rebuild before failing.
    // Mock it to fail so the gate still blocks deterministically here.
    vi.doMock('../workspace/rebuild-stack.js', () => ({
      rebuildWorkspaceStack: vi.fn(() => Effect.succeed({ success: false, error: 'rebuild unavailable in test' })),
    }));
    vi.doMock('../tmux.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../tmux.js')),
      sessionExists: vi.fn(() => Effect.succeed(false)),
      sessionExistsSync: vi.fn(() => false),
      createSession: vi.fn((...args: unknown[]) => Effect.promise(() => Promise.resolve(createSessionAsync(...args)))),
    }));
    vi.doMock('../tasks-query.js', () => ({ assertIssueHasTasks: vi.fn(() => Effect.succeed(undefined)) }));
    vi.doMock('../xbrief/io.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../xbrief/io.js')),
      readWorkspacePlanSync: vi.fn(() => ({ plan: { id: 'PAN-1140', items: [] } })),
    }));
    vi.doMock('../activity-logger.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../activity-logger.js')),
      emitActivityEntry: emitActivityEntry,
    }));
    const { recordDockerContainerLifecycleSnapshot } = await import('../docker-stats.js');
    recordDockerContainerLifecycleSnapshot([{
      id: 'abc123',
      name: 'overdeck-feature-pan-1140-init-1',
      status: 'Exited (1) 5 minutes ago',
      state: 'exited',
      createdAt: '2026-05-16T00:00:00.000Z',
    }], '2026-05-16T00:00:00.000Z');
    // PAN-7059: the gate confirms the cached reading with a new `docker ps` before it rebuilds.
    const fakeDocker = join(workspace, 'docker');
    writeFileSync(fakeDocker, `#!/bin/sh\necho '${JSON.stringify({ ID: 'abc123', Names: 'overdeck-feature-pan-1140-init-1', Status: 'Exited (1) 5 minutes ago', State: 'exited' })}'\n`, { mode: 0o755 });
    const { setHostToolFinderForTests } = await import('../host-tools.js');
    setHostToolFinderForTests(() => fakeDocker);

    const { spawnAgent } = await import('../agents.js');

    await expect(spawnAgent({
      issueId: 'PAN-1140',
      workspace,
      role: 'work',
      model: 'claude-sonnet-4-6',
    })).rejects.toThrow("Workspace docker stack for PAN-1140 is not healthy: overdeck-feature-pan-1140-init-1 init exited non-zero (1). Run 'pan workspace rebuild PAN-1140' or retry with --host --yes to override.");

    expect(createSessionAsync).not.toHaveBeenCalled();
    // PAN-1618: an auto-rebuild is attempted first; when it fails the gate
    // blocks and emits the failed-rebuild marker.
    expect(emitActivityEntry).toHaveBeenCalledWith(expect.objectContaining({
      level: 'error',
      issueId: 'PAN-1140',
      message: 'agent-spawn-stack-rebuild-failed: PAN-1140',
    }));
    rmSync(workspace, { recursive: true, force: true });
  });

  it('blocks spawnAgent before side effects when the workspace stack is unhealthy', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'pan-stack-gate-'));
    const createSessionAsync = vi.fn();
    const emitActivityEntry = vi.fn();
    vi.doMock('../workspace/stack-health.js', () => ({
      getWorkspaceStackHealth: vi.fn(() => Effect.succeed({
        healthy: false,
        reasons: ['overdeck-feature-pan-1140-init init exited non-zero (1)'],
        lastObserved: '2026-05-16T00:00:00.000Z',
      })),
    }));
    // PAN-1618: the spawn gate now attempts an auto-rebuild before failing.
    // Mock it to fail so the gate still blocks deterministically here.
    vi.doMock('../workspace/rebuild-stack.js', () => ({
      rebuildWorkspaceStack: vi.fn(() => Effect.succeed({ success: false, error: 'rebuild unavailable in test' })),
    }));
    vi.doMock('../tmux.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../tmux.js')),
      sessionExists: vi.fn(() => Effect.succeed(false)),
      sessionExistsSync: vi.fn(() => false),
      createSession: vi.fn((...args: unknown[]) => Effect.promise(() => Promise.resolve(createSessionAsync(...args)))),
    }));
    vi.doMock('../tasks-query.js', () => ({ assertIssueHasTasks: vi.fn(() => Effect.succeed(undefined)) }));
    vi.doMock('../activity-logger.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../activity-logger.js')),
      emitActivityEntry: emitActivityEntry,
    }));

    const { spawnAgent } = await import('../agents.js');

    await expect(spawnAgent({
      issueId: 'PAN-1140',
      workspace,
      role: 'work',
      model: 'claude-sonnet-4-6',
    })).rejects.toThrow("Workspace docker stack for PAN-1140 is not healthy: overdeck-feature-pan-1140-init init exited non-zero (1). Run 'pan workspace rebuild PAN-1140' or retry with --host --yes to override.");

    expect(createSessionAsync).not.toHaveBeenCalled();
    // PAN-1618: failed auto-rebuild → blocked with the failed-rebuild marker.
    expect(emitActivityEntry).toHaveBeenCalledWith(expect.objectContaining({
      level: 'error',
      issueId: 'PAN-1140',
      message: 'agent-spawn-stack-rebuild-failed: PAN-1140',
    }));
    rmSync(workspace, { recursive: true, force: true });
  });

  it('allows explicit host override when the workspace stack is unhealthy', async () => {
    ensurePtySupervisorArtifact();
    const workspace = mkdtempSync(join(tmpdir(), 'pan-stack-host-'));
    mkdirSync(join(workspace, '.pan'), { recursive: true });
    writeFileSync(join(workspace, '.pan', 'spec.vbrief.json'), JSON.stringify({
      xBRIEFInfo: { version: '0.5', created: '2026-07-14T00:00:00.000Z' },
      plan: {
        id: 'PAN-1140',
        title: 'Host override fixture',
        status: 'running',
        items: [{ id: 'host-override', title: 'Host override', status: 'pending' }],
        edges: [],
      },
    }));
    const createSessionAsync = vi.fn(async () => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const emitActivityEntry = vi.fn();
    vi.doMock('../config-yaml.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../config-yaml.js')),
      isClaudeCodeChannelsMcpEnabled: () => false,
    }));
    vi.doMock('../workspace/stack-health.js', () => ({
      getWorkspaceStackHealth: vi.fn(() => Effect.succeed({
        healthy: false,
        reasons: ['overdeck-feature-pan-1140-server stuck Created for 180s'],
        lastObserved: '2026-05-16T00:00:00.000Z',
      })),
    }));
    vi.doMock('../tmux.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../tmux.js')),
      sessionExists: vi.fn(() => Effect.succeed(false)),
      sessionExistsSync: vi.fn(() => false),
      createSession: vi.fn((...args: unknown[]) => Effect.promise(() => Promise.resolve(createSessionAsync(...args)))),
      capturePane: vi.fn(async () => 'Claude Code'),
      setOption: vi.fn(() => Effect.void),
    }));
    // PAN-3917 FR-5/W8: launchAgentPane auto-selects Herdr when the dev host has
    // a live `herdr` binary and `overdeck` session socket, which would make this
    // test drive the real Herdr session instead of the mocked tmux.js path. Force
    // tmux selection so createSessionAsync stays the single source of truth.
    vi.doMock('../terminal-backends/select.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../terminal-backends/select.js')),
      selectTerminalBackend: vi.fn(async () => ({ backend: 'tmux' as const, diagnostic: 'test: forced tmux backend' })),
    }));
    vi.doMock('../tasks-query.js', () => ({ assertIssueHasTasks: vi.fn(() => Effect.succeed(undefined)) }));
    vi.doMock('../activity-logger.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../activity-logger.js')),
      emitActivityEntry: emitActivityEntry,
      emitActivityTts: vi.fn(),
    }));
    vi.doMock('../xbrief/io.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../xbrief/io.js')),
      readWorkspacePlanSync: vi.fn(() => ({ plan: { id: 'PAN-1140', items: [] } })),
    }));
    vi.doMock('../cloister/work-agent-prompt.js', () => ({
      writeStoryFeatureContext: vi.fn(async () => undefined),
    }));

    const { spawnAgent } = await import('../agents.js');

    const state = await spawnAgent({
      issueId: 'PAN-1140',
      workspace,
      role: 'work',
      model: 'claude-sonnet-4-6',
      allowHost: true,
    });

    expect(state.hostOverride).toBe(true);
    expect(createSessionAsync).toHaveBeenCalled();
    // PAN-1556: host-override is logged via console.warn, not the activity feed
    // (it was per-spawn feed spam). The spawn proceeding + the warn is the contract.
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('retry with --host --yes to override'));
    warnSpy.mockRestore();
    rmSync(workspace, { recursive: true, force: true });
  });

  it('PAN-5153: sets up the repository identity and keeps spawning when it fails', async () => {
    ensurePtySupervisorArtifact();
    const workspace = mkdtempSync(join(tmpdir(), 'pan-spawn-identity-'));
    mkdirSync(join(workspace, '.pan'), { recursive: true });
    writeFileSync(join(workspace, '.pan', 'spec.vbrief.json'), JSON.stringify({
      xBRIEFInfo: { version: '0.5', created: '2026-07-14T00:00:00.000Z' },
      plan: {
        id: 'PAN-1140',
        title: 'Host override fixture',
        status: 'running',
        items: [{ id: 'host-override', title: 'Host override', status: 'pending' }],
        edges: [],
      },
    }));
    const createSessionAsync = vi.fn(async () => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const emitActivityEntry = vi.fn();
    vi.doMock('../config-yaml.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../config-yaml.js')),
      isClaudeCodeChannelsMcpEnabled: () => false,
    }));
    vi.doMock('../workspace/stack-health.js', () => ({
      getWorkspaceStackHealth: vi.fn(() => Effect.succeed({
        healthy: false,
        reasons: ['overdeck-feature-pan-1140-server stuck Created for 180s'],
        lastObserved: '2026-05-16T00:00:00.000Z',
      })),
    }));
    vi.doMock('../tmux.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../tmux.js')),
      sessionExists: vi.fn(() => Effect.succeed(false)),
      sessionExistsSync: vi.fn(() => false),
      createSession: vi.fn((...args: unknown[]) => Effect.promise(() => Promise.resolve(createSessionAsync(...args)))),
      capturePane: vi.fn(async () => 'Claude Code'),
      setOption: vi.fn(() => Effect.void),
    }));
    // PAN-3917 FR-5/W8: launchAgentPane auto-selects Herdr when the dev host has
    // a live `herdr` binary and `overdeck` session socket, which would make this
    // test drive the real Herdr session instead of the mocked tmux.js path. Force
    // tmux selection so createSessionAsync stays the single source of truth.
    vi.doMock('../terminal-backends/select.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../terminal-backends/select.js')),
      selectTerminalBackend: vi.fn(async () => ({ backend: 'tmux' as const, diagnostic: 'test: forced tmux backend' })),
    }));
    vi.doMock('../tasks-query.js', () => ({ assertIssueHasTasks: vi.fn(() => Effect.succeed(undefined)) }));
    vi.doMock('../activity-logger.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../activity-logger.js')),
      emitActivityEntry: emitActivityEntry,
      emitActivityTts: vi.fn(),
    }));
    vi.doMock('../xbrief/io.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../xbrief/io.js')),
      readWorkspacePlanSync: vi.fn(() => ({ plan: { id: 'PAN-1140', items: [] } })),
    }));
    vi.doMock('../cloister/work-agent-prompt.js', () => ({
      writeStoryFeatureContext: vi.fn(async () => undefined),
    }));

    const projectRoot = resolve(workspace, '..', '..');
    vi.doMock('../projects.js', async (importOriginal) => {
      const actual = (await importOriginal()) as typeof import('../projects.js');
      return {
        ...actual,
        findProjectByPath: vi.fn((path: string) => (
          path === projectRoot ? { github_repo: 'eltmon/overdeck' } : actual.findProjectByPath(path)
        )),
      };
    });
    const configureWorkspaceGitHubIdentity = vi.fn(async () => { throw new Error('identity boom'); });
    vi.doMock('../github-repo-identity.js', () => ({ configureWorkspaceGitHubIdentity }));
    const { spawnAgent } = await import('../agents.js');

    const state = await spawnAgent({
      issueId: 'PAN-1140',
      workspace,
      role: 'work',
      model: 'claude-sonnet-4-6',
      allowHost: true,
    });

    expect(configureWorkspaceGitHubIdentity).toHaveBeenCalledWith(state.id, workspace, 'eltmon/overdeck');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('GitHub identity setup failed (git remote left unchanged): identity boom'));
    expect(createSessionAsync).toHaveBeenCalled();
    warnSpy.mockRestore();
    rmSync(workspace, { recursive: true, force: true });
  });

  it.each([
    ['strike', 'strike-pan-2771'],
    ['work', 'agent-pan-2771'],
  ] as const)('PAN-2771: fails and stops a %s spawn when kickoff delivery fails', async (role, agentId) => {
    const workspace = mkdtempSync(join(tmpdir(), 'pan-strike-kickoff-fail-'));
    const agentDir = join(tempHome, 'agents', agentId);
    const readyPath = join(agentDir, 'ready.json');
    const fifoPath = join(agentDir, 'rpc.in');
    let sessionAlive = false;
    const createSessionAsync = vi.fn(async () => {
      sessionAlive = true;
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(readyPath, JSON.stringify({ agentId, sessionId: 'omp-session' }));
    });
    const killSessionAsync = vi.fn(async () => {
      sessionAlive = false;
    });
    const writeOhmypiCommandSync = vi.fn(() => {
      throw new Error('fifo write failed');
    });
    const emitActivityEntry = vi.fn();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const originalHome = process.env.HOME;
    process.env.HOME = tempHome;

    vi.doMock('../workspace/stack-health.js', () => ({
      getWorkspaceStackHealth: vi.fn(() => Effect.succeed({ healthy: true, reasons: [], lastObserved: '2026-06-25T00:00:00.000Z' })),
    }));
    vi.doMock('../workspace/rebuild-stack.js', () => ({
      rebuildWorkspaceStack: vi.fn(() => Effect.succeed({ success: true })),
    }));
    vi.doMock('../tmux.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../tmux.js')),
      sessionExists: vi.fn(() => Effect.succeed(sessionAlive)),
      sessionExistsSync: vi.fn(() => sessionAlive),
      createSession: vi.fn((...args: unknown[]) => Effect.promise(() => Promise.resolve(createSessionAsync(...args)))),
      killSession: vi.fn(() => Effect.promise(() => killSessionAsync())),
      capturePane: vi.fn(async () => ''),
      setOption: vi.fn(() => Effect.void),
    }));
    vi.doMock('../activity-logger.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../activity-logger.js')),
      emitActivityEntry: emitActivityEntry,
      emitActivityTts: vi.fn(),
    }));
    vi.doMock('../harness-resolve.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../harness-resolve.js')),
      resolveHarness: vi.fn(async () => 'ohmypi'),
    }));
    vi.doMock('../workspace-manager.js', () => ({}));
    vi.doMock('../github-repo-identity.js', () => ({
      configureWorkspaceGitHubIdentity: vi.fn(async () => ({ mode: 'none', actor: null, detail: 'test' })),
    }));
    vi.doMock('../memory/injection.js', () => ({
      injectPromptTimeMemory: vi.fn(async () => ({ context: '' })),
    }));
    vi.doMock('../runtimes/ohmypi-fifo.js', () => ({
      OhmypiNotReady: class OhmypiNotReady extends Error {},
      ohmypiFifoPaths: vi.fn(() => ({ agentDir, readyPath, fifoPath })),
      createOhmypiFifo: vi.fn(() => Effect.succeed(fifoPath)),
      writeOhmypiCommandSync,
    }));

    try {
      const { getAgentState, spawnAgent } = await import('../agents.js');
      const spawn = spawnAgent({
        issueId: 'PAN-2771',
        workspace,
        role,
        harness: 'ohmypi',
        model: 'claude-sonnet-4-6',
        prompt: 'do the work',
      });

      await expect(spawn).rejects.toThrow(/kickoff delivery failed/);

      expect(createSessionAsync).toHaveBeenCalled();
      expect(writeOhmypiCommandSync).toHaveBeenCalled();
      expect(killSessionAsync).toHaveBeenCalled();
      expect(sessionAlive).toBe(false);
      expect(getAgentState(agentId)).toMatchObject({
        status: 'stopped',
        kickoffDelivered: false,
        lastFailureReason: 'kickoff delivery failed',
      });
      expect(emitActivityEntry).not.toHaveBeenCalledWith(expect.objectContaining({
        message: 'Work agent started for PAN-2771',
      }));
    } finally {
      process.env.HOME = originalHome;
      consoleErrorSpy.mockRestore();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('PAN-2093: gives ohmypi work-agent readiness more than the old 30s window', async () => {
    const { OHMYPI_AGENT_READY_TIMEOUT_SECONDS } = await import('../agents.js');

    expect(OHMYPI_AGENT_READY_TIMEOUT_SECONDS).toBe(120);
    expect(OHMYPI_AGENT_READY_TIMEOUT_SECONDS).toBeGreaterThan(30);
  });

  it('PAN-2100: reports disk space and recent output when ohmypi readiness times out', async () => {
    const agentId = 'agent-pan-2100';
    const agentDir = join(tempHome, 'agents', agentId);
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'output.log'), [
      'starting omp',
      'Error: ENOSPC: no space left on device, write ready.json',
    ].join('\n'));

    const { describeOhmypiSpawnFailure } = await import('../agents.js');
    const description = describeOhmypiSpawnFailure(agentId);

    expect(description).toContain('freeDisk=');
    expect(description).toContain('output.log tail:');
    expect(description).toContain('ENOSPC');
    expect(description).toContain('ready.json');
  });

  it('does not block when workspace stack health is healthy', async () => {
    vi.doMock('../workspace/stack-health.js', () => ({
      getWorkspaceStackHealth: vi.fn(() => Effect.succeed({ healthy: true, reasons: [], lastObserved: '2026-05-16T00:00:00.000Z' })),
    }));
    const { assertWorkspaceStackHealthyForSpawn } = await import('../agents.js');

    await expect(assertWorkspaceStackHealthyForSpawn('MIN-1', 'work')).resolves.toBeUndefined();
  });

  it('PAN-1618: auto-rebuilds an unhealthy stack and then permits the spawn', async () => {
    const emitActivityEntry = vi.fn();
    const rebuildWorkspaceStack = vi.fn(() => Effect.succeed({ success: true }));
    vi.doMock('../workspace/stack-health.js', () => ({
      getWorkspaceStackHealth: vi.fn(() => Effect.succeed({
        healthy: false,
        reasons: ['No Docker containers found for workspace stack pan-1579'],
        lastObserved: '2026-06-04T00:00:00.000Z',
      })),
    }));
    vi.doMock('../workspace/rebuild-stack.js', () => ({ rebuildWorkspaceStack }));
    vi.doMock('../activity-logger.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../activity-logger.js')),
      emitActivityEntry: emitActivityEntry,
    }));

    const { assertWorkspaceStackHealthyForSpawn } = await import('../agents.js');

    // Unhealthy stack + successful rebuild ⇒ the gate resolves rather than throwing,
    // so a `proposed` item reaches a running work agent with no human step.
    await expect(assertWorkspaceStackHealthyForSpawn('PAN-1579', 'work')).resolves.toBeUndefined();
    expect(rebuildWorkspaceStack).toHaveBeenCalledWith('PAN-1579', expect.any(Object));
    expect(emitActivityEntry).not.toHaveBeenCalled();
  });

  it('PAN-3591: starts rework for a changes-requested PR on the host without rebuilding its broken stack', async () => {
    const emitActivityEntry = vi.fn();
    const rebuildWorkspaceStack = vi.fn(() => Effect.succeed({ success: false, error: 'branch does not compile' }));
    vi.doMock('../workspace/stack-health.js', () => ({
      getWorkspaceStackHealth: vi.fn(() => Effect.succeed({
        healthy: false,
        reasons: ['overdeck-feature-pan-3591-init-1 init exited non-zero (1)'],
        lastObserved: '2026-08-06T20:50:00.000Z',
      })),
    }));
    vi.doMock('../workspace/rebuild-stack.js', () => ({ rebuildWorkspaceStack }));
    vi.doMock('../cloister/pr-facts.js', () => ({
      getPrFacts: vi.fn(async () => ({ changesRequested: true })),
    }));
    vi.doMock('../activity-logger.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../activity-logger.js')),
      emitActivityEntry: emitActivityEntry,
    }));

    const { assertWorkspaceStackHealthyForSpawn } = await import('../agents.js');

    await expect(assertWorkspaceStackHealthyForSpawn('PAN-3591', 'work')).resolves.toBeUndefined();
    expect(rebuildWorkspaceStack).not.toHaveBeenCalled();
    expect(emitActivityEntry).toHaveBeenCalledWith(expect.objectContaining({
      level: 'warn',
      message: 'agent-spawn-host-fallback: PAN-3591',
      details: expect.stringContaining('the pull request has changes requested'),
    }));
  });

  it('PAN-1645: review/test/ship auto-fall-back to host (no throw) when the stack stays unhealthy; work still blocks', async () => {
    const emitActivityEntry = vi.fn();
    const rebuildWorkspaceStack = vi.fn(() => Effect.succeed({ success: false, error: 'init exited non-zero (1)' }));
    vi.doMock('../workspace/stack-health.js', () => ({
      getWorkspaceStackHealth: vi.fn(() => Effect.succeed({
        healthy: false,
        reasons: ['overdeck-feature-init-1 init exited non-zero (1)'],
        lastObserved: '2026-06-08T00:00:00.000Z',
      })),
    }));
    vi.doMock('../workspace/rebuild-stack.js', () => ({ rebuildWorkspaceStack }));
    vi.doMock('../activity-logger.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../activity-logger.js')),
      emitActivityEntry: emitActivityEntry,
    }));

    const { assertWorkspaceStackHealthyForSpawn } = await import('../agents.js');

    // ship/review/test operate on the host (rebase/diff/host gates) — an
    // unhealthy stack must NOT block them: the gate resolves (host fallback).
    await expect(assertWorkspaceStackHealthyForSpawn('PAN-7001', 'ship')).resolves.toBeUndefined();
    await expect(assertWorkspaceStackHealthyForSpawn('PAN-7002', 'review')).resolves.toBeUndefined();
    await expect(assertWorkspaceStackHealthyForSpawn('PAN-7003', 'test')).resolves.toBeUndefined();
    expect(emitActivityEntry).toHaveBeenCalledWith(expect.objectContaining({
      level: 'warn',
      message: expect.stringContaining('agent-spawn-host-fallback'),
    }));
    // work, by contrast, may need the dev container — it still blocks.
    await expect(assertWorkspaceStackHealthyForSpawn('PAN-7004', 'work')).rejects.toThrow('is not healthy');
    expect(emitActivityEntry).toHaveBeenCalledWith(expect.objectContaining({
      level: 'error',
      message: expect.stringContaining('agent-spawn-stack-rebuild-failed'),
    }));
  });

  it('PAN-1872: does not crash on undefined issueId while checking workspace stack health', async () => {
    vi.doMock('../workspace/stack-health.js', () => ({
      getWorkspaceStackHealth: vi.fn(() => Effect.succeed({ healthy: true, reasons: [], lastObserved: '2026-06-13T00:00:00.000Z' })),
    }));
    const { assertWorkspaceStackHealthyForSpawn } = await import('../agents.js');

    await expect(assertWorkspaceStackHealthyForSpawn(undefined as any, 'work')).resolves.toBeUndefined();
  });

  it('PAN-2895: fresh-launches when the saved Claude session JSONL is missing', async () => {
    ensurePtySupervisorArtifact();
    const workspace = mkdtempSync(join(tmpdir(), 'pan-missing-jsonl-resume-'));
    const agentId = 'agent-pan-2895-review';
    const createSessionAsync = vi.fn(async () => undefined);
    const emitAgentEvent = vi.fn(() => Effect.succeed(true));
    const deliverInitialPromptWithRetry = vi.fn(async () => ({ ok: true, path: 'tmux' as const }));
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const originalHome = process.env.HOME;
    process.env.HOME = tempHome;

    vi.doMock('../workspace/stack-health.js', () => ({
      getWorkspaceStackHealth: vi.fn(() => Effect.succeed({ healthy: true, reasons: [], lastObserved: '2026-07-19T00:00:00.000Z' })),
    }));
    vi.doMock('../workspace/rebuild-stack.js', () => ({
      rebuildWorkspaceStack: vi.fn(() => Effect.succeed({ success: true })),
    }));
    vi.doMock('../projects.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../projects.js')),
      resolveProjectFromIssueSync: vi.fn(() => null),
    }));
    vi.doMock('../tmux.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../tmux.js')),
      sessionExists: vi.fn(() => Effect.succeed(false)),
      sessionExistsSync: vi.fn(() => false),
      isPaneDead: vi.fn(() => Effect.succeed(true)),
      createSession: vi.fn((...args: unknown[]) => Effect.promise(() => Promise.resolve(createSessionAsync(...args)))),
      listPaneValues: vi.fn(async () => []),
      capturePane: vi.fn(async () => ''),
      setOption: vi.fn(() => Effect.void),
    }));
    vi.doMock('../agent-runtime-mirror.js', () => ({
      getRuntimeSnapshot: vi.fn(() => Effect.succeed({
        activity: 'stopped',
        lastActivity: '2026-07-19T00:00:00.000Z',
        claudeSessionId: 'missing-session',
        sessionModel: 'claude-sonnet-4-6',
        sessionHarness: 'claude-code',
      })),
      isAgentStateServiceInProcess: vi.fn(() => Effect.succeed(true)),
    }));
    vi.doMock('../agent-runtime.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../agent-runtime.js')),
      emitAgentEvent,
    }));
    vi.doMock('../harness-resolve.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../harness-resolve.js')),
      resolveHarness: vi.fn(async () => 'claude-code'),
    }));
    vi.doMock('../agents/delivery.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../agents/delivery.js')),
      deliverInitialPromptWithRetry,
    }));

    try {
      const { getAgentState, resumeAgent, saveAgentStateSync } = await import('../agents.js');
      saveAgentStateSync({
        id: agentId,
        issueId: 'PAN-2895',
        workspace,
        harness: 'claude-code',
        role: 'review',
        model: 'claude-sonnet-4-6',
        status: 'stopped',
        startedAt: '2026-07-19T00:00:00.000Z',
        startedBy: 'reactive-lifecycle',
        sessionId: 'missing-session',
      } as any);
      const agentDir = join(tempHome, 'agents', agentId);
      writeFileSync(join(agentDir, 'sessions.json'), JSON.stringify(['missing-session']));
      writeFileSync(join(agentDir, 'runtime.json'), JSON.stringify({ claudeSessionId: 'missing-session' }));
      writeFileSync(join(agentDir, 'launcher.sh'), "claude --resume 'missing-session'\n");

      const result = await resumeAgent(agentId, 'continue review');

      expect(result).toMatchObject({ success: true, messageDelivered: true });
      expect(createSessionAsync).toHaveBeenCalledWith(
        agentId,
        workspace,
        expect.any(String),
        expect.objectContaining({
          env: expect.objectContaining({
            OVERDECK_AGENT_STARTED_BY: 'reactive-lifecycle',
          }),
        }),
      );
      expect(deliverInitialPromptWithRetry).toHaveBeenCalled();
      const sessionIndex = readSessionIndex(agentId);
      const freshSessionId = sessionIndex.at(-1)?.sessionId;
      expect(freshSessionId).not.toBe('missing-session');
      const launcher = readFileSync(join(agentDir, 'launcher.sh'), 'utf-8');
      expect(launcher).not.toContain("--resume 'missing-session'");
      expect(launcher).toContain(`--session-id '${freshSessionId}'`);
      expect(getAgentState(agentId)?.sessionId).toBe(freshSessionId);
      expect(emitAgentEvent).toHaveBeenCalledWith(
        agentId,
        expect.objectContaining({ kind: 'model_set', claudeSessionId: null }),
      );
      expect(emitAgentEvent).toHaveBeenCalledWith(
        agentId,
        expect.objectContaining({ kind: 'model_set', claudeSessionId: freshSessionId }),
      );
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('saved Claude transcript was missing'));
    } finally {
      process.env.HOME = originalHome;
      consoleSpy.mockRestore();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('PAN-2009: fresh-launches a stopped ohmypi agent when the prior ohmypi process is dead', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'pan-dead-pi-resume-'));
    const agentId = 'agent-pan-2009-review';
    const createSessionAsync = vi.fn(async () => {
      writeFileSync(join(tempHome, 'agents', agentId, 'ready.json'), JSON.stringify({
        agentId,
        sessionId: 'fresh-pi-session',
      }));
    });
    const killSessionAsync = vi.fn(async () => undefined);
    const writeOhmypiCommandSync = vi.fn();
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    vi.doMock('../workspace/stack-health.js', () => ({
      getWorkspaceStackHealth: vi.fn(() => Effect.succeed({ healthy: true, reasons: [], lastObserved: '2026-06-23T00:00:00.000Z' })),
    }));
    vi.doMock('../workspace/rebuild-stack.js', () => ({
      rebuildWorkspaceStack: vi.fn(() => Effect.succeed({ success: true })),
    }));
    vi.doMock('../projects.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../projects.js')),
      resolveProjectFromIssueSync: vi.fn(() => null),
    }));
    vi.doMock('../tmux.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../tmux.js')),
      sessionExists: vi.fn(() => Effect.succeed(true)),
      sessionExistsSync: vi.fn(() => true),
      killSession: vi.fn(() => Effect.promise(() => killSessionAsync())),
      createSession: vi.fn((...args: unknown[]) => Effect.promise(() => Promise.resolve(createSessionAsync(...args)))),
      listPaneValues: vi.fn(async () => []),
      capturePane: vi.fn(async () => ''),
      setOption: vi.fn(() => Effect.void),
    }));
    vi.doMock('../agent-runtime-mirror.js', () => ({
      getRuntimeSnapshot: vi.fn(() => Effect.succeed({
        activity: 'stopped',
        lastActivity: '2026-06-23T00:00:00.000Z',
        sessionModel: 'claude-sonnet-4-6',
        sessionHarness: 'ohmypi',
      })),
      isAgentStateServiceInProcess: vi.fn(() => Effect.succeed(true)),
    }));
    vi.doMock('../harness-resolve.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../harness-resolve.js')),
      resolveHarness: vi.fn(async () => 'ohmypi'),
    }));
    vi.doMock('../runtimes/ohmypi-fifo.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../runtimes/ohmypi-fifo.js')),
      writeOhmypiCommandSync,
    }));

    const { resumeAgent, saveAgentStateSync } = await import('../agents.js');
    saveAgentStateSync({
      id: agentId,
      issueId: 'PAN-2009',
      workspace,
      harness: 'ohmypi',
      role: 'review',
      model: 'claude-sonnet-4-6',
      status: 'stopped',
      startedAt: '2026-06-23T00:00:00.000Z',
    } as any);
    writeFileSync(join(tempHome, 'agents', agentId, 'sessions.json'), JSON.stringify(['dead-pi-session']));

    await expect(resumeAgent(agentId, 'continue review')).resolves.toMatchObject({
      success: true,
      messageDelivered: true,
    });

    expect(killSessionAsync).toHaveBeenCalled();
    expect(createSessionAsync).toHaveBeenCalled();
    expect(writeOhmypiCommandSync).toHaveBeenCalledWith(
      agentId,
      expect.objectContaining({ type: 'prompt', message: expect.stringContaining('continue review') }),
    );
    const launcher = readFileSync(join(tempHome, 'agents', agentId, 'launcher.sh'), 'utf-8');
    expect(launcher).not.toContain('--resume');
    expect(existsSync(join(tempHome, 'agents', agentId, 'sessions.json'))).toBe(true);
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('prior Pi process was dead'));

    consoleSpy.mockRestore();
    rmSync(workspace, { recursive: true, force: true });
  });

  it('resumes a status=starting agent whose tmux session died (runtime=stopped desync)', async () => {
    // Regression: an agent stuck in status='starting' (spawn got past model
    // resolution but tmux died mid-launch) with a dead session produces
    // runtime=stopped, status=starting. The deacon patrol would normally heal
    // starting→stopped, but only if it is running / not in OVERDECK_NO_RESUME.
    // The lifecycle UI model treats runtime=stopped as isStopped (enabling the
    // Resume button), but resumeAgent's gate only treated status='running' as
    // crashed — so status='starting' was bricked with
    // "Cannot resume agent in state: runtime=stopped, status=starting".
    // Fix: isCrashed now also covers status='starting' with no live session.
    const workspace = mkdtempSync(join(tmpdir(), 'pan-starting-resume-'));
    const agentId = 'agent-pan-2031-review';
    const createSessionAsync = vi.fn(async () => {
      writeFileSync(join(tempHome, 'agents', agentId, 'ready.json'), JSON.stringify({
        agentId,
        sessionId: 'fresh-session',
      }));
    });
    const killSessionAsync = vi.fn(async () => undefined);
    const writeOhmypiCommandSync = vi.fn();
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    vi.doMock('../workspace/stack-health.js', () => ({
      getWorkspaceStackHealth: vi.fn(() => Effect.succeed({ healthy: true, reasons: [], lastObserved: '2026-06-23T00:00:00.000Z' })),
    }));
    vi.doMock('../workspace/rebuild-stack.js', () => ({
      rebuildWorkspaceStack: vi.fn(() => Effect.succeed({ success: true })),
    }));
    vi.doMock('../projects.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../projects.js')),
      resolveProjectFromIssueSync: vi.fn(() => null),
    }));
    vi.doMock('../tmux.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../tmux.js')),
      sessionExists: vi.fn(() => Effect.succeed(false)),
      sessionExistsSync: vi.fn(() => false),
      killSession: vi.fn(() => Effect.promise(() => killSessionAsync())),
      createSession: vi.fn((...args: unknown[]) => Effect.promise(() => Promise.resolve(createSessionAsync(...args)))),
      listPaneValues: vi.fn(async () => []),
      capturePane: vi.fn(async () => ''),
      setOption: vi.fn(() => Effect.void),
    }));
    vi.doMock('../agent-runtime-mirror.js', () => ({
      getRuntimeSnapshot: vi.fn(() => Effect.succeed({
        activity: 'stopped',
        lastActivity: '2026-06-23T00:00:00.000Z',
        sessionModel: 'claude-sonnet-4-6',
        sessionHarness: 'ohmypi',
      })),
      isAgentStateServiceInProcess: vi.fn(() => Effect.succeed(true)),
    }));
    vi.doMock('../harness-resolve.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../harness-resolve.js')),
      resolveHarness: vi.fn(async () => 'ohmypi'),
    }));
    vi.doMock('../runtimes/ohmypi-fifo.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../runtimes/ohmypi-fifo.js')),
      writeOhmypiCommandSync,
    }));

    const { resumeAgent, saveAgentStateSync } = await import('../agents.js');
    saveAgentStateSync({
      id: agentId,
      issueId: 'PAN-2031',
      workspace,
      harness: 'ohmypi',
      role: 'review',
      model: 'claude-sonnet-4-6',
      status: 'starting', // <-- the stuck state from the bug report
      startedAt: '2026-06-23T00:00:00.000Z',
    } as any);
    writeFileSync(join(tempHome, 'agents', agentId, 'sessions.json'), JSON.stringify(['dead-session']));

    const result = await resumeAgent(agentId, 'continue review');

    // Before the fix this returned
    // { success: false, error: 'Cannot resume agent in state: runtime=stopped, status=starting' }
    expect(result).toMatchObject({ success: true, messageDelivered: true });
    expect(result.error).toBeUndefined();
    expect(createSessionAsync).toHaveBeenCalled();

    consoleSpy.mockRestore();
    rmSync(workspace, { recursive: true, force: true });
  });

  it('treats state.json without a valid role as missing', async () => {
    const { getAgentState } = await import('../agents.js');
    const dir = join(tempHome, 'agents', 'agent-pan-legacy');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), JSON.stringify({
      id: 'agent-pan-legacy',
      issueId: 'PAN-1048',
      workspace: '/tmp/workspace',
      model: 'claude-sonnet-4-6',
      status: 'running',
      startedAt: '2026-05-09T00:00:00.000Z',
    }));

    const state = getAgentState('agent-pan-legacy');
    expect(state).toBeNull();
  });

  it('drops legacy agent state directories missing role during startup scan', async () => {
    vi.doMock('../tmux.js', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('../tmux.js')),
      killSession: vi.fn(),
  killSessionSync: vi.fn(),
    }));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { warnOnBareNumericIssueIds } = await import('../agents.js');

    const legacyDir = join(tempHome, 'agents', 'agent-pan-legacy');
    const validDir = join(tempHome, 'agents', 'agent-pan-valid');
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(validDir, { recursive: true });
    writeFileSync(join(legacyDir, 'state.json'), JSON.stringify({
      id: 'agent-pan-legacy',
      issueId: 'PAN-1048',
      workspace: '/tmp/workspace',
      model: 'claude-sonnet-4-6',
      status: 'running',
      startedAt: '2026-05-09T00:00:00.000Z',
    }));
    writeFileSync(join(validDir, 'state.json'), JSON.stringify({
      id: 'agent-pan-valid',
      issueId: 'PAN-1048',
      workspace: '/tmp/workspace',
      role: 'work',
      model: 'claude-sonnet-4-6',
      status: 'running',
      startedAt: '2026-05-09T00:00:00.000Z',
    }));

    await warnOnBareNumericIssueIds();

    expect(existsSync(legacyDir)).toBe(false);
    expect(existsSync(validDir)).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith('[agents] Dropped 1 legacy agent state file(s) missing role');
    warnSpy.mockRestore();
  });
});
