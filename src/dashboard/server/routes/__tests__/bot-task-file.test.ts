/** PAN-6363 WI-5: `GET /mcp/bot-file`, a bot task's file link. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveSendFile } from '../../../../lib/bot-tasks/files.js';
import type { SignInView } from '../../../../lib/mcp/oauth-service.js';
import type { BotTaskService } from '../../services/bot-tasks.js';
import { parseSingleRange } from '../bot-task-file.js';
import type { DashboardCredential } from '../dashboard-auth.js';

const T0 = Date.parse('2026-12-09T12:00:00.000Z');
const HOUR = 3_600_000;
const CLIENT_A = 'odc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const CLIENT_B = 'odc_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const BYTES = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

let root: string;
let overdeckHome: string;
let workspace: string;
let originalHome: string | undefined;
let now: number;

beforeEach(async () => {
  originalHome = process.env.HOME;
  root = mkdtempSync(join(tmpdir(), 'pan-6363-file-'));
  overdeckHome = join(root, 'home', '.overdeck');
  workspace = join(root, 'workspace');
  mkdirSync(overdeckHome, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'clip.mp4'), BYTES);
  process.env.HOME = join(root, 'home');
  process.env.OVERDECK_HOME = overdeckHome;
  const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
  closeOverdeckDatabase();
  const { _resetAccessTokensForTests } = await import('../../../../lib/access-tokens.js');
  _resetAccessTokensForTests();
  now = T0;
});

afterEach(async () => {
  const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests } = await import('../../../../lib/access-tokens.js');
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
  closeOverdeckDatabase();
  if (originalHome !== undefined) process.env.HOME = originalHome;
  else delete process.env.HOME;
  delete process.env.OVERDECK_HOME;
  rmSync(root, { recursive: true, force: true });
});

function signIn(clientId: string, clientName: string): SignInView {
  return {
    familyId: `fam-${clientId}`, clientId, clientName, level: 'message', scopes: ['read:state', 'tell'],
    createdAt: '2026-12-01T00:00:00.000Z', lastUsedAt: null, accessExpiresAt: null,
    refreshExpiresAt: '2027-01-01T00:00:00.000Z', headless: false, sharedAddress: false,
  };
}

const conversationToken: DashboardCredential = {
  kind: 'token', tokenId: 'tok-conv', scopes: ['tell', 'read:state'], agentId: 'video-chat', agentKind: 'conversation',
};
const botA: DashboardCredential = { kind: 'token', tokenId: 'tok-a', scopes: ['tell', 'read:state'], oauthClientId: CLIENT_A };

async function service(): Promise<BotTaskService> {
  const { createBotTaskService } = await import('../../services/bot-tasks.js');
  return createBotTaskService({
    now: () => now,
    listSignIns: async () => [signIn(CLIENT_A, 'Cursor'), signIn(CLIENT_B, 'ChatGPT')],
    publicBase: () => 'https://box.mcp.overdeck.ai',
    overdeckHome: () => overdeckHome,
    emitActivity: () => {},
    getAgentState: () => null,
    getConversationByName: (name) => (name === 'video-chat' ? { cwd: workspace, tmuxSession: 'conv-video-chat', issueId: null } : null),
    getConversationByAgentId: (agentId) => (agentId === 'video-chat' || agentId === 'conv-video-chat' ? { name: 'video-chat' } : null),
    resolveFile: resolveSendFile,
    machineLabel: async () => 'Desk Mac',
    pendingInputKinds: async () => [],
    sendConversationMessage: async () => ({ status: 202, body: {} }),
    messageAgent: async () => ({ delivered: true, queuedToMail: false }),
  });
}

/** A claimed task with one file, and the token of its link. */
async function claimedTask(svc: BotTaskService, expiresInHours = 168): Promise<{ id: string; token: string }> {
  const sent = await svc.send(conversationToken, { bot: 'Grok Bot', text: 'post it', files: ['clip.mp4'], expiresInHours });
  const id = (sent.body as { task: { id: string } }).task.id;
  const claimed = await svc.claim(botA, id);
  const path = (claimed.body as { task: { files: { path: string }[] } }).task.files[0]!.path;
  return { id, token: path.split('t=')[1]! };
}

async function download(svc: BotTaskService, url: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Response> {
  const { makeBotTaskFileRouteLayer } = await import('../bot-task-file.js');
  const request = HttpServerRequest.fromWeb(new Request(`http://dashboard.test${url}`, { method, headers }))
    .modify({ url, remoteAddress: Option.some('127.0.0.1') });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(makeBotTaskFileRouteLayer(svc)),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  )));
  return HttpServerResponse.toWeb(response);
}

describe('GET /mcp/bot-file (PAN-6363 FR-6)', () => {
  it('serves the exact bytes with the D-19 headers, and a single range as 206 (ac2)', async () => {
    const svc = await service();
    const { token } = await claimedTask(svc);

    const whole = await download(svc, `/mcp/bot-file?t=${token}`);
    expect(whole.status).toBe(200);
    expect(Buffer.from(await whole.arrayBuffer()).equals(BYTES)).toBe(true);
    expect(whole.headers.get('content-type')).toBe('video/mp4');
    expect(whole.headers.get('cache-control')).toBe('no-store');
    expect(whole.headers.get('x-content-type-options')).toBe('nosniff');
    expect(whole.headers.get('accept-ranges')).toBe('bytes');
    expect(whole.headers.get('content-disposition')).toBe('attachment; filename="clip.mp4"');
    expect(whole.headers.get('content-length')).toBe('256');

    const part = await download(svc, `/mcp/bot-file?t=${token}`, { range: 'bytes=0-9' });
    expect(part.status).toBe(206);
    const partBytes = Buffer.from(await part.arrayBuffer());
    expect(partBytes).toHaveLength(10);
    expect(partBytes.equals(BYTES.subarray(0, 10))).toBe(true);
    expect(part.headers.get('content-range')).toBe('bytes 0-9/256');

    const tail = await download(svc, `/mcp/bot-file?t=${token}`, { range: 'bytes=250-' });
    expect(tail.status).toBe(206);
    expect(Buffer.from(await tail.arrayBuffer()).equals(BYTES.subarray(250))).toBe(true);

    const ignored = await download(svc, `/mcp/bot-file?t=${token}`, { range: 'bytes=0-1,4-5' });
    expect(ignored.status).toBe(200);
  });

  it('accepts the owning bot\'s own bearer', async () => {
    const svc = await service();
    const { token } = await claimedTask(svc);
    const { createAccessToken } = await import('../../../../lib/access-tokens.js');
    const created = await createAccessToken({
      name: 'bot a (OAuth)', scopes: ['read:state'], kind: 'token', oauthClientId: CLIENT_A, oauthFamilyId: 'a'.repeat(32),
      expiresAt: new Date(Date.now() + HOUR).toISOString(),
    });
    const response = await download(svc, `/mcp/bot-file?t=${token}`, { authorization: `Bearer ${created.token}` });
    expect(response.status).toBe(200);
  });

  it('answers 404 for every refusal (ac3)', async () => {
    const svc = await service();
    const expectNotFound = async (url: string, headers: Record<string, string> = {}) => {
      const response = await download(svc, url, headers);
      expect(response.status, url).toBe(404);
      expect(await response.json()).toEqual({ error: 'not_found' });
    };

    await expectNotFound('/mcp/bot-file?t=short');
    await expectNotFound('/mcp/bot-file');
    await expectNotFound(`/mcp/bot-file?t=${'A'.repeat(43)}`);

    // A queued task has no link at all; its file is unreachable by any token.
    await svc.send(conversationToken, { bot: 'Grok Bot', text: 'queued', files: ['clip.mp4'] });
    await expectNotFound(`/mcp/bot-file?t=${'B'.repeat(43)}`);

    // Another OAuth client's bearer.
    const { token: otherClientToken } = await claimedTask(svc);
    const { createAccessToken } = await import('../../../../lib/access-tokens.js');
    const bearerB = await createAccessToken({
      name: 'bot b (OAuth)', scopes: ['read:state'], kind: 'token', oauthClientId: CLIENT_B, oauthFamilyId: 'b'.repeat(32),
      expiresAt: new Date(Date.now() + HOUR).toISOString(),
    });
    await expectNotFound(`/mcp/bot-file?t=${otherClientToken}`, { authorization: `Bearer ${bearerB.token}` });

    // A reported task.
    const reported = await claimedTask(svc);
    expect((await download(svc, `/mcp/bot-file?t=${reported.token}`)).status).toBe(200);
    await svc.report(botA, reported.id, { status: 'done', text: 'ok' });
    await expectNotFound(`/mcp/bot-file?t=${reported.token}`);

    // An expired task.
    const expiring = await claimedTask(svc, 1);
    now = T0 + 2 * HOUR;
    await expectNotFound(`/mcp/bot-file?t=${expiring.token}`);
  });

  it('does not serve HEAD (D-19)', async () => {
    const svc = await service();
    const { token } = await claimedTask(svc);
    expect((await download(svc, `/mcp/bot-file?t=${token}`, {}, 'HEAD')).status).toBe(404);
  });

  it('answers 500 on a failure and never logs the URL or the token (NFR-1)', async () => {
    const token = 'Z'.repeat(43);
    const broken = { openDownload: async () => { throw new Error(`database locked at ${token}`); } } as unknown as BotTaskService;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await download(broken, `/mcp/bot-file?t=${token}`);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'server_error' });
      expect(logged).toHaveBeenCalledWith('[bot-tasks] GET /mcp/bot-file failed: Error');
      expect(JSON.stringify(logged.mock.calls)).not.toContain(token);
    } finally {
      logged.mockRestore();
    }
  });

  it('parses only one satisfiable bytes range', () => {
    expect(parseSingleRange('bytes=0-9', 100)).toEqual({ start: 0, end: 9 });
    expect(parseSingleRange('bytes=90-200', 100)).toEqual({ start: 90, end: 99 });
    expect(parseSingleRange('bytes=5-', 100)).toEqual({ start: 5, end: 99 });
    expect(parseSingleRange('bytes=100-', 100)).toBeNull();
    expect(parseSingleRange('bytes=9-5', 100)).toBeNull();
    expect(parseSingleRange('bytes=-5', 100)).toBeNull();
    expect(parseSingleRange('items=0-5', 100)).toBeNull();
    expect(parseSingleRange(undefined, 100)).toBeNull();
  });
});
