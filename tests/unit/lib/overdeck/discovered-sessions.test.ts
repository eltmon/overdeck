import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let testHome: string;

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), 'pan-discovered-sessions-test-'));
  process.env.OVERDECK_HOME = testHome;
});

afterEach(async () => {
  const { closeOverdeckDatabase } = await import('../../../../src/lib/overdeck/infra.js');
  const { resetDiscoveredSessionsSchemaBootstrap } = await import('../../../../src/lib/overdeck/discovered-sessions.js');
  closeOverdeckDatabase();
  resetDiscoveredSessionsSchemaBootstrap();
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
});

describe('discovered session conversation refs', () => {
  async function conversationUuid(name: string): Promise<string> {
    const { getOverdeckDatabase } = await import('../../../../src/lib/overdeck/infra.js');
    const row = getOverdeckDatabase()
      .prepare(`SELECT id FROM conversations WHERE name = ?`)
      .get(name) as { id: string } | undefined;
    if (!row) throw new Error(`Missing seeded conversation ${name}`);
    return row.id;
  }

  it('returns conversation id, name, and title for a managed session', async () => {
    const { createConversation } = await import('../../../../src/lib/overdeck/conversations.js');
    const { findDiscoveredSessions, upsertDiscoveredSession } = await import('../../../../src/lib/overdeck/discovered-sessions.js');

    createConversation({
      name: 'managed-session',
      tmuxSession: 'conv-managed-session',
      cwd: '/workspace',
      claudeSessionId: 'sess-managed',
      title: 'Managed Session',
    });
    upsertDiscoveredSession({
      jsonlPath: '/tmp/managed.jsonl',
      harness: 'claude-code',
      sessionId: 'sess-managed',
    });

    const [session] = findDiscoveredSessions({ limit: 1 });

    expect(session?.conversationId).toBe(await conversationUuid('managed-session'));
    expect(session?.conversationName).toBe('managed-session');
    expect(session?.conversationTitle).toBe('Managed Session');
  });

  it('returns conversation id and name for an untitled managed session', async () => {
    const { createConversation } = await import('../../../../src/lib/overdeck/conversations.js');
    const { findDiscoveredSessions, upsertDiscoveredSession } = await import('../../../../src/lib/overdeck/discovered-sessions.js');

    createConversation({
      name: 'untitled-session',
      tmuxSession: 'conv-untitled-session',
      cwd: '/workspace',
      claudeSessionId: 'sess-untitled',
    });
    upsertDiscoveredSession({
      jsonlPath: '/tmp/untitled.jsonl',
      harness: 'claude-code',
      sessionId: 'sess-untitled',
    });

    const [session] = findDiscoveredSessions({ limit: 1 });

    expect(session?.conversationId).toBe(await conversationUuid('untitled-session'));
    expect(session?.conversationName).toBe('untitled-session');
    expect(session?.conversationTitle).toBeNull();
  });

  it('leaves conversation id and name empty for unmanaged sessions', async () => {
    const { findDiscoveredSessions, upsertDiscoveredSession } = await import('../../../../src/lib/overdeck/discovered-sessions.js');

    upsertDiscoveredSession({
      jsonlPath: '/tmp/unmanaged.jsonl',
      harness: 'claude-code',
      sessionId: 'sess-unmanaged',
    });

    const [session] = findDiscoveredSessions({ limit: 1 });

    expect(session?.conversationId).toBeNull();
    expect(session?.conversationName).toBeNull();
    expect(session?.conversationTitle).toBeNull();
  });
});

describe('a session whose post was deleted (PAN-8422)', () => {
  it('is in no list, search or count, and its cost stays in the sums', async () => {
    const { createConversation } = await import('../../../../src/lib/overdeck/conversations.js');
    const { getOverdeckDatabase } = await import('../../../../src/lib/overdeck/infra.js');
    const sessions = await import('../../../../src/lib/overdeck/discovered-sessions.js');
    createConversation({ name: 'mbot-gone', tmuxSession: 'conv-mbot-gone', cwd: '/work', claudeSessionId: 'sess-gone' });
    const ids = ['sess-gone', 'sess-here'].map((sessionId) => {
      const { id } = sessions.upsertDiscoveredSession({ jsonlPath: `/tmp/${sessionId}.jsonl`, harness: 'claude-code', sessionId, workspacePath: '/work', estimatedCost: 1.5, filesTouched: ['/work/heron.txt'] });
      sessions.updateEnrichment(id, { enrichmentLevel: 1, enrichmentModel: 'test', summary: 'About the heron', tags: ['heron'] });
      return id;
    });
    const seen = () => [sessions.findDiscoveredSessions().length, sessions.countDiscoveredSessions(), sessions.searchFtsSessions('heron', {}).length, sessions.getDiscoveredStats().total];
    expect(seen()).toEqual([2, 2, 2, 2]);

    sessions.forgetDiscoveredSessionContent('sess-gone');
    getOverdeckDatabase().prepare("UPDATE conversations SET content_deleted_at = 1 WHERE name = 'mbot-gone'").run();
    expect(seen()).toEqual([1, 1, 1, 1]);
    expect(sessions.aggregateDiscoveredSessionCost()).toMatchObject({ sessionCount: 2, totalCost: 3 });
    expect(sessions.aggregateDiscoveredSessionCostBy('workspace')).toMatchObject({ grandTotal: 3 });

    // Neither the enrichment that was under way nor the next scan writes its words again.
    sessions.updateEnrichment(ids[0]!, { enrichmentLevel: 1, enrichmentModel: 'test', summary: 'About the heron', tags: ['heron'] });
    sessions.upsertDiscoveredSession({ jsonlPath: '/tmp/sess-gone.jsonl', harness: 'claude-code', sessionId: 'sess-gone', workspacePath: '/work', estimatedCost: 1.5, filesTouched: ['/work/heron.txt'] });
    expect(getOverdeckDatabase().prepare('SELECT summary, tags, files_touched AS files, enrichment_level AS level FROM discovered_sessions WHERE id = ?').get(ids[0]!)).toEqual({ summary: null, tags: '[]', files: '[]', level: 0 });
  });
});
