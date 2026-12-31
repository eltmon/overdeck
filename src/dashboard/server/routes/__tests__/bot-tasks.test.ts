/** PAN-6363 WI-4: the bot task service and routes (sender half). */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EmitActivityOptions } from '../../../../lib/activity-logger.js';
import type { MessageDeliveryOutcome } from '../../../../lib/agents/messaging.js';
import { resolveSendFile } from '../../../../lib/bot-tasks/files.js';
import type { SignInView } from '../../../../lib/mcp/oauth-service.js';
import type { BotTaskServiceDeps } from '../../services/bot-tasks.js';
import type { DashboardCredential } from '../dashboard-auth.js';

const T0 = Date.parse('2026-12-09T12:00:00.000Z');
const HOUR = 3_600_000;
const CLIENT_A = 'odc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const CLIENT_B = 'odc_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const TASK_TEXT = 'Post the launch video and report the links. SECRET-TASK-TEXT';
const FILE_NAME = 'launch-video-UNIQUE.mp4';

let root: string;
let overdeckHome: string;
let workspace: string;
let outside: string;
let originalHome: string | undefined;
let now: number;
let activity: EmitActivityOptions[];
let pendingInput: string[] | null;
let sendConversationMessage: ReturnType<typeof vi.fn<(name: string, message: string) => Promise<{ status: number; body: unknown }>>>;
let messageAgent: ReturnType<typeof vi.fn<(agentId: string, message: string, caller: string) => Promise<MessageDeliveryOutcome>>>;

// The service module graph is large. Importing it cold inside the first test can pass the 5 s test
// timeout on a loaded CI runner, and a retried test then sees the late attempt's activity entry.
beforeAll(async () => {
  await import('../../services/bot-tasks.js');
  await import('../../../../lib/overdeck/infra.js');
}, 60_000);

beforeEach(async () => {
  originalHome = process.env.HOME;
  root = mkdtempSync(join(tmpdir(), 'pan-6363-service-'));
  overdeckHome = join(root, 'home', '.overdeck');
  workspace = join(root, 'workspace');
  outside = join(root, 'outside');
  mkdirSync(overdeckHome, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(workspace, FILE_NAME), 'mp4-bytes');
  writeFileSync(join(outside, 'other.txt'), 'other');
  process.env.HOME = join(root, 'home');
  process.env.OVERDECK_HOME = overdeckHome;
  const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
  closeOverdeckDatabase();
  now = T0;
  activity = [];
  pendingInput = [];
  sendConversationMessage = vi.fn(async () => ({ status: 202, body: { ok: true } }));
  messageAgent = vi.fn(async () => ({ delivered: true, queuedToMail: false }));
});

afterEach(async () => {
  const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
  closeOverdeckDatabase();
  if (originalHome !== undefined) process.env.HOME = originalHome;
  else delete process.env.HOME;
  delete process.env.OVERDECK_HOME;
  rmSync(root, { recursive: true, force: true });
});

function signIn(clientId: string, clientName: string, overrides: Partial<SignInView> = {}): SignInView {
  return {
    familyId: `fam-${clientId}`,
    clientId,
    clientName,
    level: 'message',
    scopes: ['read:state', 'tell'],
    createdAt: '2026-12-01T00:00:00.000Z',
    lastUsedAt: '2026-12-08T00:00:00.000Z',
    accessExpiresAt: null,
    refreshExpiresAt: '2027-01-01T00:00:00.000Z',
    headless: false,
    sharedAddress: false,
    ...overrides,
  };
}

const conversationToken: DashboardCredential = {
  kind: 'token', tokenId: 'tok-conv', scopes: ['tell', 'read:state'], agentId: 'video-chat', agentKind: 'conversation',
};
const agentToken: DashboardCredential = {
  kind: 'token', tokenId: 'tok-agent', scopes: ['tell', 'read:state'], agentId: 'agent-pan-1', agentKind: 'agent',
};
const botToken: DashboardCredential = { kind: 'token', tokenId: 'tok-bot', scopes: ['tell', 'read:state'], oauthClientId: CLIENT_A };
const botTokenB: DashboardCredential = { kind: 'token', tokenId: 'tok-bot-b', scopes: ['tell', 'read:state'], oauthClientId: CLIENT_B };
const deviceCredential: DashboardCredential = { kind: 'device', deviceId: 'dev-1', scopes: ['tell', 'read:state'] };
const rootCredential: DashboardCredential = { kind: 'internal-token' };

async function service(overrides: Partial<BotTaskServiceDeps> = {}) {
  const { createBotTaskService } = await import('../../services/bot-tasks.js');
  return createBotTaskService({
    now: () => now,
    listSignIns: async () => [signIn(CLIENT_A, 'Cursor'), signIn(CLIENT_B, 'ChatGPT')],
    publicBase: () => 'https://box.mcp.overdeck.ai',
    overdeckHome: () => overdeckHome,
    emitActivity: (entry) => { activity.push(entry); },
    getAgentState: (id) => (id === 'agent-pan-1' ? { workspace, issueId: 'PAN-1' } : null),
    getConversationByName: (name) => (name === 'video-chat' ? { cwd: workspace, tmuxSession: 'conv-video-chat', issueId: null } : null),
    getConversationByAgentId: (agentId) => (agentId === 'video-chat' || agentId === 'conv-video-chat' ? { name: 'video-chat' } : null),
    resolveFile: resolveSendFile,
    machineLabel: async () => 'Desk Mac',
    pendingInputKinds: async () => pendingInput,
    sendConversationMessage,
    messageAgent,
    ...overrides,
  });
}

function bodyOf(result: { body: unknown }) {
  return result.body as Record<string, any>;
}

describe('POST /api/bot-tasks (PAN-6363 FR-1)', () => {
  it('wakes only the addressed Grok client after a successful enqueue', async () => {
    const notifyGrok = vi.fn();
    const svc = await service({ notifyGrok });
    expect((await svc.send(conversationToken, { bot: CLIENT_A, text: '' })).status).toBe(400);
    expect((await svc.send(conversationToken, { bot: CLIENT_B, text: TASK_TEXT })).status).toBe(201);
    expect(notifyGrok).not.toHaveBeenCalled();
    const sent = await svc.send(conversationToken, { bot: 'Grok Bot', text: TASK_TEXT });
    expect(bodyOf(sent).task.status).toBe('queued');
    expect(notifyGrok.mock.calls).toEqual([[CLIENT_A]]);
  });

  it('sends a conversation\'s task with a file to "Grok Bot" and snapshots the file (ac1)', async () => {
    const svc = await service();
    const result = await svc.send(conversationToken, { bot: 'Grok Bot', text: TASK_TEXT, files: [FILE_NAME] });

    expect(result.status).toBe(201);
    const { task } = bodyOf(result);
    expect(task).toMatchObject({
      bot: { clientId: CLIENT_A, name: 'Grok Bot' },
      sender: { kind: 'conversation', id: 'video-chat', label: 'video-chat' },
      status: 'queued',
      text: TASK_TEXT,
      files: [{ index: 0, name: FILE_NAME, bytes: 9 }],
      createdAt: new Date(T0).toISOString(),
      expiresAt: new Date(T0 + 168 * HOUR).toISOString(),
      claimedAt: null,
      report: null,
      delivery: { state: 'pending', error: null },
    });
    expect(task.id).toMatch(/^bt_[0-9a-f]{16}$/);
    expect(readFileSync(join(overdeckHome, 'bot-tasks', task.id, '0'), 'utf8')).toBe('mp4-bytes');
    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatchObject({ source: 'dashboard', level: 'info' });
  });

  it('sends as the operator, or as a named conversation, from a root credential', async () => {
    const svc = await service();
    const asOperator = await svc.send(rootCredential, { bot: CLIENT_B, text: 'hi', expiresInHours: 2 });
    expect(asOperator.status).toBe(201);
    expect(bodyOf(asOperator).task).toMatchObject({
      bot: { clientId: CLIENT_B, name: 'ChatGPT' },
      sender: { kind: 'operator', id: null },
      expiresAt: new Date(T0 + 2 * HOUR).toISOString(),
      delivery: { state: 'none' },
    });

    const asConversation = await svc.send(rootCredential, { bot: 'chatgpt', text: 'hi', from: 'video-chat', files: [join(outside, 'other.txt')] });
    expect(asConversation.status).toBe(201);
    expect(bodyOf(asConversation).task.sender).toMatchObject({ kind: 'conversation', id: 'video-chat' });

    expect(bodyOf(await svc.send(rootCredential, { bot: 'chatgpt', text: 'hi', from: 'nobody' }))).toMatchObject({ code: 'unknown-sender' });
    expect(bodyOf(await svc.send(agentToken, { bot: 'chatgpt', text: 'hi', from: 'video-chat' }))).toMatchObject({ code: 'bad-body' });
  });

  it('refuses an OAuth bot token and a file outside the agent cwd (ac2)', async () => {
    const svc = await service();
    const fromBot = await svc.send(botToken, { bot: 'ChatGPT', text: 'hi' });
    expect(fromBot.status).toBe(403);
    expect(bodyOf(fromBot)).toMatchObject({ code: 'sender-not-allowed' });
    expect(bodyOf(await svc.send(deviceCredential, { bot: 'ChatGPT', text: 'hi' }))).toMatchObject({ code: 'sender-not-allowed' });
    expect((await svc.send(null, { bot: 'ChatGPT', text: 'hi' })).status).toBe(403);

    const outsideFile = await svc.send(agentToken, { bot: 'ChatGPT', text: 'hi', files: [join(outside, 'other.txt')] });
    expect(outsideFile.status).toBe(400);
    expect(bodyOf(outsideFile)).toMatchObject({ code: 'file-outside-workspace' });
  });

  it('answers 409 ambiguous-bot listing both clients when two sign-ins are named Cursor (ac3)', async () => {
    const svc = await service({ listSignIns: async () => [signIn(CLIENT_A, 'Cursor'), signIn(CLIENT_B, 'Cursor')] });
    const result = await svc.send(conversationToken, { bot: 'Grok Bot', text: 'hi' });

    expect(result.status).toBe(409);
    expect(bodyOf(result).code).toBe('ambiguous-bot');
    expect(bodyOf(result).candidates.map((candidate: { clientId: string }) => candidate.clientId).sort()).toEqual([CLIENT_A, CLIENT_B]);
    expect(bodyOf(result).candidates[0]).toMatchObject({ name: 'Cursor', product: 'Grok Bot', level: 'message' });

    const exact = await svc.send(conversationToken, { bot: CLIENT_B, text: 'hi' });
    expect(exact.status).toBe(201);
  });

  it('answers 404 unknown-bot with the candidates when nothing matches', async () => {
    const svc = await service();
    const result = await svc.send(conversationToken, { bot: 'Hermes', text: 'hi' });
    expect(result.status).toBe(404);
    expect(bodyOf(result)).toMatchObject({ code: 'unknown-bot' });
    expect(bodyOf(result).candidates).toHaveLength(2);
  });

  it('enforces the D-7 limits and the public address rule (ac6)', async () => {
    const svc = await service();
    const fiveFiles = await svc.send(conversationToken, { bot: 'ChatGPT', text: 'hi', files: Array(5).fill(FILE_NAME) });
    expect(fiveFiles.status).toBe(400);
    expect(bodyOf(fiveFiles)).toMatchObject({ code: 'too-many-files' });

    const huge = await service({
      resolveFile: async () => ({ ok: true, realPath: join(workspace, FILE_NAME), name: FILE_NAME, bytes: 1_073_741_825 }),
    });
    const tooLarge = await huge.send(conversationToken, { bot: 'ChatGPT', text: 'hi', files: [FILE_NAME] });
    expect(tooLarge.status).toBe(400);
    expect(bodyOf(tooLarge)).toMatchObject({ code: 'file-too-large' });

    const noBase = await service({ publicBase: () => null });
    const noAddress = await noBase.send(conversationToken, { bot: 'ChatGPT', text: 'hi', files: [FILE_NAME] });
    expect(noAddress.status).toBe(409);
    expect(bodyOf(noAddress)).toMatchObject({ code: 'no-public-address' });
    expect((await noBase.send(conversationToken, { bot: 'ChatGPT', text: 'no files' })).status).toBe(201);

    const records = await import('../../../../lib/overdeck/bot-task-records.js');
    const base = {
      botName: 'Grok Bot', senderKind: 'operator' as const, senderId: null, senderLabel: 'the operator',
      text: 'x', createdAtMs: T0, expiresAtMs: T0 + HOUR, deliveryState: 'none' as const,
    };
    records.insertBotTask({ ...base, id: 'bt_big0000000000001', botClientId: CLIENT_B },
      [0, 1, 2, 3].map((index) => ({ index, name: 'f', bytes: 1_073_741_824 })));
    const small = await service({
      resolveFile: async () => ({ ok: true, realPath: join(workspace, FILE_NAME), name: FILE_NAME, bytes: 1 }),
    });
    const storageFull = await small.send(conversationToken, { bot: 'Grok Bot', text: 'hi', files: [FILE_NAME] });
    expect(storageFull.status).toBe(507);
    expect(bodyOf(storageFull)).toMatchObject({ code: 'storage-full' });

    for (let i = 0; i < 200; i += 1) {
      records.insertBotTask({ ...base, id: `bt_f${String(i).padStart(15, '0')}`, botClientId: CLIENT_A }, []);
    }
    const inboxFull = await svc.send(conversationToken, { bot: 'Grok Bot', text: 'hi' });
    expect(inboxFull.status).toBe(429);
    expect(bodyOf(inboxFull)).toMatchObject({ code: 'inbox-full' });
  });

  it('answers snapshot-failed when a checked file cannot be copied, and logs no file name (NFR-1)', async () => {
    const missing = join(workspace, 'PRIVATE-launch-video.mp4');
    const svc = await service({
      resolveFile: async () => ({ ok: true, realPath: missing, name: 'PRIVATE-launch-video.mp4', bytes: 10 }),
    });
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errored = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await svc.send(conversationToken, { bot: 'Grok Bot', text: TASK_TEXT, files: ['PRIVATE-launch-video.mp4'] });
      expect(result.status).toBe(500);
      expect(bodyOf(result)).toEqual({ error: 'could not copy a file', code: 'snapshot-failed' });
      expect(warned).toHaveBeenCalledWith(expect.stringMatching(/^\[bot-tasks\] snapshot of bt_[0-9a-f]{16} failed: ENOENT$/));
      const logged = JSON.stringify([...warned.mock.calls, ...errored.mock.calls, result.body]);
      expect(logged).not.toContain('PRIVATE');
      expect(logged).not.toContain(workspace);
    } finally {
      warned.mockRestore();
      errored.mockRestore();
    }
    const records = await import('../../../../lib/overdeck/bot-task-records.js');
    expect(records.listBotTasks({ limit: 10 })).toEqual([]);
    expect(existsSync(join(overdeckHome, 'bot-tasks'))).toBe(true);
    expect(readdirSync(join(overdeckHome, 'bot-tasks'))).toEqual([]);
  });

  it('rejects bad bodies', async () => {
    const svc = await service();
    expect(bodyOf(await svc.send(conversationToken, undefined))).toMatchObject({ code: 'bad-body' });
    expect(bodyOf(await svc.send(conversationToken, { bot: '', text: 'hi' }))).toMatchObject({ code: 'bad-body' });
    expect(bodyOf(await svc.send(conversationToken, { bot: 'ChatGPT', text: '' }))).toMatchObject({ code: 'bad-text' });
    expect(bodyOf(await svc.send(conversationToken, { bot: 'ChatGPT', text: 'x'.repeat(32_001) }))).toMatchObject({ code: 'bad-text' });
    expect(bodyOf(await svc.send(conversationToken, { bot: 'ChatGPT', text: 'hi', expiresInHours: 169 }))).toMatchObject({ code: 'bad-expiry' });
    expect(bodyOf(await svc.send(conversationToken, { bot: 'ChatGPT', text: 'hi', files: [3] }))).toMatchObject({ code: 'bad-body' });
  });

  it('answers 201 when another process writes during the insert (PAN-7044)', async () => {
    const svc = await service();
    const { getOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
    const { getOverdeckDatabasePath } = await import('../../../../lib/overdeck/paths.js');
    const { openDatabase } = await import('../../../../lib/database/driver.js');
    const db = getOverdeckDatabase();
    const other = openDatabase(getOverdeckDatabasePath());
    other.pragma('busy_timeout = 0');
    let refused = 0;
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (sql.includes('INSERT INTO bot_tasks')) {
        try { other.exec("INSERT INTO bot_task_files (task_id, idx, name, bytes) VALUES ('bt_other', 0, 'x', 1)"); } catch { refused += 1; }
      }
      return prepare(sql);
    });
    try {
      expect((await svc.send(conversationToken, { bot: 'ChatGPT', text: 'hi' })).status).toBe(201);
      expect(refused).toBe(1);
    } finally {
      spy.mockRestore();
      other.close();
    }
  });
});

describe('GET /api/bot-tasks and /api/bot-tasks/:id (PAN-6363 FR-7, FR-8)', () => {
  it('shows an agent token only the tasks it sent, and hides other tasks as unknown (ac4)', async () => {
    const svc = await service();
    const mine = bodyOf(await svc.send(agentToken, { bot: 'ChatGPT', text: 'mine' })).task;
    now += 1;
    const theirs = bodyOf(await svc.send(conversationToken, { bot: 'ChatGPT', text: 'theirs' })).task;

    const listed = await svc.list(agentToken, { bot: null, status: null });
    expect(listed.status).toBe(200);
    expect(bodyOf(listed).tasks.map((task: { id: string }) => task.id)).toEqual([mine.id]);
    expect(bodyOf(await svc.get(agentToken, mine.id))).toMatchObject({ task: { id: mine.id, sender: { kind: 'agent', label: 'agent-pan-1 · PAN-1' } } });

    const hidden = await svc.get(agentToken, theirs.id);
    expect(hidden.status).toBe(404);
    expect(bodyOf(hidden)).toMatchObject({ code: 'unknown-task' });
    expect((await svc.get(agentToken, 'bt_nope')).status).toBe(404);

    const all = await svc.list(rootCredential, { bot: null, status: null });
    expect(bodyOf(all).tasks.map((task: { id: string }) => task.id)).toEqual([theirs.id, mine.id]);
    expect(bodyOf(await svc.list(rootCredential, { bot: CLIENT_A, status: null })).tasks).toEqual([]);
    expect(bodyOf(await svc.list(rootCredential, { bot: null, status: 'queued' })).tasks).toHaveLength(2);
    expect(bodyOf(await svc.list(rootCredential, { bot: null, status: 'nope' }))).toMatchObject({ code: 'bad-status' });

    expect(bodyOf(await svc.list(botToken, { bot: null, status: null }))).toMatchObject({ code: 'sender-not-allowed' });
    expect((await svc.get(deviceCredential, mine.id)).status).toBe(403);
  });

  it('expires due tasks lazily, removes their snapshots and writes a warn entry', async () => {
    const svc = await service();
    const task = bodyOf(await svc.send(conversationToken, { bot: 'Grok Bot', text: TASK_TEXT, files: [FILE_NAME], expiresInHours: 1 })).task;
    expect(existsSync(join(overdeckHome, 'bot-tasks', task.id))).toBe(true);

    now = T0 + 2 * HOUR;
    const listed = await svc.list(conversationToken, { bot: null, status: null });

    expect(bodyOf(listed).tasks[0]).toMatchObject({ id: task.id, status: 'expired' });
    expect(existsSync(join(overdeckHome, 'bot-tasks', task.id))).toBe(false);
    const expiry = activity.find((entry) => entry.message.includes('expired without a report'));
    expect(expiry).toMatchObject({ level: 'warn' });
  });

  it('never puts the task text or a file name in an activity entry (ac5)', async () => {
    const svc = await service();
    await svc.send(conversationToken, { bot: 'Grok Bot', text: TASK_TEXT, files: [FILE_NAME], expiresInHours: 1 });
    now = T0 + 2 * HOUR;
    await svc.sweep();

    expect(activity.length).toBeGreaterThanOrEqual(2);
    for (const entry of activity) {
      const text = JSON.stringify(entry);
      expect(text).not.toContain('SECRET-TASK-TEXT');
      expect(text).not.toContain(FILE_NAME);
      expect(text).not.toContain('UNIQUE');
    }
  });
});

describe('the bot side: inbox, claim, report (PAN-6363 FR-3..FR-5)', () => {
  async function sendToA(svc: Awaited<ReturnType<typeof service>>, credential: DashboardCredential = conversationToken, files: string[] = []) {
    const result = await svc.send(credential, { bot: 'Grok Bot', text: TASK_TEXT, files });
    expect(result.status).toBe(201);
    return bodyOf(result).task as { id: string };
  }

  it('lists only the caller\'s live tasks with claimedAt and the notice, and refuses non-bots (ac1)', async () => {
    const svc = await service();
    const forA = await sendToA(svc);
    now += 1;
    await svc.send(conversationToken, { bot: 'ChatGPT', text: 'for B' });

    const inbox = await svc.inbox(botToken);
    expect(inbox.status).toBe(200);
    expect(bodyOf(inbox).tasks).toHaveLength(1);
    expect(bodyOf(inbox).tasks[0]).toMatchObject({
      id: forA.id,
      text: TASK_TEXT,
      status: 'queued',
      claimedAt: null,
      sender: { kind: 'conversation', label: 'video-chat' },
      files: [],
    });
    expect(bodyOf(inbox).tasks[0].notice).toContain('your owner\'s own Overdeck on Desk Mac');
    expect(bodyOf(inbox).tasks[0].notice).toContain('sent by the conversation video-chat');
    expect(bodyOf(inbox).tasks[0].notice).toContain('claimedAt is more than 2 hours old');

    const notABot = await svc.inbox(agentToken);
    expect(notABot.status).toBe(403);
    expect(bodyOf(notABot)).toMatchObject({ code: 'not-a-bot' });
    expect((await svc.claim(rootCredential, forA.id)).status).toBe(403);
    expect((await svc.report(conversationToken, forA.id, { status: 'done' })).status).toBe(403);
  });

  it('claims twice with fresh links, the older link stops resolving, and another bot gets 404 (ac2)', async () => {
    const svc = await service();
    const task = await sendToA(svc, conversationToken, [FILE_NAME]);
    const records = await import('../../../../lib/overdeck/bot-task-records.js');
    const { hashFileToken } = await import('../../../../lib/bot-tasks/files.js');

    const first = await svc.claim(botToken, task.id);
    expect(first.status).toBe(200);
    const firstTask = bodyOf(first).task;
    expect(firstTask).toMatchObject({ id: task.id, status: 'claimed', reclaimed: false, claimedAt: new Date(T0).toISOString() });
    expect(firstTask.linkExpiresAt).toBe(new Date(T0 + 168 * HOUR).toISOString());
    expect(firstTask.files[0].url.startsWith('https://box.mcp.overdeck.ai/mcp/bot-file?t=')).toBe(true);
    expect(firstTask.files[0].path).toMatch(/^\/mcp\/bot-file\?t=[A-Za-z0-9_-]{43}$/);
    const firstToken = firstTask.files[0].path.split('t=')[1];
    expect(records.findFileByTokenHash(hashFileToken(firstToken))?.task.id).toBe(task.id);

    now += 1;
    const second = await svc.claim(botToken, task.id);
    expect(second.status).toBe(200);
    expect(bodyOf(second).task.reclaimed).toBe(true);
    expect(bodyOf(second).task.files[0].url.startsWith('https://box.mcp.overdeck.ai/mcp/bot-file?t=')).toBe(true);
    const secondToken = bodyOf(second).task.files[0].path.split('t=')[1];
    expect(secondToken).not.toBe(firstToken);
    expect(records.findFileByTokenHash(hashFileToken(firstToken))).toBeNull();
    expect(records.findFileByTokenHash(hashFileToken(secondToken))?.task.id).toBe(task.id);

    const byB = await svc.claim(botTokenB, task.id);
    expect(byB.status).toBe(404);
    expect(bodyOf(byB)).toMatchObject({ code: 'unknown-task' });
    expect(bodyOf(await svc.report(botTokenB, task.id, { status: 'failed', reason: 'x' }))).toMatchObject({ code: 'unknown-task' });
  });

  it('gives a null url and a path when no public address is up at claim time', async () => {
    let base: string | null = 'https://box.mcp.overdeck.ai';
    const svc = await service({ publicBase: () => base });
    const task = await sendToA(svc, conversationToken, [FILE_NAME]);
    base = null;
    const claimed = bodyOf(await svc.claim(botToken, task.id)).task;
    expect(claimed.files[0].url).toBeNull();
    expect(claimed.files[0].path).toMatch(/^\/mcp\/bot-file\?t=/);
  });

  it('reports done to a conversation as one envelope with both links, and records delivered (ac3)', async () => {
    const svc = await service();
    const task = await sendToA(svc, conversationToken, [FILE_NAME]);
    await svc.claim(botToken, task.id);
    const links = ['https://youtu.be/abc', 'https://x.com/op/status/1'];

    const reported = await svc.report(botToken, task.id, { status: 'done', text: 'Posted it.', links });
    expect(reported.status).toBe(200);
    expect(bodyOf(reported).task).toMatchObject({ id: task.id, status: 'done' });
    expect(bodyOf(reported).task).not.toHaveProperty('delivery');

    expect(sendConversationMessage).toHaveBeenCalledTimes(1);
    const [name, message] = sendConversationMessage.mock.calls[0]!;
    expect(name).toBe('video-chat');
    expect(message.startsWith(`Bot task ${task.id} to Grok Bot finished: done.`)).toBe(true);
    for (const link of links) expect(message).toContain(link);
    expect(message).toContain('Posted it.');

    const row = bodyOf(await svc.get(conversationToken, task.id)).task;
    expect(row).toMatchObject({
      status: 'done',
      report: { text: 'Posted it.', links, reason: null },
      delivery: { state: 'delivered', error: null },
    });
    expect(existsSync(join(overdeckHome, 'bot-tasks', task.id))).toBe(false);
    const records = await import('../../../../lib/overdeck/bot-task-records.js');
    expect(records.getBotTask(task.id)?.files).toHaveLength(1);
  });

  it('holds a report for a conversation waiting on the operator and delivers it once on a later call (ac4)', async () => {
    const svc = await service();
    const task = await sendToA(svc);
    pendingInput = ['permission'];
    await svc.report(botToken, task.id, { status: 'failed', reason: 'X refused the upload.' });

    expect(sendConversationMessage).not.toHaveBeenCalled();
    expect(bodyOf(await svc.get(rootCredential, task.id)).task.delivery).toEqual({ state: 'held', error: 'pending-input' });

    pendingInput = [];
    now += 30_000;
    await svc.list(rootCredential, { bot: null, status: null });
    expect(sendConversationMessage).not.toHaveBeenCalled();

    now = T0 + 61_000;
    await svc.list(rootCredential, { bot: null, status: null });
    expect(sendConversationMessage).toHaveBeenCalledTimes(1);
    expect(sendConversationMessage.mock.calls[0]![1]).toContain('Reason: X refused the upload.');
    expect(bodyOf(await svc.get(rootCredential, task.id)).task.delivery).toEqual({ state: 'delivered', error: null });

    now += 120_000;
    await svc.list(rootCredential, { bot: null, status: null });
    expect(sendConversationMessage).toHaveBeenCalledTimes(1);
  });

  it('delivers to an agent sender with caller bot-task:report, holds a refused delivery, and refuses a second report (ac5)', async () => {
    messageAgent.mockResolvedValueOnce({
      delivered: false,
      queuedToMail: false,
      inputTargetRefusal: { reason: 'subagent running', inputTarget: { kind: 'subagent' } as never },
    });
    const svc = await service();
    const task = await sendToA(svc, agentToken);

    const reported = await svc.report(botToken, task.id, { status: 'done', links: ['https://youtu.be/abc'] });
    expect(reported.status).toBe(200);
    expect(messageAgent).toHaveBeenCalledTimes(1);
    expect(messageAgent.mock.calls[0]![0]).toBe('agent-pan-1');
    expect(messageAgent.mock.calls[0]![2]).toBe('bot-task:report');
    expect(bodyOf(await svc.get(agentToken, task.id)).task.delivery).toEqual({ state: 'held', error: 'input-target-refused' });

    const again = await svc.report(botToken, task.id, { status: 'done' });
    expect(again.status).toBe(409);
    expect(bodyOf(again)).toMatchObject({ code: 'task-ended', status: 'done' });
    expect(bodyOf(await svc.claim(botToken, task.id))).toMatchObject({ code: 'task-ended', status: 'done' });

    now += 61_000;
    await svc.sweep();
    expect(messageAgent).toHaveBeenCalledTimes(2);
    expect(bodyOf(await svc.get(agentToken, task.id)).task.delivery).toEqual({ state: 'delivered', error: null });
  });

  it('records a message the agent door already mailed as queued and never retries it', async () => {
    messageAgent.mockResolvedValueOnce({
      delivered: false,
      queuedToMail: true,
      confirmed: false,
      landedInSubagent: { agentId: 'sub-1', description: 'a subagent' },
    });
    const svc = await service();
    const task = await sendToA(svc, agentToken);
    await svc.report(botToken, task.id, { status: 'done', text: 'ok' });
    expect(bodyOf(await svc.get(agentToken, task.id)).task.delivery).toEqual({ state: 'queued', error: 'landed-in-subagent' });

    now += 2 * 60_000;
    await svc.sweep();
    expect(messageAgent).toHaveBeenCalledTimes(1);
  });

  it('does not make a bot wait for a slow delivery to finish', async () => {
    let release: (outcome: MessageDeliveryOutcome) => void = () => {};
    const svc = await service();
    const task = await sendToA(svc, agentToken);
    messageAgent.mockResolvedValueOnce({ delivered: false, queuedToMail: false, reason: 'gated' });
    await svc.report(botToken, task.id, { status: 'done', text: 'ok' });
    expect(bodyOf(await svc.get(agentToken, task.id)).task.delivery.state).toBe('held');

    // The held retry now hangs (an agent resuming); the bot's inbox call still answers.
    messageAgent.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    now += 61_000;
    const inbox = await svc.inbox(botToken);
    expect(inbox.status).toBe(200);
    await vi.waitFor(() => expect(messageAgent).toHaveBeenCalledTimes(2));
    release({ delivered: true, queuedToMail: false });
    await svc.sweep();
    expect(bodyOf(await svc.get(agentToken, task.id)).task.delivery.state).toBe('delivered');
  });

  it('never fails the report when delivery throws, and records failed', async () => {
    sendConversationMessage.mockRejectedValueOnce(new Error('boom'));
    const svc = await service();
    const task = await sendToA(svc);
    const reported = await svc.report(botToken, task.id, { status: 'done', text: 'ok' });
    expect(reported.status).toBe(200);
    expect(bodyOf(await svc.get(rootCredential, task.id)).task.delivery).toEqual({ state: 'failed', error: 'delivery-error' });
  });

  it('tells the sender when a task expires, and records none for the operator', async () => {
    const svc = await service();
    const task = await sendToA(svc);
    const operatorTask = bodyOf(await svc.send(rootCredential, { bot: 'Grok Bot', text: 'op', expiresInHours: 1 })).task;
    now = T0 + 169 * HOUR;
    await svc.sweep();

    expect(sendConversationMessage).toHaveBeenCalledTimes(1);
    expect(sendConversationMessage.mock.calls[0]![1]).toBe(`Bot task ${task.id} to Grok Bot expired without a report.`);
    expect(bodyOf(await svc.get(rootCredential, task.id)).task).toMatchObject({ status: 'expired', delivery: { state: 'delivered' } });
    expect(bodyOf(await svc.get(rootCredential, operatorTask.id)).task).toMatchObject({ status: 'expired', delivery: { state: 'none' } });
    expect(bodyOf(await svc.claim(botToken, task.id))).toMatchObject({ code: 'task-ended', status: 'expired' });
  });

  it('validates the report body (D-7)', async () => {
    const svc = await service();
    const task = await sendToA(svc);
    const bad = async (body: unknown) => bodyOf(await svc.report(botToken, task.id, body)).code;
    expect(await bad({ status: 'maybe' })).toBe('bad-report');
    expect(await bad({ status: 'failed' })).toBe('bad-report');
    expect(await bad({ status: 'failed', reason: 'x'.repeat(2_001) })).toBe('bad-report');
    expect(await bad({ status: 'done', links: ['ftp://x'] })).toBe('bad-report');
    expect(await bad({ status: 'done', links: Array(21).fill('https://x.com') })).toBe('bad-report');
    expect(await bad({ status: 'done', text: 'x'.repeat(32_001) })).toBe('bad-report');
    expect(await bad([])).toBe('bad-body');
    expect(bodyOf(await svc.get(rootCredential, task.id)).task.status).toBe('queued');
  });

  it('keeps report text, task text, file names and link tokens out of every activity entry', async () => {
    const svc = await service();
    const task = await sendToA(svc, conversationToken, [FILE_NAME]);
    const claimed = bodyOf(await svc.claim(botToken, task.id)).task;
    const token = claimed.files[0].path.split('t=')[1];
    await svc.report(botToken, task.id, { status: 'done', text: 'REPORT-SECRET-TEXT', links: ['https://youtu.be/LINKSECRET'] });

    for (const entry of activity) {
      const text = JSON.stringify(entry);
      for (const secret of ['SECRET-TASK-TEXT', 'REPORT-SECRET-TEXT', 'LINKSECRET', FILE_NAME, token]) expect(text).not.toContain(secret);
    }
  });
});

describe('resolveSender finds a root credential\'s `from` by conversation row, never by the raw text (PAN-6901)', () => {
  async function realService() {
    const { createConversation, getConversationByAgentId, getConversationByName } = await import('../../../../lib/overdeck/conversations.js');
    const svc = await service({ getConversationByAgentId, getConversationByName });
    return { svc, createConversation };
  }

  it('resolves a conv-flywheel row by its exact stored name (ac1)', async () => {
    const { svc, createConversation } = await realService();
    createConversation({ name: 'conv-flywheel', tmuxSession: 'conv-flywheel', cwd: workspace });

    const sent = await svc.send(rootCredential, { bot: 'chatgpt', text: 'hi', from: 'conv-flywheel' });
    expect(sent.status).toBe(201);
    expect(bodyOf(sent).task.sender).toMatchObject({ kind: 'conversation', id: 'conv-flywheel', label: 'conv-flywheel' });
  });

  it('resolves a video-chat row by its tmux session and by its bare name alike (ac2)', async () => {
    const { svc, createConversation } = await realService();
    createConversation({ name: 'video-chat', tmuxSession: 'conv-video-chat', cwd: workspace });

    const byTmux = await svc.send(rootCredential, { bot: 'chatgpt', text: 'hi', from: 'conv-video-chat' });
    expect(bodyOf(byTmux).task.sender).toMatchObject({ kind: 'conversation', id: 'video-chat', label: 'video-chat' });

    const byName = await svc.send(rootCredential, { bot: 'chatgpt', text: 'hi', from: 'video-chat' });
    expect(bodyOf(byName).task.sender).toMatchObject({ kind: 'conversation', id: 'video-chat', label: 'video-chat' });
  });

  it('delivers each report to the row\'s stored name, not the from text (ac3)', async () => {
    const { svc, createConversation } = await realService();
    createConversation({ name: 'conv-flywheel', tmuxSession: 'conv-flywheel', cwd: workspace });
    createConversation({ name: 'video-chat', tmuxSession: 'conv-video-chat', cwd: workspace });

    const flywheelTask = bodyOf(await svc.send(rootCredential, { bot: 'chatgpt', text: 'hi', from: 'conv-flywheel' })).task;
    const videoTask = bodyOf(await svc.send(rootCredential, { bot: 'chatgpt', text: 'hi', from: 'video-chat' })).task;

    await svc.claim(botTokenB, flywheelTask.id);
    await svc.report(botTokenB, flywheelTask.id, { status: 'done', text: 'ok' });
    await svc.claim(botTokenB, videoTask.id);
    await svc.report(botTokenB, videoTask.id, { status: 'done', text: 'ok' });

    const deliveredTo = sendConversationMessage.mock.calls.map(([name]) => name);
    expect(deliveredTo).toContain('conv-flywheel');
    expect(deliveredTo).toContain('video-chat');
  });

  it('routes an agent id to the agent, and answers 404 unknown-sender for no such row (ac4)', async () => {
    const { svc } = await realService();

    const asAgent = await svc.send(rootCredential, { bot: 'chatgpt', text: 'hi', from: 'agent-pan-1' });
    expect(bodyOf(asAgent).task.sender).toMatchObject({ kind: 'agent', id: 'agent-pan-1' });

    const unknown = await svc.send(rootCredential, { bot: 'chatgpt', text: 'hi', from: 'nobody' });
    expect(unknown.status).toBe(404);
    expect(bodyOf(unknown)).toMatchObject({ code: 'unknown-sender' });
  });
});
