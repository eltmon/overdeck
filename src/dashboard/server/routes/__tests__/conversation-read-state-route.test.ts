/** PAN-7135 WI-4: POST /api/conversations/:name/read-state against a real database and transcript. */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The path helpers read OVERDECK_HOME and HOME when they load.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-7135-route-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { createConversation, getConversationByName } = await import('../../../../lib/overdeck/conversations.js');
const { resolveSessionFile } = await import('../../../../lib/overdeck/conversation-reads.js');
const { AGENT_TOKEN_SCOPES } = await import('../../../../lib/mcp/agent-token.js');
const { PHONE_TOKEN_SCOPES } = await import('../../../../lib/access-tokens.js');
const { requiredScopeFor } = await import('../../route-scopes.js');
const { conversationReadStateRouteLayer } = await import('../conversation-read-state.js');

const HOUR = 3_600_000;
let transcript: string;

function finishTurnAt(atMs: number): void {
  appendFileSync(transcript, `${JSON.stringify({
    type: 'assistant', timestamp: new Date(atMs).toISOString(), message: { role: 'assistant', content: [], stop_reason: 'end_turn' },
  })}\n`);
}

async function post(name: string, body: string, origin = 'http://localhost:3011'): Promise<{ status: number; body: unknown }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/conversations/${encodeURIComponent(name)}/read-state`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body,
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(conversationReadStateRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const payload = response.body as unknown as { body: Uint8Array };
  return { status: response.status, body: JSON.parse(new TextDecoder().decode(payload.body)) };
}
const act = (action: string) => post('a b', JSON.stringify({ action }));

beforeAll(async () => {
  createConversation({ name: 'a b', tmuxSession: 'conv-ab', cwd: TEST_HOME, workspaceId: null, harness: 'claude-code', claudeSessionId: '7a1f0d52-0c1e-4c57-9f6e-1f2b7a5d9c01' });
  const db = getOverdeckDatabase();
  db.prepare('UPDATE conversations SET created_at = ?').run(Date.now() - 20 * HOUR);
  db.prepare("UPDATE app_settings SET value = ? WHERE key = 'conversations.read_baseline_at'").run(String(Date.now() - 10 * HOUR));
  transcript = (await resolveSessionFile(getConversationByName('a b')!))!;
  mkdirSync(dirname(transcript), { recursive: true });
});
afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('POST /api/conversations/:name/read-state', () => {
  it('read makes an unread conversation read, and unread marks it', async () => {
    finishTurnAt(Date.now() - HOUR);
    expect(await act('unread')).toEqual({ status: 200, body: { unread: true, markedUnread: true } });
    expect(await act('seen')).toEqual({ status: 200, body: { unread: true, markedUnread: true } });
    expect(await act('read')).toEqual({ status: 200, body: { unread: false, markedUnread: false } });
  });

  it('refuses another action, an unknown conversation and a foreign origin', async () => {
    const badAction = { status: 400, body: { error: 'action must be read, seen or unread' } };
    expect(await act('archive')).toEqual(badAction);
    for (const body of ['', '{}', 'null', 'not json']) expect(await post('a b', body)).toEqual(badAction);
    expect(await post('nobody', '{"action":"read"}')).toEqual({ status: 404, body: { error: 'Conversation not found' } });
    expect((await post('a b', '{"action":"read"}', 'https://evil.example')).status).toBe(403);
  });

  it('leaves a turn that finished after the request arrived unread', async () => {
    finishTurnAt(Date.now() + 60_000);
    expect(await act('read')).toEqual({ status: 200, body: { unread: true, markedUnread: false } });
  });

  it('needs approve: a phone has it, the pipeline agents do not', () => {
    const scope = requiredScopeFor('POST', '/api/conversations/c1/read-state');
    expect(scope).toBe('approve');
    expect(PHONE_TOKEN_SCOPES).toContain(scope);
    for (const role of ['work', 'review', 'flywheel'] as const) expect(AGENT_TOKEN_SCOPES[role]).not.toContain(scope);
  });
});
