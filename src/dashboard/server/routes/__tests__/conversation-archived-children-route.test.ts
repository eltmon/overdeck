/**
 * PAN-7110 WI-4: the archived child count on list rows and
 * GET /api/conversations/:name/archived-children. The database is real; the
 * ledger cost snapshot (a database worker job) is mocked.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

vi.mock('../../services/dashboard-poll-snapshots.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/dashboard-poll-snapshots.js')>()),
  getConversationLedgerCostsSnapshot: vi.fn(async () => []),
}));

let testHome: string;
let originalHome: string | undefined;

function decode(response: { body: unknown }): unknown {
  const payload = response.body as { body: Uint8Array } | null;
  const text = payload?.body ? new TextDecoder().decode(payload.body) : '';
  return text ? JSON.parse(text) : null;
}

async function get(path: string) {
  const { conversationArchivedChildrenRouteLayer } = await import('../conversation-archived-children.js');
  const req = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { headers: { Origin: 'http://localhost:3011' } }));
  return Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(conversationArchivedChildrenRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, req),
      ),
    ),
  );
}

// The first import of the database and route modules is slow; pay it once, outside every test.
beforeAll(async () => {
  await import('../../../../lib/overdeck/conversations.js');
  await import('../conversation-archived-children.js');
}, 60_000);

beforeEach(async () => {
  originalHome = process.env.HOME;
  testHome = join(tmpdir(), `pan-7110-archived-children-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  process.env.HOME = testHome;
  process.env.OVERDECK_HOME = testHome;
  mkdirSync(testHome, { recursive: true });
  const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
  closeOverdeckDatabase();
});

afterEach(async () => {
  const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
  closeOverdeckDatabase();
  if (originalHome !== undefined) process.env.HOME = originalHome;
  else delete process.env.HOME;
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
});

/** Creates a conversation; `parent` links it, `archivedAt` archives it, `laneKey` makes it a lane. */
async function seed(name: string, opts: { parent?: string; archivedAt?: string; laneKey?: string; createdAt?: string } = {}) {
  const { createConversation } = await import('../../../../lib/overdeck/conversations.js');
  const { getOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
  createConversation({ name, tmuxSession: `conv-${name}`, cwd: testHome, claudeSessionId: `${name}-session`, harness: 'claude-code' });
  const db = getOverdeckDatabase();
  if (opts.parent) {
    db.prepare('UPDATE conversations SET parent_conversation_id = (SELECT id FROM conversations WHERE name = ?) WHERE name = ?').run(opts.parent, name);
  }
  if (opts.laneKey) db.prepare("UPDATE conversations SET lane_key = ?, lane_role = 'builder', gauntlet_run = 'run' WHERE name = ?").run(opts.laneKey, name);
  if (opts.createdAt) db.prepare('UPDATE conversations SET created_at = ? WHERE name = ?').run(Date.parse(opts.createdAt), name);
  if (opts.archivedAt) db.prepare("UPDATE conversations SET archived_at = ?, status = 'ended' WHERE name = ?").run(Date.parse(opts.archivedAt), name);
}

describe('archived children (PAN-7110 WI-4)', () => {
  it('counts archived children on the list row and reads the same rows, oldest first', async () => {
    await seed('parent');
    await seed('archived-newer', { parent: 'parent', createdAt: '2026-12-02T00:00:00Z', archivedAt: '2026-12-03T00:00:00Z' });
    await seed('archived-older', { parent: 'parent', createdAt: '2026-12-01T00:00:00Z', archivedAt: '2026-12-04T00:00:00Z' });
    await seed('live-child', { parent: 'parent' });
    await seed('agent-pan-1', { parent: 'parent', archivedAt: '2026-12-05T00:00:00Z' });

    const { listConversations } = await import('../../../../lib/overdeck/conversations.js');
    const parent = listConversations().find((conv) => conv.name === 'parent');
    expect(parent?.archivedChildCount).toBe(2);
    expect(listConversations().map((conv) => conv.name)).not.toContain('archived-older');

    const response = await get('/api/conversations/parent/archived-children');
    expect(response.status).toBe(200);
    const body = decode(response) as { conversations: Array<Record<string, unknown>> };
    expect(body.conversations.map((row) => row.name)).toEqual(['archived-older', 'archived-newer']);
    expect(body.conversations[0]).toMatchObject({ sessionAlive: false, totalCost: 0, lastActivityAt: '2026-12-04T00:00:00.000Z' });
  });

  it('counts an archived lane under the conversation that launched it', async () => {
    await seed('launcher');
    await seed('lane-a', { parent: 'launcher', laneKey: 'focus-order', archivedAt: '2026-12-03T00:00:00Z' });
    const { listConversations } = await import('../../../../lib/overdeck/conversations.js');
    expect(listConversations().find((conv) => conv.name === 'launcher')?.archivedChildCount).toBe(1);
    const body = decode(await get('/api/conversations/launcher/archived-children')) as { conversations: Array<Record<string, unknown>> };
    expect(body.conversations.map((row) => row.name)).toEqual(['lane-a']);
  });

  it('answers 404 for an unknown conversation', async () => {
    const response = await get('/api/conversations/no-such-conversation/archived-children');
    expect(response.status).toBe(404);
    expect(decode(response)).toEqual({ error: 'Conversation not found' });
  });

  it('counts through conversations_parent_idx', async () => {
    await seed('parent');
    const { getOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
    const { ARCHIVED_CHILD_COUNT_SQL } = await import('../../../../lib/overdeck/conversation-select.js');
    const plan = getOverdeckDatabase()
      .prepare(`EXPLAIN QUERY PLAN SELECT ${ARCHIVED_CHILD_COUNT_SQL} FROM conversations c WHERE c.name = ?`)
      .all('parent') as Array<{ detail: string }>;
    expect(plan.map((row) => row.detail).join('\n')).toContain('conversations_parent_idx');
  });
});
