/**
 * PAN-6364 WI-1: `pan bot tell` against a mocked `callDashboard` — the body it
 * sends (absolute files, the `from` default, no null fields), the output, the
 * refusal lines, and one contract case through the real bot task service.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { BotCliDeps } from '../../../src/cli/commands/bot-shared.js';

const { DashboardUnreachableError } = await import('../../../src/cli/commands/dashboard-call.js');
const { NOT_RUNNING } = await import('../../../src/cli/commands/bot-shared.js');
const { runBotTell } = await import('../../../src/cli/commands/bot-tell.js');
// Loaded once at module scope: the service's import graph is large, so a cold
// import inside the test would eat its timeout.
const { createBotTaskService } = await import('../../../src/dashboard/server/services/bot-tasks.js');
const { resolveSendFile } = await import('../../../src/lib/bot-tasks/files.js');
const { closeOverdeckDatabase } = await import('../../../src/lib/overdeck/infra.js');

type Call = { path: string; init: { method: string; body?: unknown } };

const CLIENT_A = 'odc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const CLIENT_B = 'odc_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const T0 = Date.parse('2026-12-09T12:00:00.000Z');

let calls: Call[];
let stdout: string[];
let stderr: string[];
let answer: (call: Call) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function makeDeps(overrides: Partial<BotCliDeps> = {}): BotCliDeps {
  return {
    callDashboard: async (path, init) => {
      const call = { path, init };
      calls.push(call);
      return answer(call);
    },
    stdout: (line) => { stdout.push(line); },
    stderr: (line) => { stderr.push(line); },
    env: {},
    cwd: '/work/space',
    now: () => T0,
    ...overrides,
  };
}

function task(sender: { kind: 'agent' | 'conversation' | 'operator'; id: string | null; label: string }) {
  return {
    id: 'bt_0123456789abcdef',
    bot: { clientId: CLIENT_A, name: 'Grok Bot' },
    sender,
    status: 'queued',
    text: 'post this',
    files: [],
    createdAt: new Date(T0).toISOString(),
    expiresAt: new Date(T0 + 168 * 3_600_000).toISOString(),
    claimedAt: null,
    reportedAt: null,
    report: null,
    delivery: { state: 'pending', error: null },
  };
}

function sentBody(): Record<string, unknown> {
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ path: '/api/bot-tasks', init: { method: 'POST' } });
  return calls[0]!.init.body as Record<string, unknown>;
}

beforeEach(() => {
  calls = [];
  stdout = [];
  stderr = [];
  answer = () => json({ task: task({ kind: 'operator', id: null, label: 'operator' }) }, 201);
});

describe('pan bot tell (PAN-6364 WI-1)', () => {
  it('makes a relative --file absolute against the cwd and passes an absolute one unchanged (ac1)', async () => {
    await expect(runBotTell(makeDeps(), 'Grok Bot', 'post this', { file: ['./video.mp4', '/abs/clip.mov'] })).resolves.toBe(0);
    expect(sentBody().files).toEqual(['/work/space/video.mp4', '/abs/clip.mov']);
  });

  it('defaults from to the agent id, then the conversation name, and never sends one from an isolated agent (ac2)', async () => {
    const fromWith = async (env: NodeJS.ProcessEnv, from?: string): Promise<Record<string, unknown>> => {
      calls = [];
      await runBotTell(makeDeps({ env }), 'Grok Bot', 'hi', from === undefined ? {} : { from });
      return sentBody();
    };
    expect((await fromWith({ OVERDECK_AGENT_ID: 'agent-pan-1', OVERDECK_CONVERSATION: 'conv-a' })).from).toBe('agent-pan-1');
    expect((await fromWith({ OVERDECK_CONVERSATION: 'conv-a' })).from).toBe('conv-a');
    expect((await fromWith({ OVERDECK_AGENT_ID: 'conv-video-chat', OVERDECK_CONVERSATION: 'conv-video-chat' })).from).toBe('conv-video-chat');
    expect((await fromWith({ OVERDECK_CONVERSATION: 'conv-video-chat' })).from).toBe('conv-video-chat');
    expect((await fromWith({}, 'conv-x')).from).toBe('conv-x');
    expect('from' in (await fromWith({}))).toBe(false);
    expect((await fromWith({ OVERDECK_AGENT_ID: 'agent-pan-1' }, 'x')).from).toBe('x');
    expect('from' in (await fromWith({ OVERDECK_AGENT_TOKEN_FILE: '/run/agent.token', OVERDECK_AGENT_ID: 'agent-pan-1' }))).toBe(false);
  });

  it('sends exactly bot and text without options, a numeric expiry, and refuses a non-integer --expires locally (ac1, ac3)', async () => {
    await runBotTell(makeDeps(), 'Grok Bot', 'hi', {});
    expect(Object.keys(sentBody()).sort()).toEqual(['bot', 'text']);
    expect(sentBody()).toEqual({ bot: 'Grok Bot', text: 'hi' });

    calls = [];
    await runBotTell(makeDeps(), 'Grok Bot', 'hi', { expires: '24' });
    expect(sentBody().expiresInHours).toBe(24);

    for (const expires of ['2.5', 'abc']) {
      calls = [];
      stderr = [];
      await expect(runBotTell(makeDeps(), 'Grok Bot', 'hi', { expires })).resolves.toBe(1);
      expect(calls).toEqual([]);
      expect(stderr).toEqual(['--expires takes a whole number of hours from 1 to 168.']);
    }
  });

  it('prints the task id and who gets the report (ac4)', async () => {
    answer = () => json({ task: task({ kind: 'conversation', id: 'conv-a', label: 'conv-a' }) }, 201);
    await expect(runBotTell(makeDeps(), 'Grok Bot', 'hi', {})).resolves.toBe(0);
    expect(stdout).toEqual([
      'Sent bot task bt_0123456789abcdef to Grok Bot; status queued.',
      'Its report will arrive as a message to conv-a.',
    ]);

    stdout = [];
    answer = () => json({ task: task({ kind: 'operator', id: null, label: 'operator' }) }, 201);
    await expect(runBotTell(makeDeps(), 'Grok Bot', 'hi', {})).resolves.toBe(0);
    expect(stdout).toEqual([
      'Sent bot task bt_0123456789abcdef to Grok Bot; status queued.',
      'Its report is not delivered to anyone; read it with: pan bot task bt_0123456789abcdef',
    ]);
  });

  it('lists the connected bots on ambiguous-bot and says none is signed in on an empty unknown-bot (ac3)', async () => {
    answer = () => json({
      error: 'more than one connected bot matches; pass one clientId',
      code: 'ambiguous-bot',
      candidates: [
        { clientId: CLIENT_A, name: 'Cursor', product: 'Grok Bot', level: 'message', lastUsedAt: '2026-12-08T00:00:00.000Z' },
        { clientId: CLIENT_B, name: 'Cursor', product: null, level: 'read', lastUsedAt: null },
      ],
    }, 409);
    await expect(runBotTell(makeDeps(), 'Cursor', 'hi', {})).resolves.toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual([
      'more than one connected bot matches; pass one clientId (ambiguous-bot)',
      'Connected bots:',
      `  ${CLIENT_A}  Cursor (Grok Bot)  level message  last used 2026-12-08T00:00:00.000Z`,
      `  ${CLIENT_B}  Cursor  level read  last used never`,
      'Pass a client id as <bot> to pick one.',
    ]);

    stderr = [];
    answer = () => json({ error: 'no connected bot matches', code: 'unknown-bot', candidates: [] }, 404);
    await expect(runBotTell(makeDeps(), 'Grok Bot', 'hi', {})).resolves.toBe(1);
    expect(stderr).toEqual([
      'no connected bot matches (unknown-bot)',
      'No bot is signed in to this machine. Connect one first (see configuration/mcp.mdx).',
    ]);
  });

  it('hints at the variable when an env-derived sender names nothing, and not for an explicit --from (ac2)', async () => {
    answer = () => json({ error: 'from names no conversation or agent', code: 'unknown-sender' }, 404);
    await expect(runBotTell(makeDeps({ env: { OVERDECK_AGENT_ID: 'agent-gone' } }), 'Grok Bot', 'hi', {})).resolves.toBe(1);
    expect(stderr).toEqual([
      'from names no conversation or agent (unknown-sender)',
      '$OVERDECK_AGENT_ID is "agent-gone", which names no conversation or agent. Pass --from <conversation-or-agent>, or clear the variable to send as the operator.',
    ]);

    stderr = [];
    await expect(runBotTell(makeDeps({ env: { OVERDECK_AGENT_ID: 'agent-gone' } }), 'Grok Bot', 'hi', { from: 'nobody' })).resolves.toBe(1);
    expect(stderr).toEqual(['from names no conversation or agent (unknown-sender)']);
  });

  it('says the dashboard is not running when nothing answers', async () => {
    answer = () => { throw new DashboardUnreachableError('connect ECONNREFUSED'); };
    await expect(runBotTell(makeDeps(), 'Grok Bot', 'hi', {})).resolves.toBe(1);
    expect(stderr).toEqual([NOT_RUNNING]);
  });
});

describe('pan bot tell through the real bot task service (PAN-6364 WI-1 contract, ac4)', () => {
  let root: string;
  let overdeckHome: string;
  let cwd: string;
  let originalHome: string | undefined;

  beforeEach(() => {
    originalHome = process.env.HOME;
    root = mkdtempSync(join(tmpdir(), 'pan-6364-bot-tell-'));
    overdeckHome = join(root, 'home', '.overdeck');
    cwd = join(root, 'cwd');
    mkdirSync(overdeckHome, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, 'video.mp4'), 'mp4-bytes');
    process.env.HOME = join(root, 'home');
    process.env.OVERDECK_HOME = overdeckHome;
    closeOverdeckDatabase();
  });

  afterEach(() => {
    closeOverdeckDatabase();
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    delete process.env.OVERDECK_HOME;
    rmSync(root, { recursive: true, force: true });
  });

  /** Builds the real service over two real rows: `video-chat` (session `conv-video-chat`) and the Flywheel's `conv-flywheel`, whose name keeps the prefix. */
  async function realService() {
    const { createConversation, getConversationByAgentId, getConversationByName } = await import('../../../src/lib/overdeck/conversations.js');
    createConversation({ name: 'video-chat', tmuxSession: 'conv-video-chat', cwd });
    createConversation({ name: 'conv-flywheel', tmuxSession: 'conv-flywheel', cwd });
    return createBotTaskService({
      now: () => T0,
      listSignIns: async () => [{
        familyId: `fam-${CLIENT_A}`,
        clientId: CLIENT_A,
        clientName: 'Cursor',
        level: 'message',
        scopes: ['read:state', 'tell'],
        createdAt: '2026-12-01T00:00:00.000Z',
        lastUsedAt: '2026-12-08T00:00:00.000Z',
        accessExpiresAt: null,
        refreshExpiresAt: '2027-01-01T00:00:00.000Z',
        headless: false,
        sharedAddress: false,
      }],
      publicBase: () => 'https://box.mcp.overdeck.ai',
      overdeckHome: () => overdeckHome,
      emitActivity: () => {},
      getAgentState: () => null,
      getConversationByName,
      getConversationByAgentId,
      resolveFile: resolveSendFile,
      machineLabel: async () => 'Desk Mac',
      pendingInputKinds: async () => [],
      sendConversationMessage: async () => ({ status: 202, body: { ok: true } }),
      messageAgent: async () => ({ delivered: true, queuedToMail: false }),
    });
  }

  it('creates a queued task from the conversation\'s session id, with its file snapshotted (PAN-6901 ac2)', async () => {
    const svc = await realService();
    answer = async ({ path, init }) => {
      expect(path).toBe('/api/bot-tasks');
      const result = await svc.send({ kind: 'internal-token' }, JSON.parse(JSON.stringify(init.body)));
      return json(result.body, result.status);
    };

    const deps = makeDeps({ cwd, env: { OVERDECK_AGENT_ID: 'conv-video-chat' } });
    await expect(runBotTell(deps, 'Grok Bot', 'post this', { file: ['./video.mp4'], expires: '24' })).resolves.toBe(0);
    expect(stderr).toEqual([]);
    expect(stdout[0]).toMatch(/^Sent bot task bt_[0-9a-f]{16} to Grok Bot; status queued\.$/);
    expect(stdout[1]).toBe('Its report will arrive as a message to video-chat.');
    const id = /bt_[0-9a-f]{16}/.exec(stdout[0]!)![0];
    expect(existsSync(join(overdeckHome, 'bot-tasks', id, '0'))).toBe(true);
  });

  it('resolves the Flywheel\'s own conv-flywheel session id (PAN-6901 ac1)', async () => {
    const svc = await realService();
    answer = async ({ path, init }) => {
      expect(path).toBe('/api/bot-tasks');
      const result = await svc.send({ kind: 'internal-token' }, JSON.parse(JSON.stringify(init.body)));
      return json(result.body, result.status);
    };

    const deps = makeDeps({ cwd, env: { OVERDECK_AGENT_ID: 'conv-flywheel' } });
    await expect(runBotTell(deps, 'Grok Bot', 'hi', {})).resolves.toBe(0);
    expect(stderr).toEqual([]);
    expect(stdout[1]).toBe('Its report will arrive as a message to conv-flywheel.');
  });
});
