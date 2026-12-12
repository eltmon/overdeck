/**
 * PAN-6469: a numeric id from a /conv/<id> dashboard link resolves the same
 * conversation as its stored name, and a stored name that happens to be
 * all-digits still wins over another row's rowid.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decodeTimelineCursor } from '@overdeck/contracts';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, describe, expect, it, vi } from 'vitest';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-6469-messages-read-by-id-'));
process.env.OVERDECK_HOME = TEST_HOME;

vi.mock('../../../dashboard/server/event-store.js', () => ({
  getEventStore: vi.fn(() => ({ emitOnly: vi.fn() })),
}));

const { createConversation } = await import('../conversations.js');
const { closeOverdeckDatabase } = await import('../infra.js');
const { getConversationMessagesRead } = await import('../conversation-reads.js');

const files = new Map<string, string>();
const deps = {
  resolveSessionFile: async (conv: { name: string }) => files.get(conv.name) ?? null,
  shouldReportUnresolvedLiveSession: () => false,
};

function userLine(text: string): string {
  return JSON.stringify({
    type: 'user',
    message: { role: 'user', content: text },
    timestamp: '2026-12-12T00:00:00.000Z',
    uuid: `u-${Math.random().toString(36).slice(2)}`,
  });
}

let n = 0;
function fixture(text: string, name?: string) {
  n++;
  const convName = name ?? `messages-read-by-id-${n}`;
  const sessionFile = join(TEST_HOME, `fixture-${n}.jsonl`);
  writeFileSync(sessionFile, `${userLine(text)}\n`);
  const conv = createConversation({ name: convName, tmuxSession: `conv-${n}`, cwd: TEST_HOME, title: convName });
  files.set(convName, sessionFile);
  return conv;
}

/** A conversation whose transcript holds `count` sequential user messages. */
function fixtureWithMessages(count: number) {
  n++;
  const convName = `messages-read-by-id-${n}`;
  const sessionFile = join(TEST_HOME, `fixture-${n}.jsonl`);
  const lines = Array.from({ length: count }, (_, i) => JSON.stringify({
    type: 'user',
    message: { role: 'user', content: `message ${i}` },
    timestamp: new Date(Date.UTC(2026, 11, 12) + i * 1000).toISOString(),
    uuid: `u-${n}-${i}`,
  }));
  writeFileSync(sessionFile, `${lines.join('\n')}\n`);
  const conv = createConversation({ name: convName, tmuxSession: `conv-${n}`, cwd: TEST_HOME, title: convName });
  files.set(convName, sessionFile);
  return conv;
}

afterAll(() => {
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('getConversationMessagesRead by numeric id (PAN-6469)', () => {
  it('ac1: a read by String(conv.id) equals the read by conv.name, with status undefined', async () => {
    const conv = fixture('hello from id lookup');

    const byName = await getConversationMessagesRead(conv.name, deps);
    const byId = await getConversationMessagesRead(String(conv.id), deps);

    expect(byId.status).toBeUndefined();
    expect(byName.status).toBeUndefined();
    expect(byId.body).toEqual(byName.body);
  });

  it("ac2: an all-digits stored name wins over another row's rowid", async () => {
    const convA = fixture('conversation A transcript');
    fixture('conversation B transcript', String(convA.id));

    const read = await getConversationMessagesRead(String(convA.id), deps);
    const body = read.body as { messages: Array<{ text: string }> };

    expect(body.messages.some((m) => m.text === 'conversation B transcript')).toBe(true);
    expect(body.messages.some((m) => m.text === 'conversation A transcript')).toBe(false);
  });

  it('ac3: an unknown numeric id returns 404 with lookedUp echoing the input', async () => {
    const read = await getConversationMessagesRead('999999', deps);
    expect(read.status).toBe(404);
    expect(read.body).toEqual({ error: 'Conversation not found', lookedUp: '999999' });
  });
});

describe('getConversationMessagesRead latest mode (PAN-6469 messages-route-latest-mode)', () => {
  it('ac1: ?limit=N without before returns the newest N rows in chronological order, with hasOlder true', async () => {
    const conv = fixtureWithMessages(20);
    const read = await getConversationMessagesRead(String(conv.id), deps, undefined, { mode: 'latest', limit: 5 });
    const body = read.body as { messages: Array<{ text: string }>; window: { cursor: string | null; hasOlder: boolean } };

    expect(body.messages.map((m) => m.text)).toEqual(['message 15', 'message 16', 'message 17', 'message 18', 'message 19']);
    expect(body.window.hasOlder).toBe(true);
    expect(body.window.cursor).not.toBeNull();
  });

  it('ac2: a follow-up page read with the returned cursor returns the next older rows with no overlap', async () => {
    const conv = fixtureWithMessages(20);
    const first = (await getConversationMessagesRead(String(conv.id), deps, undefined, { mode: 'latest', limit: 5 }))
      .body as { messages: Array<{ text: string }>; window: { cursor: string | null } };
    const before = decodeTimelineCursor(first.window.cursor!)!;

    const page = (await getConversationMessagesRead(String(conv.id), deps, undefined, { mode: 'page', before, limit: 5 }))
      .body as { messages: Array<{ text: string }> };

    expect(page.messages.map((m) => m.text)).toEqual(['message 10', 'message 11', 'message 12', 'message 13', 'message 14']);
    const overlap = page.messages.filter((m) => first.messages.some((fm) => fm.text === m.text));
    expect(overlap).toHaveLength(0);
  });

  it('ac3: a window-mode read of the same conversation still returns every message', async () => {
    const conv = fixtureWithMessages(20);
    const read = await getConversationMessagesRead(String(conv.id), deps, undefined, { mode: 'window' });
    const body = read.body as { messages: unknown[] };
    expect(body.messages).toHaveLength(20);
  });

  it('ac4: the route rejects an undecodable cursor with HTTP 400, and conversation-reads.ts stays at or under 1000 lines', async () => {
    const { conversationsRouteLayer } = await import('../../../dashboard/server/routes/conversations.js');
    const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/conversations/whatever/messages?before=not-a-cursor', {
      method: 'GET',
      headers: { Origin: 'http://localhost:3011' },
    }));
    const response = await Effect.runPromise(Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(conversationsRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ) as unknown as Effect.Effect<{ status: number; body: { body: Uint8Array } | null }>);
    expect(response.status).toBe(400);
    const json = JSON.parse(new TextDecoder().decode(response.body!.body)) as Record<string, unknown>;
    expect(json).toEqual({ error: 'Invalid cursor' });

    const conversationReadsPath = join(import.meta.dirname, '..', 'conversation-reads.ts');
    const lineCount = readFileSync(conversationReadsPath, 'utf8').split('\n').length;
    expect(lineCount).toBeLessThanOrEqual(1000);
  });
});
