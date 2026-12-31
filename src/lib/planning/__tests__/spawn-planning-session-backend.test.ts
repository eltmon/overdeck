/**
 * PAN-3960: `spawnPlanningSession` launches the planner through
 * `launchAgentPane` on the terminal backend the host selects — a Herdr pane
 * stamped `role=plan` on a Herdr host, a tmux session on a tmux host — and never
 * with a direct tmux `createSession`. Both backends are recording fakes
 * registered over the real adapters; nothing here touches a real tmux server or
 * Herdr socket.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import type { TerminalBackendName } from '../../terminal-backends/types.js';
import { fakeTerminalBackend, type FakeTerminalBackend } from '../../../../tests/helpers/fake-terminal-backend.js';

const mocks = vi.hoisted(() => ({
  host: 'herdr' as 'herdr' | 'tmux',
  resolveHarness: vi.fn(async () => 'claude-code'),
  prepareHarnessLaunch: vi.fn(async () => ({ binaryPath: '/opt/claude/bin/claude', pathExport: 'export PATH="$PATH"' })),
  tmuxCreateSession: vi.fn(() => Effect.succeed(undefined)),
  tmuxSessionExists: vi.fn(() => Effect.succeed(true)),
  tmuxSetOption: vi.fn(() => Effect.succeed(undefined)),
  tmuxExecAsync: vi.fn(async () => ({ stdout: '', stderr: '' })),
  createWorkspace: vi.fn(async () => ({ success: true, steps: [], errors: [] })),
}));

vi.mock('../../workspace-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../workspace-manager.js')>()),
  createWorkspace: mocks.createWorkspace,
}));

vi.mock('../../terminal-backends/select.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../terminal-backends/select.js')>();
  return {
    ...actual,
    hostTerminalBackendName: vi.fn(async () => mocks.host),
    // PAN-3956: a herdr host in these tests has a live session server.
    probeHerdrAvailability: vi.fn(async () => ({
      binary: '/usr/bin/herdr', session: 'overdeck', socket: '/tmp/herdr.sock', socketExists: true, available: true,
    })),
  };
});

vi.mock('../../terminal-backends/herdr.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../terminal-backends/herdr.js')>();
  return {
    ...actual,
    findHerdrAgent: vi.fn(async () => null),
    findHerdrAgentPane: vi.fn(async () => null),
  };
});

vi.mock('../../tmux.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tmux.js')>();
  return {
    ...actual,
    createSession: mocks.tmuxCreateSession,
    sessionExists: mocks.tmuxSessionExists,
    killSession: vi.fn(() => Effect.succeed(undefined)),
    setOption: mocks.tmuxSetOption,
    tmuxExecAsync: mocks.tmuxExecAsync,
  };
});

vi.mock('../../harness-resolve.js', () => ({ resolveHarness: mocks.resolveHarness }));

vi.mock('../../harness-binary.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../harness-binary.js')>();
  return { ...actual, prepareHarnessLaunch: mocks.prepareHarnessLaunch };
});

vi.mock('../../agents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../agents.js')>();
  return {
    ...actual,
    retrieveSpawnTimeMemoryContext: vi.fn(async () => ''),
    getAgentRuntimeBaseCommand: vi.fn(async () => 'claude --agent plan'),
    getProviderExportsForModel: vi.fn(async () => ''),
    deliverInitialPromptWithRetry: vi.fn(async () => ({ ok: true, path: 'herdr' })),
  };
});

import { spawnPlanningSession } from '../spawn-planning-session.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig } from '../../projects.js';
import { registerTerminalBackend } from '../../terminal-backends/registry.js';
import { getAgentState } from '../../agents.js';
import { isAgentStartInFlight, startClaimPath } from '../../agents/start-claim.js';

let herdr: FakeTerminalBackend;
let tmux: FakeTerminalBackend;
let tempHome: string;
let workspace: string;
let prevHome: string | undefined;
let prevOverdeckHome: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  herdr = fakeTerminalBackend('herdr');
  tmux = fakeTerminalBackend('tmux');
  registerTerminalBackend(herdr);
  registerTerminalBackend(tmux);

  tempHome = mkdtempSync(join(tmpdir(), 'pan-3960-plan-home-'));
  workspace = mkdtempSync(join(tmpdir(), 'pan-3960-plan-ws-'));
  // A non-empty workspace is an existing one: no workspace creation.
  writeFileSync(join(workspace, 'README.md'), '# workspace\n');
  prevHome = process.env.HOME;
  prevOverdeckHome = process.env.OVERDECK_HOME;
  process.env.HOME = tempHome;
  // The planner's state dir is ~/.overdeck/agents/<session> (homedir-based).
  process.env.OVERDECK_HOME = join(tempHome, '.overdeck');
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = prevOverdeckHome;
  rmSync(tempHome, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

function spawnPlanner(sessionName: string, paths = { workspacePath: workspace, projectPath: workspace }) {
  // The caller (start-planning route / CLI) creates the agent dir first.
  mkdirSync(join(tempHome, '.overdeck', 'agents', sessionName), { recursive: true });
  return spawnPlanningSession({
    issue: {
      id: 'PAN-3960',
      identifier: 'PAN-3960',
      title: 'Route planning through launchAgentPane',
      description: 'test',
      url: 'https://github.com/eltmon/overdeck/issues/3960',
      source: 'github',
    },
    ...paths,
    sessionName,
    workspaceLocation: 'local',
    model: 'claude-sonnet-5',
    harness: 'claude-code',
    startedBy: 'test',
  });
}

describe('spawnPlanningSession launches through the host backend (PAN-3960)', () => {
  it.each<TerminalBackendName>(['herdr', 'tmux'])('%s host', async (host) => {
    mocks.host = host;
    const sessionName = `planning-pan-3960-${host}`;

    const result = await spawnPlanner(sessionName);

    expect(result).toEqual({ success: true });
    const selected = host === 'herdr' ? herdr : tmux;
    const other = host === 'herdr' ? tmux : herdr;
    expect(other.starts).toHaveLength(0);
    expect(selected.starts).toHaveLength(1);
    const { workspace: ws, spec } = selected.starts[0]!;
    expect(ws.issueId).toBe('PAN-3960');
    const launcherScript = join(tempHome, '.overdeck', 'agents', sessionName, 'launcher.sh');
    expect(spec).toMatchObject({
      name: sessionName,
      cwd: workspace,
      argv: ['nice', '-n', '10', '--', 'bash', launcherScript],
      tokens: { issue: 'PAN-3960', role: 'plan', harness: 'claude-code', model: 'claude-sonnet-5' },
      env: expect.objectContaining({
        TERM: 'xterm-256color',
        OVERDECK_AGENT_ID: sessionName,
        OVERDECK_ISSUE_ID: 'PAN-3960',
        OVERDECK_SESSION_TYPE: 'plan',
        OVERDECK_AGENT_STARTED_BY: 'test',
      }),
    });
    // PAN-7479: a planner keeps the advisor setting of the user.
    expect(spec.env).not.toHaveProperty('CLAUDE_CODE_DISABLE_ADVISOR_TOOL');
    // Never a direct tmux session, on either host.
    expect(mocks.tmuxCreateSession).not.toHaveBeenCalled();
    expect(getAgentState(sessionName)).toMatchObject({ backend: host, role: 'plan', status: 'running' });

    // The keep-alive sleep loop is tmux-only: on Herdr it would be a non-shell
    // foreground process and a finished planner would read alive forever.
    const launcher = readFileSync(launcherScript, 'utf-8');
    if (host === 'tmux') expect(launcher).toContain('while true; do sleep 60; done');
    else expect(launcher).not.toContain('while true; do sleep 60; done');
    // PAN-4932: the planner gets the overdeck MCP server with its own token file.
    expect(launcher).toContain(`--mcp-config='${join(tempHome, '.overdeck', 'agents', sessionName, 'overdeck-mcp.json')}'`);
    expect(launcher).not.toContain('odk_');
    expect(statSync(join(tempHome, '.overdeck', 'agent-tokens', 'agent', sessionName, 'mcp-token')).mode & 0o777).toBe(0o600);
    // PAN-5754 WI-8: the planner is an isolated role.
    expect(launcher).toContain(`export OVERDECK_AGENT_TOKEN_FILE='${join(tempHome, '.overdeck', 'agent-tokens', 'agent', sessionName, 'mcp-token')}'`);
    expect(launcher).toContain('--settings "$PAN_ISO_SETTINGS"');
  });

  it('removes the ready.json of an earlier planner before it launches the pane (PAN-7877)', async () => {
    mocks.host = 'herdr';
    const sessionName = 'planning-pan-3960-ready';
    const readyPath = join(tempHome, '.overdeck', 'agents', sessionName, 'ready.json');
    mkdirSync(join(tempHome, '.overdeck', 'agents', sessionName), { recursive: true });
    writeFileSync(readyPath, '{"ready":true}');
    let readyAtLaunch: boolean | null = null;
    const start = herdr.startAgent.bind(herdr);
    herdr.startAgent = (ws, spec) => {
      readyAtLaunch = existsSync(readyPath);
      return start(ws, spec);
    };

    await spawnPlanner(sessionName);

    expect(readyAtLaunch).toBe(false);
  });

  it('keeps the tmux-only server hygiene on tmux and skips it on Herdr', async () => {
    mocks.host = 'tmux';
    await spawnPlanner('planning-pan-3960-hygiene-tmux');
    expect(mocks.tmuxExecAsync).toHaveBeenCalledWith(['set-environment', '-g', '-u', 'GITHUB_TOKEN']);
    expect(mocks.tmuxSetOption).toHaveBeenCalledWith('planning-pan-3960-hygiene-tmux', 'destroy-unattached', 'off');

    vi.clearAllMocks();
    mocks.host = 'herdr';
    await spawnPlanner('planning-pan-3960-hygiene-herdr');
    expect(mocks.tmuxExecAsync).not.toHaveBeenCalled();
    expect(mocks.tmuxSetOption).not.toHaveBeenCalled();
  });
});

describe('spawnPlanningSession pre-trusts the workspace (PAN-3905)', () => {
  it('writes the Claude Code trust entry for an existing workspace before launch', async () => {
    mocks.host = 'herdr';
    // HOME is the temp dir, so this is the only ~/.claude.json the helper can
    // touch. It must exist: the helper leaves a missing file alone.
    const claudeJsonPath = join(tempHome, '.claude.json');
    writeFileSync(claudeJsonPath, JSON.stringify({ projects: {} }));

    const result = await spawnPlanner('planning-pan-3905-trust');

    expect(result).toEqual({ success: true });
    expect(herdr.starts).toHaveLength(1);
    const data = JSON.parse(readFileSync(claudeJsonPath, 'utf-8'));
    expect(data.projects[workspace]).toMatchObject({ hasTrustDialogAccepted: true });
  });
});

describe('spawnPlanningSession holds a start claim for the whole launch (PAN-6068)', () => {
  it('is in flight to the stuck-launch settle while it launches, and releases the claim after', async () => {
    mocks.host = 'herdr';
    const sessionName = 'planning-pan-6068-claim';
    let inFlightDuringLaunch: boolean | undefined;
    mocks.resolveHarness.mockImplementationOnce(async () => {
      inFlightDuringLaunch = await isAgentStartInFlight(sessionName);
      return 'claude-code';
    });

    const result = await spawnPlanner(sessionName);

    expect(result).toEqual({ success: true });
    expect(inFlightDuringLaunch).toBe(true);
    expect(existsSync(startClaimPath(sessionName))).toBe(false);
  });
});

describe('spawnPlanningSession and the issue folder (PAN-8091)', () => {
  let project: string;
  let workspacePath: string;
  let calls: string;

  beforeEach(() => {
    mocks.host = 'herdr';
    project = join(tempHome, 'notes');
    workspacePath = join(project, 'workspaces', 'feature-pan-3960');
    mkdirSync(project);
    // A `pan` and a `git` that record how they were called.
    calls = join(tempHome, 'calls');
    const bin = join(tempHome, 'bin');
    mkdirSync(bin);
    for (const name of ['pan', 'git']) writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $@" >> '${calls}'\nexit 1\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
    saveProjectsConfig({ projects: { notes: { name: 'Notes', path: project, issue_prefix: 'PAN', workspace: { default_branch: 'main' } } } });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(PROJECTS_CONFIG_FILE, { force: true });
  });

  it('is a normal directory in a folder without Git: no worktree, and no pan workspace create', async () => {
    expect(await spawnPlanner('planning-pan-3960-plain', { workspacePath, projectPath: project })).toEqual({ success: true });
    expect(mocks.createWorkspace).not.toHaveBeenCalled();
    // The launch asks git about the folder and goes on without an answer.
    expect(existsSync(calls) ? readFileSync(calls, 'utf-8') : '').not.toMatch(/^pan |^git (worktree|init|commit)/m);
    expect(statSync(workspacePath).isDirectory()).toBe(true);
    // Nothing else, so that a later worktree can be made around it.
    expect(readdirSync(workspacePath).filter((name) => name !== '.pan')).toEqual(['.overdeck']);
    expect(herdr.starts[0]!.spec).toMatchObject({ cwd: workspacePath });
    const prompt = readFileSync(join(tempHome, '.overdeck', 'agents', 'planning-pan-3960-plain', 'planning-prompt.md'), 'utf-8');
    expect(prompt).toContain(`The project's files are in \`${project}\``);
  });

  it('gets a worktree around its plan files once the folder is a repository', async () => {
    mkdirSync(join(project, '.git'));
    for (const dir of ['.pan', '.overdeck']) mkdirSync(join(workspacePath, dir), { recursive: true });
    await spawnPlanner('planning-pan-3960-repo', { workspacePath, projectPath: project });
    expect(mocks.createWorkspace).toHaveBeenCalledWith(expect.objectContaining({ featureName: 'pan-3960' }));
  });
});
