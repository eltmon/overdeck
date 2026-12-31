import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NormalizedConversationSearchConfig } from '../../config-yaml.js';
import type { ConversationEmbeddingProvider } from '../embedding-provider.js';

vi.mock('../../overdeck/conversations-search.js', async () => {
  const actual = await vi.importActual<typeof import('../../overdeck/conversations-search.js')>('../../overdeck/conversations-search.js');
  return { ...actual, openEmbeddingsDb: vi.fn(actual.openEmbeddingsDb) };
});

vi.mock('../embedding-provider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../embedding-provider.js')>()),
  createConversationEmbeddingProvider: vi.fn(),
}));

vi.mock('../../config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config-yaml.js')>();
  return { ...actual, clearConfigCache: vi.fn(actual.clearConfigCache) };
});

import { clearConfigCache } from '../../config-yaml.js';
import { dimensionsForModel, openEmbeddingsDb } from '../../overdeck/conversations-search.js';
import { createConversationEmbeddingProvider } from '../embedding-provider.js';
import {
  closeChunkSearchHandles,
  filterLiveConversationSessionsJob,
  getConversationSearchStatsJob,
  indexConversationFileJob,
  pruneConversationSearchSessionsJob,
  removeConversationSearchFileJob,
  searchConversationBm25Job,
  searchConversationVectorJob,
  upgradeConversationSearchIndexJob,
} from '../chunk-search-jobs.js';
import { indexConversationFile } from '../indexer.js';

const MODEL = 'text-embedding-3-small';
const DIMENSIONS = dimensionsForModel(MODEL);

let tmpDir: string;

function makeVector(): Float32Array {
  const vector = new Float32Array(DIMENSIONS);
  vector[0] = 1;
  return vector;
}

function fakeProvider(): ConversationEmbeddingProvider {
  return {
    provider: 'openai',
    model: MODEL,
    enabled: true,
    estimateCost: vi.fn(),
    embed: vi.fn(async (texts: string[]) => ({ embeddings: texts.map(() => makeVector()), model: MODEL })),
  };
}

function jsonlMessage(text: string, timestamp = '2026-06-02T01:00:00.000Z'): string {
  return `${JSON.stringify({
    type: 'assistant',
    timestamp,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  })}\n`;
}

async function indexSessions(dbPath: string, sessionIds: string[]): Promise<string[]> {
  const projectDir = join(tmpDir, 'projects', 'overdeck');
  mkdirSync(projectDir, { recursive: true });
  const config: NormalizedConversationSearchConfig = { enabled: true, provider: 'openai', model: MODEL, apiKeyRef: undefined, dbPath };
  const db = openEmbeddingsDb(dbPath, DIMENSIONS);
  expect(db.available).toBe(true);
  const provider = fakeProvider();
  const files: string[] = [];
  for (const sessionId of sessionIds) {
    const filePath = join(projectDir, `${sessionId}.jsonl`);
    writeFileSync(filePath, jsonlMessage(`The needle appears in ${sessionId}.`));
    await indexConversationFile({ filePath, config, db, provider, now: () => '2026-06-02T01:01:00.000Z' });
    files.push(filePath);
  }
  db.close();
  vi.mocked(openEmbeddingsDb).mockClear();
  return files;
}

describe('chunk-search jobs', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'pan-chunk-search-jobs-'));
    vi.mocked(openEmbeddingsDb).mockClear();
  });

  afterEach(() => {
    closeChunkSearchHandles();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reuses one handle across BM25 and vector jobs for the same dbPath/model', async () => {
    const dbPath = join(tmpDir, 'embeddings.db');
    await indexSessions(dbPath, ['session-a']);

    const bm25 = searchConversationBm25Job({ dbPath, model: MODEL, matchQuery: 'needle', limit: 5 });
    const vector = searchConversationVectorJob({ dbPath, model: MODEL, embedding: makeVector(), limit: 5 });

    expect(bm25).toMatchObject({ available: true });
    expect(vector).toMatchObject({ available: true });
    expect(bm25.available && bm25.value.map((row) => row.sessionId)).toEqual(['session-a']);
    expect(vector.available && vector.value.state === 'ready' && vector.value.rows.map((row) => row.sessionId)).toEqual(['session-a']);
    expect(openEmbeddingsDb).toHaveBeenCalledTimes(1);
  });

  it('forwards order: recent to searchBm25; omitting order keeps relevance order (PAN-5677)', async () => {
    const dbPath = join(tmpDir, 'embeddings.db');
    const db = openEmbeddingsDb(dbPath, DIMENSIONS);
    expect(db.available).toBe(true);
    const projectDir = join(tmpDir, 'projects', 'overdeck');
    mkdirSync(projectDir, { recursive: true });
    const config: NormalizedConversationSearchConfig = { enabled: true, provider: 'openai', model: MODEL, apiKeyRef: undefined, dbPath };
    const provider = fakeProvider();
    const sessions: Array<[sessionId: string, ts: string, text: string]> = [
      ['session-old', '2026-01-01T00:00:00.000Z', 'needle needle needle strongest match'],
      ['session-new', '2026-06-01T00:00:00.000Z', 'a single needle mention'],
    ];
    for (const [sessionId, ts, text] of sessions) {
      const filePath = join(projectDir, `${sessionId}.jsonl`);
      writeFileSync(filePath, jsonlMessage(text, ts));
      await indexConversationFile({ filePath, config, db, provider, now: () => '2026-06-02T01:01:00.000Z' });
    }
    db.close();
    vi.mocked(openEmbeddingsDb).mockClear();

    const relevance = searchConversationBm25Job({ dbPath, model: MODEL, matchQuery: 'needle', limit: 5 });
    expect(relevance.available && relevance.value[0]?.sessionId).toBe('session-old');

    const recent = searchConversationBm25Job({ dbPath, model: MODEL, matchQuery: 'needle', limit: 5, order: 'recent' });
    expect(recent.available && recent.value[0]?.sessionId).toBe('session-new');
  });

  it('uses the two-stage search when the bit table is ready and returns the prompt leg (PAN-5850)', () => {
    const dbPath = join(tmpDir, 'embeddings.db');
    const db = openEmbeddingsDb(dbPath, DIMENSIONS);
    const prompt = db.upsertChunk({ sessionId: 's', projectId: 'p', role: 'user', origin: 'prompt', byteOffset: 0, charLength: 1, text: 'prompt text', tokenCount: 2, indexedAt: 'now' });
    const reply = db.upsertChunk({ sessionId: 's', projectId: 'p', role: 'assistant', byteOffset: 10, charLength: 1, text: 'reply text', tokenCount: 2, indexedAt: 'now' });
    db.upsertEmbedding(prompt, makeVector(), 'prompt');
    db.upsertEmbedding(reply, makeVector(), null);
    db.close();
    vi.mocked(openEmbeddingsDb).mockClear();

    const result = searchConversationVectorJob({ dbPath, model: MODEL, embedding: makeVector(), limit: 5, promptLimit: 5 });

    expect(result.available && result.value.state).toBe('ready');
    const value = result.available && result.value.state === 'ready' ? result.value : null;
    expect(value?.rows.map((row) => row.rowid).sort()).toEqual([prompt, reply].sort());
    expect(value?.promptRows.map((row) => row.rowid)).toEqual([prompt]);
  });

  it('falls back to the exact scan with an empty prompt leg when dimensions are not a multiple of 8 (PAN-5850)', async () => {
    const actual = await vi.importActual<typeof import('../../overdeck/conversations-search.js')>('../../overdeck/conversations-search.js');
    const dbPath = join(tmpDir, 'twelve.db');
    const twelve = new Float32Array(12);
    twelve[0] = 1;
    const db = actual.openEmbeddingsDb(dbPath, 12);
    const rowid = db.upsertChunk({ sessionId: 's', projectId: 'p', role: 'user', origin: 'prompt', byteOffset: 0, charLength: 1, text: 'twelve', tokenCount: 1, indexedAt: 'now' });
    db.upsertEmbedding(rowid, twelve, 'prompt');
    db.close();
    vi.mocked(openEmbeddingsDb).mockImplementationOnce((path) => actual.openEmbeddingsDb(path, 12));

    const result = searchConversationVectorJob({ dbPath, model: MODEL, embedding: twelve, limit: 5, promptLimit: 5 });

    expect(result).toEqual({
      available: true,
      value: { state: 'ready', rows: [expect.objectContaining({ rowid, text: 'twelve' })], promptRows: [] },
    });
  });

  it('runs each index-upgrade step against a temp DB until done (PAN-5850)', async () => {
    const actual = await vi.importActual<typeof import('../../overdeck/conversations-search.js')>('../../overdeck/conversations-search.js');
    const { openDatabase } = await import('../../database/driver.js');
    const sqliteVec = (await import('node:module')).createRequire(import.meta.url)('sqlite-vec') as { getLoadablePath: () => string };
    const dbPath = join(tmpDir, 'upgrade.db');
    const seed = actual.openEmbeddingsDb(dbPath, DIMENSIONS);
    const vector = makeVector();
    for (let i = 0; i < 5; i += 1) {
      const rowid = seed.upsertChunk({ sessionId: 's', projectId: 'p', role: 'user', byteOffset: i * 100, charLength: 1, text: i === 0 ? '<system-reminder>x' : `typed ${i}`, tokenCount: 2, indexedAt: 'now' });
      seed.upsertEmbedding(rowid, vector, null);
    }
    seed.setCursor('/x/s.jsonl', 500);
    seed.close();
    // Turn the fresh v3 DB back into one awaiting its upgrade.
    const raw = openDatabase(dbPath, { allowExtension: true });
    raw.loadExtension(sqliteVec.getLoadablePath());
    try {
      raw.exec(`
        UPDATE chunks SET origin = NULL;
        DELETE FROM chunks_vec_bit;
        DELETE FROM chunk_vec_i8;
        UPDATE file_cursors SET upgrade_version = 0;
        UPDATE db_config SET value = '5' WHERE key IN ('upgrade_v3_origin_until', 'upgrade_v3_bit_until');
        UPDATE db_config SET value = '0' WHERE key IN ('upgrade_v3_origin_cursor', 'upgrade_v3_bit_cursor');
      `);
    } finally {
      raw.close();
    }
    const ref = { dbPath, model: MODEL };

    for (const step of ['origin', 'bit'] as const) {
      let result = upgradeConversationSearchIndexJob({ ...ref, step });
      for (let i = 0; i < 10 && result.available && !result.value.done; i += 1) result = upgradeConversationSearchIndexJob({ ...ref, step });
      expect(result).toMatchObject({ available: true, value: { done: true } });
    }
    expect(upgradeConversationSearchIndexJob({ ...ref, step: 'list-files' })).toEqual({
      available: true,
      value: { done: true, processed: 0, files: ['/x/s.jsonl'] },
    });

    const purged = upgradeConversationSearchIndexJob({ ...ref, step: 'purge-file', filePath: '/x/s.jsonl', sessionId: 's', ranges: [[100, 300]] });

    expect(purged).toEqual({ available: true, value: { done: true, processed: 2 } });
    expect(upgradeConversationSearchIndexJob({ ...ref, step: 'list-files' })).toMatchObject({ value: { files: [] } });
    const vectorResult = searchConversationVectorJob({ ...ref, embedding: vector, limit: 10, promptLimit: 10 });
    const value = vectorResult.available && vectorResult.value.state === 'ready' ? vectorResult.value : null;
    expect(value?.rows.map((row) => row.byteOffset).sort((a, b) => a - b)).toEqual([0, 300, 400]);
    expect(value?.promptRows.map((row) => row.byteOffset).sort((a, b) => a - b)).toEqual([300, 400]);
  });

  it('returns available:false with the reason when the DB cannot open', () => {
    const blocker = join(tmpDir, 'not-a-dir');
    writeFileSync(blocker, 'regular file');
    const dbPath = join(blocker, 'nested', 'embeddings.db');

    const first = searchConversationBm25Job({ dbPath, model: MODEL, matchQuery: 'needle', limit: 5 });
    const second = searchConversationBm25Job({ dbPath, model: MODEL, matchQuery: 'needle', limit: 5 });

    expect(first.available).toBe(false);
    expect(!first.available && first.reason.length).toBeGreaterThan(0);
    expect(second.available).toBe(false);
    // Nothing cached: the second job retried the open.
    expect(openEmbeddingsDb).toHaveBeenCalledTimes(2);
  });

  it('getConversationSearchStatsJob opens the DB once across repeated calls and returns the chunk count', async () => {
    const dbPath = join(tmpDir, 'embeddings.db');
    await indexSessions(dbPath, ['session-a']);
    const writer = openEmbeddingsDb(dbPath, DIMENSIONS);
    vi.mocked(openEmbeddingsDb).mockClear();
    try {
      const first = getConversationSearchStatsJob({ dbPath, model: MODEL });
      expect(first).toMatchObject({ available: true, unavailableReason: undefined, chunkCount: 1, indexedFileCount: 1 });

      writer.upsertChunk({ sessionId: 'session-b', projectId: 'overdeck', role: 'user', ts: null, byteOffset: 0, charLength: 4, text: 'more', tokenCount: 1, indexedAt: '2026-06-02T02:00:00.000Z' });
      expect(getConversationSearchStatsJob({ dbPath, model: MODEL }).chunkCount).toBe(2);

      writer.deleteSession('session-a');
      expect(getConversationSearchStatsJob({ dbPath, model: MODEL }).chunkCount).toBe(1);
      expect(openEmbeddingsDb).toHaveBeenCalledTimes(1);
    } finally {
      writer.close();
    }
  });

  it('getConversationSearchStatsJob returns available:false with the reason when the DB cannot open', () => {
    const blocker = join(tmpDir, 'not-a-dir');
    writeFileSync(blocker, 'regular file');
    const dbPath = join(blocker, 'nested', 'embeddings.db');

    const stats = getConversationSearchStatsJob({ dbPath, model: MODEL });

    expect(stats).toMatchObject({ available: false, chunkCount: 0, indexedFileCount: 0, lastIndexedAt: null });
    expect(!stats.available && stats.unavailableReason.length).toBeGreaterThan(0);
  });

  describe('conversation-index jobs (PAN-6437)', () => {
    function jobConfig(dbPath: string): NormalizedConversationSearchConfig {
      return { enabled: true, provider: 'openai', model: MODEL, apiKeyRef: undefined, dbPath };
    }

    function transcript(sessionId: string, text: string): string {
      const projectDir = join(tmpDir, 'projects', 'overdeck');
      mkdirSync(projectDir, { recursive: true });
      const filePath = join(projectDir, `${sessionId}.jsonl`);
      writeFileSync(filePath, jsonlMessage(text));
      return filePath;
    }

    function rawChunkSessions(dbPath: string): string[] {
      const db = openEmbeddingsDb(dbPath, DIMENSIONS);
      try {
        return db.searchBm25('indexed', 20).map((row) => row.sessionId).sort();
      } finally {
        db.close();
      }
    }

    beforeEach(() => {
      vi.mocked(createConversationEmbeddingProvider).mockReset();
      vi.mocked(createConversationEmbeddingProvider).mockImplementation(() => fakeProvider());
      vi.mocked(clearConfigCache).mockClear();
    });

    it('indexConversationFileJob indexes transcripts into a temp DB through one cached handle and provider', async () => {
      const dbPath = join(tmpDir, 'embeddings.db');
      const first = transcript('session-one', 'First indexed transcript.');
      const second = transcript('session-two', 'Second indexed transcript.');

      const results = [
        await indexConversationFileJob({ filePath: first, config: jobConfig(dbPath) }),
        await indexConversationFileJob({ filePath: second, config: jobConfig(dbPath) }),
      ];

      expect(results.map((result) => [result.filesIndexed, result.chunksIndexed, result.disabled])).toEqual([[1, 1, false], [1, 1, false]]);
      expect(openEmbeddingsDb).toHaveBeenCalledTimes(1);
      expect(createConversationEmbeddingProvider).toHaveBeenCalledTimes(1);
      closeChunkSearchHandles();
      expect(rawChunkSessions(dbPath)).toEqual(['session-one', 'session-two']);
    });

    it('rebuilds the cached provider when providerGeneration changes and reuses it within one generation (PAN-6461)', async () => {
      const dbPath = join(tmpDir, 'embeddings.db');
      const first = transcript('session-gen-one', 'First generation transcript.');
      const second = transcript('session-gen-two', 'Second generation transcript.');
      const third = transcript('session-gen-three', 'Third generation transcript.');

      await indexConversationFileJob({ filePath: first, config: jobConfig(dbPath), providerGeneration: 1 });
      await indexConversationFileJob({ filePath: second, config: jobConfig(dbPath), providerGeneration: 1 });
      expect(createConversationEmbeddingProvider).toHaveBeenCalledTimes(1);
      expect(clearConfigCache).toHaveBeenCalledTimes(1);

      await indexConversationFileJob({ filePath: third, config: jobConfig(dbPath), providerGeneration: 2 });
      expect(createConversationEmbeddingProvider).toHaveBeenCalledTimes(2);
      expect(clearConfigCache).toHaveBeenCalledTimes(2);
    });

    it('indexConversationFileJob reports disabled with the reason when the DB cannot open', async () => {
      const blocker = join(tmpDir, 'not-a-dir');
      writeFileSync(blocker, 'regular file');
      const filePath = transcript('session-blocked', 'Never indexed.');

      const result = await indexConversationFileJob({ filePath, config: jobConfig(join(blocker, 'nested', 'embeddings.db')) });

      expect(result).toMatchObject({ filesScanned: 1, filesIndexed: 0, disabled: true });
      expect(result.unavailableReason?.length).toBeGreaterThan(0);
    });

    it('removeConversationSearchFileJob drops the cursor and the session chunks', async () => {
      const dbPath = join(tmpDir, 'embeddings.db');
      const gone = transcript('session-gone', 'Removed indexed transcript.');
      const kept = transcript('session-kept', 'Kept indexed transcript.');
      await indexConversationFileJob({ filePath: gone, config: jobConfig(dbPath) });
      await indexConversationFileJob({ filePath: kept, config: jobConfig(dbPath) });

      removeConversationSearchFileJob({ filePath: gone, config: jobConfig(dbPath) });
      closeChunkSearchHandles();

      expect(rawChunkSessions(dbPath)).toEqual(['session-kept']);
      const db = openEmbeddingsDb(dbPath, DIMENSIONS);
      try {
        expect(db.listFileCursors()).toEqual([kept]);
      } finally {
        db.close();
      }
    });

    it('pruneConversationSearchSessionsJob prunes a cursor whose file no longer exists and names the files without one', async () => {
      const dbPath = join(tmpDir, 'embeddings.db');
      const gone = transcript('session-deleted', 'Deleted indexed transcript.');
      const kept = transcript('session-live', 'Live indexed transcript.');
      const unread = transcript('session-unread', 'Not indexed yet.');
      const empty = transcript('session-empty', '');
      writeFileSync(empty, '');
      await indexConversationFileJob({ filePath: gone, config: jobConfig(dbPath) });
      await indexConversationFileJob({ filePath: kept, config: jobConfig(dbPath) });
      rmSync(gone);

      const pruned = await pruneConversationSearchSessionsJob({ dbPath, model: MODEL, files: [kept, unread, empty] });

      expect(pruned).toEqual({ available: true, value: { pruned: 1, withoutCursor: [unread] } });
      closeChunkSearchHandles();
      expect(rawChunkSessions(dbPath)).toEqual(['session-live']);
    });
  });

  it('filterLiveConversationSessionsJob drops sessions whose transcript is gone', async () => {
    const dbPath = join(tmpDir, 'embeddings.db');
    const [fileA, goneFile, fileC] = await indexSessions(dbPath, ['session-a', 'session-gone', 'session-c']);
    rmSync(goneFile!);

    const result = await filterLiveConversationSessionsJob({
      dbPath,
      model: MODEL,
      sessionIds: ['session-c', 'session-gone', 'session-a', 'session-c', 'session-unknown'],
    });

    expect(result).toEqual({
      available: true,
      value: [{ sessionId: 'session-c', filePath: fileC }, { sessionId: 'session-a', filePath: fileA }],
    });
  });

  it('closeChunkSearchHandles closes the cached handle', async () => {
    const dbPath = join(tmpDir, 'embeddings.db');
    await indexSessions(dbPath, ['session-a']);

    searchConversationBm25Job({ dbPath, model: MODEL, matchQuery: 'needle', limit: 5 });
    closeChunkSearchHandles();
    const after = searchConversationBm25Job({ dbPath, model: MODEL, matchQuery: 'needle', limit: 5 });

    expect(after).toMatchObject({ available: true });
    expect(openEmbeddingsDb).toHaveBeenCalledTimes(2);
  });
});
