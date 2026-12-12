/**
 * PAN-6469: a numeric id from a /conv/<id> dashboard link resolves the same
 * conversation as its stored name, and a stored name that happens to be
 * all-digits still wins over another row's rowid.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
