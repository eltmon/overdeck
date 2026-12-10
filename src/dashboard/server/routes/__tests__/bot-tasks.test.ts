/** PAN-6363 WI-4: the bot task service and routes (sender half). */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { EmitActivityOptions } from '../../../../lib/activity-logger.js';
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
    resolveFile: resolveSendFile,
    ...overrides,
  });
}

function bodyOf(result: { body: unknown }) {
  return result.body as Record<string, any>;
}

describe('POST /api/bot-tasks (PAN-6363 FR-1)', () => {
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

  it('rejects bad bodies', async () => {
    const svc = await service();
    expect(bodyOf(await svc.send(conversationToken, undefined))).toMatchObject({ code: 'bad-body' });
    expect(bodyOf(await svc.send(conversationToken, { bot: '', text: 'hi' }))).toMatchObject({ code: 'bad-body' });
    expect(bodyOf(await svc.send(conversationToken, { bot: 'ChatGPT', text: '' }))).toMatchObject({ code: 'bad-text' });
    expect(bodyOf(await svc.send(conversationToken, { bot: 'ChatGPT', text: 'x'.repeat(32_001) }))).toMatchObject({ code: 'bad-text' });
    expect(bodyOf(await svc.send(conversationToken, { bot: 'ChatGPT', text: 'hi', expiresInHours: 169 }))).toMatchObject({ code: 'bad-expiry' });
    expect(bodyOf(await svc.send(conversationToken, { bot: 'ChatGPT', text: 'hi', files: [3] }))).toMatchObject({ code: 'bad-body' });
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
    expect(activity.at(-1)).toMatchObject({ level: 'warn' });
    expect(activity.at(-1)?.message).toContain('expired');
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
