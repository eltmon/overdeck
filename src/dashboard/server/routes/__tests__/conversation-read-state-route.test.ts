/** PAN-7135 WI-4: POST /api/conversations/:name/read-state against a real database and transcript. */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../../../../tests/helpers/eventually.js';

// The path helpers read OVERDECK_HOME and HOME when they load.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-7135-route-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

// PAN-7670: the worker job runs in this process.
vi.mock('../../services/dashboard-db-task.js', () => ({
  runDashboardDbJob: async (_operation: string, payload: Parameters<typeof import('../../services/conversation/questions-job.js').conversationQuestionsJob>[0]) =>
    (await import('../../services/conversation/questions-job.js')).conversationQuestionsJob(payload),
}));

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { listDoneQuestions } = await import('../../../../lib/overdeck/conversation-done-questions.js');
const { createConversation, getConversationByName } = await import('../../../../lib/overdeck/conversations.js');
const { resolveSessionFile } = await import('../../../../lib/overdeck/conversation-reads.js');
const { AGENT_TOKEN_SCOPES } = await import('../../../../lib/mcp/agent-token.js');
const { PHONE_TOKEN_SCOPES } = await import('../../../../lib/access-tokens.js');
const { requiredScopeFor } = await import('../../route-scopes.js');
const { conversationReadStateRouteLayer } = await import('../conversation-read-state.js');
const { readConversationQuestions } = await import('../../services/conversation/questions.js');
const { stampNewAnswerCounts } = await import('../../services/new-answer-counts.js');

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

  describe('answers (PAN-7670)', () => {
    const line = (atMs: number, record: object) => `${JSON.stringify({ timestamp: new Date(atMs).toISOString(), ...record })}\n`;
    const exchange = (atMs: number, id: string) => line(atMs, { type: 'user', uuid: `u${id}`, message: { role: 'user', content: `What about number ${id}?` } })
      + line(atMs + 1000, { type: 'assistant', uuid: `a${id}`, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: `Number ${id} is fine.` }] } });
    const fresh = async () => (await readConversationQuestions(getConversationByName('a b')!)).rows.filter((row) => row.isNew).map((row) => row.answer!.messageId);
    const report = (body: object) => post('a b', JSON.stringify(body));

    it('stores the answers that were on screen, and Mark as read marks all', async () => {
      const db = getOverdeckDatabase();
      db.prepare("UPDATE app_settings SET value = ? WHERE key = 'conversations.answers_baseline_at'").run(String(Date.now() - 5 * HOUR));
      appendFileSync(transcript, exchange(Date.now() - 6 * HOUR, '0') + exchange(Date.now() - 3 * HOUR, '1') + exchange(Date.now() - 2 * HOUR, '2'));
      expect(await fresh()).toEqual(['a1', 'a2']);

      expect((await report({ action: 'read' })).status).toBe(200);
      expect(await fresh()).toEqual(['a1', 'a2']);

      expect((await report({ action: 'seen', answers: ['a1'] })).status).toBe(200);
      expect(await fresh()).toEqual(['a2']);
      const row = { name: 'a b', origin: 'local' };
      await eventually(() => expect(stampNewAnswerCounts([row])[0]!.newAnswerCount).toBe(1));

      expect((await report({ action: 'read', answers: 'all' })).status).toBe(200);
      expect(stampNewAnswerCounts([row])[0]!.newAnswerCount).toBe(0);
      expect(await fresh()).toEqual([]);
      appendFileSync(transcript, exchange(Date.now() + 60_000, '3'));
      expect(await fresh()).toEqual(['a3']);
    });

    it.each([['a word', 'some'], ['an empty id', ['']], ['a number', [7]], ['201 ids', Array.from({ length: 201 }, (_, index) => `m${index}`)], ['null', null]])('refuses %s', async (_name, answers) => {
      expect(await report({ action: 'seen', answers })).toEqual({ status: 400, body: { error: 'answers must be "all" or at most 200 message ids' } });
    });
  });

  describe('done (PAN-7734)', () => {
    const report = (body: object) => post('a b', JSON.stringify(body));
    const waiting = async () => (await readConversationQuestions(getConversationByName('a b')!)).rows.flatMap((row) => (row.waits ? [row.waits.messageId] : []));

    it.each([['an empty list', []], ['201 ids', Array.from({ length: 201 }, (_, index) => `m${index}`)], ['an empty id', ['m1', '']], ['a word', 'all'], ['null', null]])('refuses %s and stores nothing', async (_name, done) => {
      expect(await report({ action: 'seen', done })).toEqual({ status: 400, body: { error: 'done must be 1 to 200 message ids' } });
      expect(listDoneQuestions('a b').size).toBe(0);
    });

    it('ends the waiting, also after Mark as read and in an archived conversation', async () => {
      const at = (ms: number) => new Date(Date.now() + ms).toISOString();
      appendFileSync(transcript, `${JSON.stringify({ type: 'user', uuid: 'uq', timestamp: at(61_000), message: { role: 'user', content: 'Is the cellar dry?' } })}\n${
        JSON.stringify({ type: 'assistant', uuid: 'aq', timestamp: at(62_000), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'It is dry. Shall I paint the walls of the cellar?' }] } })}\n`);
      expect(await waiting()).toEqual(['aq']);
      getOverdeckDatabase().prepare("UPDATE conversations SET archived_at = ? WHERE name = 'a b'").run(Date.now());
      expect((await report({ action: 'seen', done: ['aq'] })).status).toBe(200);
      getOverdeckDatabase().prepare("UPDATE conversations SET archived_at = NULL WHERE name = 'a b'").run();
      expect(await waiting()).toEqual([]);
      expect((await report({ action: 'read', answers: 'all' })).status).toBe(200);
      expect(await waiting()).toEqual([]);
    });

    it('needs a conversation', async () => {
      expect((await post('nobody', '{"action":"seen","done":["m1"]}')).status).toBe(404);
    });
  });

  it('needs approve: a phone has it, the pipeline agents do not', () => {
    const scope = requiredScopeFor('POST', '/api/conversations/c1/read-state');
    expect(scope).toBe('approve');
    expect(PHONE_TOKEN_SCOPES).toContain(scope);
    for (const role of ['work', 'review', 'flywheel'] as const) expect(AGENT_TOKEN_SCOPES[role]).not.toContain(scope);
  });
});
