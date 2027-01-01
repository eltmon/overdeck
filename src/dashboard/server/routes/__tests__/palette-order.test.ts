/**
 * PAN-2649 FR-7: the case the operator reported. Twelve archived conversations carry the
 * word in their title and newer injected passages carry it in other conversations; the
 * conversation the person wrote in yesterday comes first. Real tables and a real index.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ConversationEmbeddingProvider } from '../../../../lib/conversation-search/embedding-provider.js';

// The database module reads OVERDECK_HOME when it loads, so the home exists before the imports.
const home = vi.hoisted(() => {
  const dir = process.getBuiltinModule('node:fs').mkdtempSync(`${process.getBuiltinModule('node:os').tmpdir()}/pan-palette-order-`);
  process.env.HOME = dir;
  process.env.OVERDECK_HOME = `${dir}/.overdeck`;
  return dir;
});

const provider: ConversationEmbeddingProvider = {
  provider: 'openai',
  model: 'text-embedding-3-small',
  enabled: true,
  estimateCost: () => { throw new Error('unused'); },
  embed: async (texts) => ({ embeddings: texts.map(() => new Float32Array(1536).fill(0.1)), model: 'text-embedding-3-small' }),
};

vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  listProjectsSync: () => [],
}));
vi.mock('../../../../lib/memory/fts-db.js', () => ({ runMemoryFtsStatement: async () => [] }));
vi.mock('../../../../lib/config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/config-yaml.js')>()),
  getConversationSearchConfig: () => ({ enabled: true, provider: 'openai', model: 'text-embedding-3-small', apiKeyRef: undefined, dbPath: `${home}/embeddings.db` }),
}));
vi.mock('../../../../lib/conversation-search/embedding-provider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/conversation-search/embedding-provider.js')>()),
  createConversationEmbeddingProvider: () => provider,
}));

import { FIXTURE_CWD, FIXTURE_TS, TRANSCRIPT_FIXTURES, writeTranscript } from '../../../../lib/conversation-search/__tests__/transcript-fixtures.js';
import { getConversationSearchConfig } from '../../../../lib/config-yaml.js';
import { openEmbeddingsDb } from '../../../../lib/database/conversation-embeddings-db.js';
import { indexConversationFile } from '../../../../lib/conversation-search/indexer.js';
import { sessionFilePath } from '../../../../lib/runtimes/storage/claude-code.js';
import { createConversation } from '../../../../lib/overdeck/conversations.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { closeConversationSearchService } from '../../services/conversation-search-service.js';
import { runPaletteSearch } from '../palette.js';

const NEWER = new Date(Date.parse(FIXTURE_TS) + 86_400_000).toISOString();
const NOISY = 4;
const PASSAGES_EACH = 100;

function claudeConversation(name: string, index: number, title: string): { id: string; path: string } {
  const id = `3f2b1a4c-5d6e-4f70-8a91-${String(index).padStart(12, '0')}`;
  createConversation({ name, tmuxSession: `conv-${name}`, cwd: FIXTURE_CWD, harness: 'claude-code', claudeSessionId: id, title, startOrigin: { startedBy: 'operator' } });
  const path = sessionFilePath(FIXTURE_CWD, id);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  return { id, path };
}

beforeAll(async () => {
  const config = getConversationSearchConfig();
  const codex = TRANSCRIPT_FIXTURES['codex-rollout-jsonl'];
  createConversation({ name: 'wanted', tmuxSession: 'conv-wanted', cwd: FIXTURE_CWD, harness: 'codex', title: 'Pricing page', startOrigin: { startedBy: 'operator' } });
  const wanted = writeTranscript('codex-rollout-jsonl', home, 'conv-wanted', codex.user('Show me a mockup of the pricing page') + codex.answer('Here is the plan'));
  await indexConversationFile({ filePath: wanted, config, provider });

  const db = openEmbeddingsDb(config.dbPath, 1536);
  const addPassage = (session: { id: string; path: string }, index: number, text: string, origin: 'injected' | null, ts: string) => {
    const rowid = db.upsertChunk({
      sessionId: session.id, projectId: 'example', parentSessionId: null, role: 'user', ts, origin, byteOffset: index * 100,
      charLength: text.length, text, tokenCount: 10, indexedAt: NEWER,
    });
    db.upsertEmbedding(rowid, new Float32Array(1536).fill(0.1));
    db.setCursor(session.path, 0);
  };
  db.runInTransaction(() => {
    for (let index = 0; index < 12; index += 1) {
      const session = claudeConversation(`archived-${index}`, index, `Mockups and a mockup, round ${index}`);
      addPassage(session, 0, 'A mockup mockup mockup, mockups of mockups', null, FIXTURE_TS);
    }
    for (let noisy = 0; noisy < NOISY; noisy += 1) {
      const session = claudeConversation(`noisy-${noisy}`, 100 + noisy, `Unrelated work ${noisy}`);
      for (let index = 0; index < PASSAGES_EACH; index += 1) addPassage(session, index, `mockup mockup rules, part ${index}`, 'injected', NEWER);
      // The person's own word, long ago.
      if (noisy === 0) addPassage(session, 900, 'One old mockup question', null, '2026-01-02T00:00:00.000Z');
    }
  });
  db.close();
  getOverdeckDatabase().prepare("UPDATE conversations SET archived_at = ?, last_attached_at = ? WHERE name LIKE 'archived-%'").run(Date.now(), Date.now());
  getOverdeckDatabase().prepare("UPDATE conversations SET last_attached_at = NULL, created_at = 1000 WHERE name LIKE 'noisy-%'").run();
}, 60_000);

afterAll(() => {
  closeConversationSearchService();
  closeOverdeckDatabase();
  rmSync(home, { recursive: true, force: true });
});

describe.each(['recent', 'relevance'] as const)('sort=%s', (sort) => {
  const search = async (query: string, limit = 50) => (await runPaletteSearch(query, limit, undefined, sort)).conversations;

  it.each(['mockup', 'mockups'])('%s: the active conversation a person wrote in comes first', async (query) => {
    const hits = await search(query, 15);
    expect(hits[0]).toMatchObject({ conversationId: 'wanted', harness: 'codex', rank: 1 });
    expect(hits.filter((hit) => hit.archived)).toHaveLength(12);
  });

  it('dates an old conversation by the words written in it, not by newer injected text', async () => {
    const hits = await search('mockup');
    expect(hits.find((hit) => hit.conversationId === 'noisy-0')).toMatchObject({ lastMatchAt: '2026-01-02T00:00:00.000Z' });
    expect(hits.slice(-3).map((hit) => hit.conversationId).sort()).toEqual(['noisy-1', 'noisy-2', 'noisy-3']);
  });

  it('puts the conversation whose whole title was typed first, also when it is archived', async () => {
    expect((await search('mockups and a mockup, round 7'))[0]).toMatchObject({ conversationId: 'archived-7', archived: true });
  });
});
