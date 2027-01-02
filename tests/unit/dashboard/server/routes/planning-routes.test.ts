/**
 * Review of #3992 (PAN-3960): the dashboard planning routes decide planner
 * liveness with the liveness oracle, close a finished planner's residue before
 * relaunching it, and report a failed Stop as a failure.
 *
 * M1 — a finished Herdr planner leaves its pane (and possibly an `exited` agent
 *      record) behind. "A pane exists" read that as a live planner: the user's
 *      message went to a dead shell and the planner was never relaunched.
 * L2 — `closeAgentPane` answered false both for "nothing was running" and for
 *      "the close failed", so a failed Stop reported `alreadyStopped`.
 *
 * Every terminal and liveness call is mocked; nothing touches tmux or Herdr.
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Layer, Stream } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  projectPath: '',
  isAlive: vi.fn(),
  closeAgentPane: vi.fn(),
  closeAgentPaneDetailed: vi.fn(),
  launchAgentPane: vi.fn(),
  deliverAgentMessage: vi.fn(),
  ensureOnCurrentClaudeAccount: vi.fn(),
  resolveModel: vi.fn(),
  ensureAutoApproveHookReady: vi.fn(async () => undefined),
  appended: [] as Record<string, unknown>[],
  launcherConfigs: [] as Record<string, unknown>[],
}));

vi.mock('../../../../../src/lib/agents/hook-readiness.js', () => ({
  ensureAutoApproveHookReady: mocks.ensureAutoApproveHookReady,
}));

vi.mock('../../../../../src/lib/agents/liveness.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../src/lib/agents/liveness.js')>();
  return { ...actual, isAlive: mocks.isAlive };
});

vi.mock('../../../../../src/lib/terminal-backends/launch.js', () => ({
  closeAgentPane: mocks.closeAgentPane,
  closeAgentPaneDetailed: mocks.closeAgentPaneDetailed,
  launchAgentPane: mocks.launchAgentPane,
}));

vi.mock('../../../../../src/lib/agents/delivery.js', () => ({
  deliverAgentMessage: mocks.deliverAgentMessage,
}));

vi.mock('../../../../../src/lib/claude-account-use.js', () => ({
  ensureOnCurrentClaudeAccount: mocks.ensureOnCurrentClaudeAccount,
}));

vi.mock('../../../../../src/lib/remote/remote-agents.js', () => ({
  loadRemoteAgentState: () => null,
}));

vi.mock('../../../../../src/dashboard/server/routes/misc/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../src/dashboard/server/routes/misc/shared.js')>();
  return {
    ...actual,
    isGitHubIssue: () => ({ isGitHub: false }),
  };
});

vi.mock('../../../../../src/lib/issue-project-path.js', () => ({ issueProjectPath: () => mocks.projectPath }));
vi.mock('../../../../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../src/lib/projects.js')>();
  return {
    ...actual,
    extractTeamPrefix: () => 'PAN',
  };
});

vi.mock('../../../../../src/lib/harness-binary.js', () => ({
  prepareHarnessLaunch: async () => ({ binaryPath: '/opt/claude/bin/claude', pathExport: 'export PATH="$PATH"' }),
}));

vi.mock('../../../../../src/lib/briefing-freshness.js', () => ({
  ensureSessionContextBriefingFile: async () => '/tmp/briefing.md',
}));

vi.mock('../../../../../src/lib/claude-permissions.js', () => ({
  getClaudePermissionFlagsString: () => '--permission-mode auto',
  // PAN-5151: ensureAutoApproveHookReady() resolves the mode via this module;
  // 'bypass' keeps it a no-op so these tests, which exercise planner
  // relaunch/launch-window coordination rather than permission mode, are
  // unaffected by the auto-approve hook guard.
  resolvePermissionMode: () => 'bypass',
}));

vi.mock('../../../../../src/lib/settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../src/lib/settings.js')>();
  return { ...actual, getAgentCommand: () => ({ command: 'claude', args: [] }) };
});

vi.mock('../../../../../src/lib/config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../src/lib/config-yaml.js')>();
  return { ...actual, loadConfigSync: () => ({ config: {} }), resolveModel: mocks.resolveModel };
});

vi.mock('../../../../../src/lib/launcher-generator.js', () => ({
  generateLauncherScript: (config: Record<string, unknown>) => {
    mocks.launcherConfigs.push(config);
    return '#!/usr/bin/env bash\n';
  },
}));

vi.mock('../../../../../src/lib/tmux.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../src/lib/tmux.js')>();
  return { ...actual, resizeWindow: () => Effect.succeed(undefined) };
});

import { getAgentState, saveAgentStateSync } from '../../../../../src/lib/agents/agent-state.js';
import { buildGitGuardLines } from '../../../../../src/lib/launcher-git-guard.js';
import { resolveCommitTrailerOptOut } from '../../../../../src/lib/projects/commit-trailers.js';
import { recordPlanningFinalized } from '../../../../../src/lib/planning/planner-handoff.js';
import { planningRouteLayer } from '../../../../../src/dashboard/server/routes/misc/planning.js';
import { EventStoreService } from '../../../../../src/dashboard/server/services/domain-services.js';

const ISSUE = 'PAN-3960';
const PLANNER = 'planning-pan-3960';

const eventStoreLayer = Layer.succeed(EventStoreService, {
  append: (event: Record<string, unknown>) => Effect.sync(() => { mocks.appended.push(event); return 1; }),
  appendAsync: () => Effect.succeed(1),
  readFrom: () => Effect.succeed([]),
  queryByType: () => Effect.succeed([]),
  getLatestSequence: Effect.succeed(0),
  streamEvents: Stream.empty,
});

async function call(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method,
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(planningRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
    ).pipe(Effect.provide(eventStoreLayer)),
  ));
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

let prevOverdeckHome: string | undefined;

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.ensureOnCurrentClaudeAccount.mockResolvedValue({ outcome: 'not-stranded' });
  mocks.appended.length = 0;
  mocks.launcherConfigs.length = 0;
  mocks.projectPath = await mkdtemp(join(tmpdir(), 'pan-3960-planning-routes-'));
  await mkdir(join(mocks.projectPath, 'workspaces', 'feature-pan-3960', '.pan'), { recursive: true });
  prevOverdeckHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = join(mocks.projectPath, 'home');
  mocks.closeAgentPane.mockResolvedValue(true);
  mocks.launchAgentPane.mockResolvedValue({
    backend: 'herdr', workspaceId: 'w1', paneId: 'w1:p2', terminalId: 'term-2', agentName: PLANNER,
  });
  mocks.deliverAgentMessage.mockResolvedValue({ ok: true, path: 'herdr' });
  mocks.resolveModel.mockReturnValue('claude-sonnet-5');
  mocks.ensureAutoApproveHookReady.mockImplementation(async () => undefined);
});

afterEach(async () => {
  if (prevOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = prevOverdeckHome;
  await rm(mocks.projectPath, { recursive: true, force: true });
});

describe('POST /api/planning/:issueId/message (M1)', () => {
  it('closes a dead planner on Herdr, then relaunches it — the message is not sent to the residue', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'pane-dead' });

    const response = await call('POST', `/api/planning/${ISSUE}/message`, { message: 'use option B' });

    expect(response.status).toBe(200);
    expect(response.body.message).toBe('Planning session restarted in interactive mode');
    expect(mocks.isAlive).toHaveBeenCalledWith(PLANNER);
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
    expect(mocks.closeAgentPane).toHaveBeenCalledWith(PLANNER);
    expect(mocks.launchAgentPane).toHaveBeenCalledWith(expect.objectContaining({
      agentId: PLANNER,
      tokens: expect.objectContaining({ issue: ISSUE, role: 'plan' }),
    }));
    expect(mocks.closeAgentPane.mock.invocationCallOrder[0]!)
      .toBeLessThan(mocks.launchAgentPane.mock.invocationCallOrder[0]!);
  });

  it('gives the continued planner the overdeck MCP server (PAN-4932)', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'pane-dead' });

    const response = await call('POST', `/api/planning/${ISSUE}/message`, { message: 'use option B' });

    expect(response.status).toBe(200);
    expect(mocks.launcherConfigs).toHaveLength(1);
    expect(mocks.launcherConfigs[0]!.overdeckMcpConfig).toBe(join(mocks.projectPath, 'home', 'agents', PLANNER, 'overdeck-mcp.json'));
    expect(JSON.stringify(mocks.launcherConfigs[0])).not.toContain('odk_');
    const agentDir = join(mocks.projectPath, 'home', 'agents', PLANNER);
    expect(await readFile(join(agentDir, 'continuation-launcher.sh'), 'utf8')).not.toContain('odk_');
    expect((await stat(join(mocks.projectPath, 'home', 'agent-tokens', 'agent', PLANNER, 'mcp-token'))).mode & 0o777).toBe(0o600);
    // PAN-5754 WI-8: the continued planner is an isolated role.
    expect((mocks.launcherConfigs[0] as { isolation?: { env: Record<string, string> } }).isolation?.env.OVERDECK_AGENT_TOKEN_FILE)
      .toBe(join(mocks.projectPath, 'home', 'agent-tokens', 'agent', PLANNER, 'mcp-token'));
  });

  it('gives the continued planner its own git and gh shims (PAN-6869)', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'pane-dead' });

    await call('POST', `/api/planning/${ISSUE}/message`, { message: 'use option B' });

    // The route's generator is mocked above; build the real script from what the route passed.
    const { generateLauncherScript } = await vi.importActual<typeof import('../../../../../src/lib/launcher-generator.js')>(
      '../../../../../src/lib/launcher-generator.js',
    );
    const launcher = generateLauncherScript(mocks.launcherConfigs[0] as unknown as Parameters<typeof generateLauncherScript>[0]);
    const workspace = join(mocks.projectPath, 'workspaces', 'feature-pan-3960');
    expect(launcher).toContain(buildGitGuardLines(PLANNER, workspace, 'default', 'plan', resolveCommitTrailerOptOut()).join('\n'));
    expect(launcher).toContain(`export PATH="${join(mocks.projectPath, 'home', 'agents', PLANNER, 'git-guard')}:$PATH"`);
    expect(launcher).toContain(`export OVERDECK_AGENT_ID='${PLANNER}'`);
    expect(launcher).toContain(`export OVERDECK_ISSUE_ID='${ISSUE}'`);
    expect(launcher).toContain("export OVERDECK_SESSION_TYPE='plan'");
  });

  it('gives the continued planner no inherited compaction window (PAN-7458)', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'pane-dead' });

    await call('POST', `/api/planning/${ISSUE}/message`, { message: 'use option B' });

    const { generateLauncherScript } = await vi.importActual<typeof import('../../../../../src/lib/launcher-generator.js')>(
      '../../../../../src/lib/launcher-generator.js',
    );
    const launcher = generateLauncherScript(mocks.launcherConfigs[0] as unknown as Parameters<typeof generateLauncherScript>[0]);
    expect(launcher).toContain('\nunset CLAUDE_CODE_AUTO_COMPACT_WINDOW\n');
    // Only that variable: a proxied model's address must survive this launch.
    expect(launcher).not.toContain('unset ANTHROPIC_BASE_URL');
  });

  it('records the relaunched claude-code harness, so the oracle probes the right process next time', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'runtime-missing' });
    saveAgentStateSync({
      id: PLANNER,
      issueId: ISSUE,
      workspace: join(mocks.projectPath, 'workspaces', 'feature-pan-3960'),
      harness: 'codex',
      role: 'plan',
      model: 'gpt-5.6',
      status: 'running',
      startedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    });

    await call('POST', `/api/planning/${ISSUE}/message`, { message: 'continue' });

    expect(getAgentState(PLANNER)).toMatchObject({
      status: 'running',
      harness: 'claude-code',
      model: 'claude-sonnet-5',
      backend: 'herdr',
      paneId: 'w1:p2',
    });
  });

  // Review of #4018 (L3): until the harness is in the pane the oracle reports
  // a starting planner dead. A second message then must not kill it.
  it('marks the planner starting, with its harness, before it closes or launches anything', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'pane-dead' });
    const seen: Array<Record<string, unknown> | null> = [];
    mocks.closeAgentPane.mockImplementation(async () => {
      seen.push(getAgentState(PLANNER) as Record<string, unknown> | null);
      return true;
    });

    await call('POST', `/api/planning/${ISSUE}/message`, { message: 'continue' });

    expect(seen[0]).toMatchObject({ status: 'starting', harness: 'claude-code', model: 'claude-sonnet-5' });
  });

  it('delivers a second message sent during the launch window instead of relaunching again', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'runtime-missing' });

    await call('POST', `/api/planning/${ISSUE}/message`, { message: 'first' });
    const second = await call('POST', `/api/planning/${ISSUE}/message`, { message: 'second' });

    expect(second.body.message).toBe('Message sent to active session');
    expect(mocks.closeAgentPane).toHaveBeenCalledTimes(1);
    expect(mocks.launchAgentPane).toHaveBeenCalledTimes(1);
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(PLANNER, 'second', 'planning user message');
  });

  it('relaunches once the launch window has passed and the oracle still reports it dead', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-09-23T10:00:00Z'));
      mocks.isAlive.mockResolvedValue({ alive: false, reason: 'runtime-missing' });
      await call('POST', `/api/planning/${ISSUE}/message`, { message: 'first' });

      vi.setSystemTime(new Date('2026-09-23T10:00:59Z'));
      await call('POST', `/api/planning/${ISSUE}/message`, { message: 'inside window' });
      expect(mocks.launchAgentPane).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date('2026-09-23T10:01:01Z'));
      const late = await call('POST', `/api/planning/${ISSUE}/message`, { message: 'after window' });
      expect(late.body.message).toBe('Planning session restarted in interactive mode');
      expect(mocks.launchAgentPane).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failed launch drops the launch window, so the next message relaunches', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'pane-dead' });
    mocks.launchAgentPane.mockRejectedValueOnce(new Error('herdr detection timed out'));

    const failed = await call('POST', `/api/planning/${ISSUE}/message`, { message: 'first' });
    expect(failed.status).toBe(500);
    expect(getAgentState(PLANNER)?.status).toBe('error');

    await call('POST', `/api/planning/${ISSUE}/message`, { message: 'retry' });
    expect(mocks.launchAgentPane).toHaveBeenCalledTimes(2);
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
  });

  it('the status route reports a planner inside its launch window as active', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'runtime-missing' });
    await call('POST', `/api/planning/${ISSUE}/message`, { message: 'first' });

    const status = await call('GET', `/api/planning/${ISSUE}/status`);

    expect(status.body).toMatchObject({ active: true });
  });

  it('delivers to a live planner and neither closes nor relaunches it', async () => {
    mocks.isAlive.mockResolvedValue({ alive: true, paneAlive: true });

    const response = await call('POST', `/api/planning/${ISSUE}/message`, { message: 'use option B' });

    expect(response.status).toBe(200);
    expect(response.body.message).toBe('Message sent to active session');
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(PLANNER, 'use option B', 'planning user message');
    expect(mocks.closeAgentPane).not.toHaveBeenCalled();
    expect(mocks.launchAgentPane).not.toHaveBeenCalled();
  });

  it('PAN-6360: moves a live planner still on the old Claude account before delivering', async () => {
    mocks.isAlive.mockResolvedValue({ alive: true, paneAlive: true });
    const order: string[] = [];
    mocks.ensureOnCurrentClaudeAccount.mockImplementation(async () => { order.push('move'); return { outcome: 'moved' }; });
    mocks.deliverAgentMessage.mockImplementation(async () => { order.push('deliver'); return { ok: true, path: 'herdr' }; });

    const response = await call('POST', `/api/planning/${ISSUE}/message`, { message: 'use option B' });

    expect(response.status).toBe(200);
    expect(mocks.ensureOnCurrentClaudeAccount).toHaveBeenCalledWith(PLANNER, 'composer');
    expect(order).toEqual(['move', 'deliver']);
  });

  it('PAN-6360: a failed planner move answers 502 and delivers nothing', async () => {
    mocks.isAlive.mockResolvedValue({ alive: true, paneAlive: true });
    mocks.ensureOnCurrentClaudeAccount.mockResolvedValue({ outcome: 'failed', error: 'Resume failed' });

    const response = await call('POST', `/api/planning/${ISSUE}/message`, { message: 'use option B' });

    expect(response.status).toBe(502);
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
  });

  it('treats an indeterminate probe as live — never relaunches over a possibly-live planner', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'runtime-indeterminate' });

    await call('POST', `/api/planning/${ISSUE}/message`, { message: 'hello' });

    expect(mocks.deliverAgentMessage).toHaveBeenCalled();
    expect(mocks.closeAgentPane).not.toHaveBeenCalled();
    expect(mocks.launchAgentPane).not.toHaveBeenCalled();
  });
});

// PAN-4160: the relaunch uses the configured plan model, and fails loudly when
// it cannot be resolved; it never falls back to a literal model ID.
describe('POST /api/planning/:issueId/message: plan model resolution (PAN-4160)', () => {
  it('launches the planner on the configured plan model', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'pane-dead' });
    mocks.resolveModel.mockReturnValue('claude-opus-5-5');

    const response = await call('POST', `/api/planning/${ISSUE}/message`, { message: 'continue' });

    expect(response.status).toBe(200);
    expect(mocks.resolveModel).toHaveBeenCalledWith('plan', undefined, expect.anything());
    expect(mocks.launchAgentPane).toHaveBeenCalledWith(expect.objectContaining({
      tokens: expect.objectContaining({ model: 'claude-opus-5-5' }),
    }));
    expect(getAgentState(PLANNER)?.model).toBe('claude-opus-5-5');
  });

  it('returns a "No default model configured" error and touches nothing when the plan model cannot be resolved', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'pane-dead' });
    mocks.resolveModel.mockImplementation(() => {
      throw new Error('config.yaml: roles.plan.model references workhorse:plan but workhorses.plan is not defined');
    });
    const planningDir = join(mocks.projectPath, 'workspaces', 'feature-pan-3960', '.pan');
    const outputFile = join(planningDir, 'output.jsonl');
    await writeFile(outputFile, '{}\n');

    const response = await call('POST', `/api/planning/${ISSUE}/message`, { message: 'continue' });

    expect(response.status).toBe(500);
    expect(response.body.success).toBe(false);
    expect(String(response.body.error)).toContain('No default model configured for the plan role');
    expect(String(response.body.error)).toContain('workhorses.plan is not defined');
    expect(mocks.closeAgentPane).not.toHaveBeenCalled();
    expect(mocks.launchAgentPane).not.toHaveBeenCalled();
    expect(getAgentState(PLANNER)).toBeNull();
    // The conversation log is not moved aside, so a retry after fixing the
    // config still rebuilds the continuation prompt from it.
    expect(existsSync(outputFile)).toBe(true);
    expect(existsSync(join(planningDir, 'CONTINUATION_PROMPT.md'))).toBe(false);
  });


  it('answers 409 and touches nothing when the plan model is a Gemini model (PAN-7431)', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'pane-dead' });
    mocks.resolveModel.mockReturnValue('gemini-4-argon');

    const response = await call('POST', `/api/planning/${ISSUE}/message`, { message: 'continue' });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe(
      `Gemini models run only through Antigravity. Select the Antigravity harness. Start planning again: pan plan ${ISSUE}.`,
    );
    expect(mocks.closeAgentPane).not.toHaveBeenCalled();
    expect(mocks.launchAgentPane).not.toHaveBeenCalled();
    expect(existsSync(join(mocks.projectPath, 'workspaces', 'feature-pan-3960', '.pan', 'CONTINUATION_PROMPT.md'))).toBe(false);
  });

  it('returns a 500 and touches nothing when the auto-approve-hook guard refuses the launch (PAN-5151)', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'pane-dead' });
    mocks.ensureAutoApproveHookReady.mockRejectedValue(new Error('auto-approve hook not registered; run pan sync'));
    const planningDir = join(mocks.projectPath, 'workspaces', 'feature-pan-3960', '.pan');
    const outputFile = join(planningDir, 'output.jsonl');
    await writeFile(outputFile, '{}\n');

    const response = await call('POST', `/api/planning/${ISSUE}/message`, { message: 'continue' });

    expect(response.status).toBe(500);
    expect(String(response.body.error)).toContain('auto-approve hook not registered');
    expect(mocks.launchAgentPane).not.toHaveBeenCalled();
    // A refused launch must not rename output.jsonl or overwrite
    // CONTINUATION_PROMPT.md — the retry still needs the prior conversation.
    expect(existsSync(outputFile)).toBe(true);
    expect(existsSync(join(planningDir, 'CONTINUATION_PROMPT.md'))).toBe(false);
  });
});

describe('GET /api/planning/:issueId/status (M1)', () => {
  it('reports a dead planner as not active', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'pane-dead' });

    const response = await call('GET', `/api/planning/${ISSUE}/status`);

    expect(response.body).toMatchObject({ active: false, sessionName: PLANNER });
  });

  it('reports a live planner as active', async () => {
    mocks.isAlive.mockResolvedValue({ alive: true, paneAlive: true });

    const response = await call('GET', `/api/planning/${ISSUE}/status`);

    expect(response.body).toMatchObject({ active: true, sessionName: PLANNER });
  });

  // PAN-6316: an indeterminate probe is not, by itself, a session — the status
  // route needs positive evidence from the planner's own agent record.
  it('reports an indeterminate probe with no agent record as not active', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'runtime-indeterminate' });

    const response = await call('GET', `/api/planning/${ISSUE}/status`);

    expect(response.body).toMatchObject({ active: false, sessionName: PLANNER });
  });

  it('reports an indeterminate probe with a running agent record as active', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'runtime-indeterminate' });
    saveAgentStateSync({
      id: PLANNER,
      issueId: ISSUE,
      workspace: join(mocks.projectPath, 'workspaces', 'feature-pan-3960'),
      harness: 'claude-code',
      role: 'plan',
      model: 'claude-sonnet-5',
      status: 'running',
      startedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    });

    const response = await call('GET', `/api/planning/${ISSUE}/status`);

    expect(response.body).toMatchObject({ active: true, sessionName: PLANNER });
  });

  it('reports an indeterminate probe with a stopped agent record as not active', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'runtime-indeterminate' });
    saveAgentStateSync({
      id: PLANNER,
      issueId: ISSUE,
      workspace: join(mocks.projectPath, 'workspaces', 'feature-pan-3960'),
      harness: 'claude-code',
      role: 'plan',
      model: 'claude-sonnet-5',
      status: 'stopped',
      startedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    });

    const response = await call('GET', `/api/planning/${ISSUE}/status`);

    expect(response.body).toMatchObject({ active: false, sessionName: PLANNER });
  });

  it('reports a rejected isAlive probe with no agent record as not active', async () => {
    mocks.isAlive.mockRejectedValue(new Error('herdr transport unavailable'));

    const response = await call('GET', `/api/planning/${ISSUE}/status`);

    expect(response.body).toMatchObject({ active: false, sessionName: PLANNER });
  });
});

describe('GET /api/planning/:issueId/status: finished (PAN-8473)', () => {
  const workspace = () => join(mocks.projectPath, 'workspaces', 'feature-pan-3960');

  function plannerLaunchedAt(startedAt: Date): void {
    saveAgentStateSync({
      id: PLANNER,
      issueId: ISSUE,
      workspace: workspace(),
      harness: 'claude-code',
      role: 'plan',
      model: 'claude-sonnet-5',
      status: 'running',
      startedAt: startedAt.toISOString(),
    });
  }

  async function writeApprovedPlan(): Promise<void> {
    await writeFile(join(workspace(), '.pan', 'spec.vbrief.json'), JSON.stringify({
      xBRIEFInfo: { version: '0.5' },
      plan: { id: 'pan-3960', title: 'A plan', status: 'approved', items: [], edges: [] },
    }));
  }

  const status = async () => (await call('GET', `/api/planning/${ISSUE}/status`)).body;

  beforeEach(() => { mocks.isAlive.mockResolvedValue({ alive: true, paneAlive: true }); });

  it('reports finished after this planner handed in its plan', async () => {
    plannerLaunchedAt(new Date(Date.now() - 10 * 60_000));
    recordPlanningFinalized(workspace(), ISSUE, PLANNER);

    expect(await status()).toMatchObject({ finished: true });
  });

  it('is not finished while the plan is only an approved draft', async () => {
    plannerLaunchedAt(new Date(Date.now() - 10 * 60_000));
    await writeApprovedPlan();

    expect(await status()).toMatchObject({ planningCompleted: true, finished: false });
  });

  it('is not finished on a replan with an older finalize entry', async () => {
    await writeApprovedPlan();
    recordPlanningFinalized(workspace(), ISSUE, PLANNER);
    plannerLaunchedAt(new Date(Date.now() + 60_000));

    expect(await status()).toMatchObject({ planningCompleted: true, finished: false });
  });
});

describe('DELETE /api/planning/:issueId (L2)', () => {
  it('reports success when the planner was closed', async () => {
    mocks.closeAgentPaneDetailed.mockResolvedValue({ outcome: 'closed' });

    const response = await call('DELETE', `/api/planning/${ISSUE}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true });
  });

  it('reports already stopped when nothing was running', async () => {
    mocks.closeAgentPaneDetailed.mockResolvedValue({ outcome: 'absent' });

    const response = await call('DELETE', `/api/planning/${ISSUE}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, alreadyStopped: true });
  });

  it('reports a failure when the close failed', async () => {
    mocks.closeAgentPaneDetailed.mockResolvedValue({ outcome: 'failed', reason: 'pane.close timed out' });

    const response = await call('DELETE', `/api/planning/${ISSUE}`);

    expect(response.status).toBe(500);
    expect(response.body.success).toBe(false);
    expect(String(response.body.error)).toContain('pane.close timed out');
  });
});
