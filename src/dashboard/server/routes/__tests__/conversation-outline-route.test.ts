/** PAN-7161: GET /api/conversations/:name/outline. The worker job runs in this process. */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const transcript = vi.hoisted(() => ({ path: '' }));
vi.mock('../../../../lib/overdeck/conversation-reads.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/conversation-reads.js')>()),
  resolveSessionFile: vi.fn(async () => transcript.path || null),
}));
vi.mock('../../services/dashboard-db-task.js', () => ({
  runDashboardDbJob: async (_operation: string, payload: { path: string; after?: number }) =>
    (await import('../../services/conversation/transcript-index.js')).transcriptOutlineJob(payload),
}));

const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { createConversation, recordConversationHandoff } = await import('../../../../lib/overdeck/conversations.js');
const { conversationOutlineRouteLayer } = await import('../conversation-outline.js');

let home: string;
const savedHome = process.env.OVERDECK_HOME;
const prompt = (i: number, text: string): string =>
  `${JSON.stringify({ type: 'user', uuid: `u${i}`, timestamp: '2026-12-23T10:00:00.000Z', message: { role: 'user', content: text } })}\n`;

async function get(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { headers: { Origin: 'http://localhost:3011' } }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(conversationOutlineRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const payload = response.body as unknown as { body?: Uint8Array };
  return { status: response.status, body: JSON.parse(new TextDecoder().decode(payload.body)) as Record<string, unknown> };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7161-outline-route-'));
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
  transcript.path = join(home, 'session.jsonl');
});
afterEach(() => {
  closeOverdeckDatabase();
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

describe('GET /api/conversations/:name/outline', () => {
  it('lists the messages, then only those after a position', async () => {
    createConversation({ name: 'c1', tmuxSession: 'conv-c1', cwd: home });
    writeFileSync(transcript.path, prompt(1, 'one') + prompt(2, 'two'));
    const first = await get('/api/conversations/c1/outline');
    expect(first).toMatchObject({
      status: 200,
      body: { supported: true, complete: true, rows: [{ messageId: 'u1', position: 0, kind: 'typed', preview: 'one' }, { messageId: 'u2', preview: 'two' }] },
    });

    const last = (first.body['rows'] as Array<{ position: number }>).at(-1)!.position;
    appendFileSync(transcript.path, prompt(3, 'three'));
    const next = await get(`/api/conversations/c1/outline?after=${last}`);
    expect(next.body['rows']).toMatchObject([{ messageId: 'u3', kind: 'typed' }]);
    expect(next.body['transcript']).toBe(first.body['transcript']);

    // Rewritten in place: the same file, but other rows.
    writeFileSync(transcript.path, prompt(4, 'new'));
    const rewritten = await get('/api/conversations/c1/outline');
    expect(rewritten.body['transcript']).not.toBe(first.body['transcript']);
    expect(rewritten.body['rows']).toMatchObject([{ messageId: 'u4' }]);

    rmSync(transcript.path);
    expect((await get('/api/conversations/c1/outline')).body).toEqual({ supported: true, transcript: null, complete: true, rows: [] });
  });

  it('marks the first message of a handoff, and only that one', async () => {
    createConversation({ name: 'source', tmuxSession: 'conv-source', cwd: home });
    createConversation({ name: 'c2', tmuxSession: 'conv-c2', cwd: home });
    recordConversationHandoff('source', 'c2', join(home, 'handoff.md'));
    writeFileSync(transcript.path, prompt(1, 'the handoff') + prompt(2, 'typed'));
    expect((await get('/api/conversations/c2/outline')).body['rows']).toMatchObject([{ kind: 'handoff' }, { kind: 'typed' }]);
    expect((await get('/api/conversations/c2/outline?after=0')).body['rows']).toMatchObject([{ messageId: 'u2', kind: 'typed' }]);
  });

  it('says who sent each message (PAN-7204)', async () => {
    const { recordMessageOrigin } = await import('../../../../lib/overdeck/message-origins.js');
    createConversation({ name: 'c4', tmuxSession: 'conv-c4', cwd: home });
    const long = `Please\n\nrebase ${'and test '.repeat(30)}`;
    recordMessageOrigin({ session: 'conv-c4', text: long, origin: 'agent', sender: 'agent-pan-9', now: Date.parse('2026-12-23T09:59:59.000Z') });
    writeFileSync(transcript.path, prompt(1, 'typed') + prompt(2, long) + prompt(3, '[Overdeck] restarted'));
    expect((await get('/api/conversations/c4/outline')).body['rows']).toMatchObject([
      { messageId: 'u1', kind: 'typed' }, { messageId: 'u2', kind: 'agent', senderName: 'agent-pan-9' }, { messageId: 'u3', kind: 'injected' },
    ]);
  });

  it('lists the first message of a conversation that is too large to hold in memory (PAN-7204)', async () => {
    createConversation({ name: 'c5', tmuxSession: 'conv-c5', cwd: home });
    const answer = `${JSON.stringify({ type: 'assistant', uuid: 'a', timestamp: '2026-12-23T10:00:01.000Z', message: { id: 'm', role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(1024 * 1024) }] } })}\n`;
    writeFileSync(transcript.path, prompt(1, 'the very first') + answer.repeat(18) + prompt(2, 'the last'));
    const { readClaudeTranscript } = await import('../../services/conversation/claude-transcript-reader.js');
    const parsed = await readClaudeTranscript(transcript.path);
    // The part in memory starts after the first message.
    expect(parsed.result.historyStartOffset).toBeGreaterThan(0);
    expect(parsed.result.messages.some((message) => message.id === 'u1')).toBe(false);
    expect((await get('/api/conversations/c5/outline')).body).toMatchObject({
      complete: true, rows: [{ messageId: 'u1', position: 0, preview: 'the very first' }, { messageId: 'u2' }],
    });
  });

  it('says when a harness is not indexed, and refuses a wrong request', async () => {
    createConversation({ name: 'c3', tmuxSession: 'conv-c3', cwd: home });
    mkdirSync(join(home, 'codex-home', 'sessions'), { recursive: true });
    transcript.path = join(home, 'codex-home', 'sessions', 'rollout-1.jsonl');
    writeFileSync(transcript.path, '{}\n');
    expect((await get('/api/conversations/c3/outline')).body).toEqual({ supported: false, transcript: null, complete: true, rows: [] });
    transcript.path = '';
    expect((await get('/api/conversations/c3/outline')).body).toMatchObject({ supported: true, rows: [] });
    expect((await get('/api/conversations/c3/outline?after=x')).status).toBe(400);
    expect((await get('/api/conversations/none/outline')).status).toBe(404);
  });
});
