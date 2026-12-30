import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  estimateFullReindexConversationSearchCost,
  fullReindexConversationSearch,
  indexConversationFile,
  indexConversationSearch,
  runConversationSweep,
  scanConversationFileForUpgrade,
  type ConversationIndexResult,
} from '../indexer.js';
import { openEmbeddingsDb } from '../../database/conversation-embeddings-db.js';
import type { ChunkInsert, EmbeddingsDbHandle } from '../../database/conversation-embeddings-db.js';
import type { ConversationEmbeddingProvider } from '../embedding-provider.js';
import type { NormalizedConversationSearchConfig } from '../../config-yaml.js';
import { encodeClaudeProjectDir } from '../../runtimes/storage/claude-code.js';
import { removeConversationSearchFileJob, closeChunkSearchHandles } from '../chunk-search-jobs.js';
import { parentSessionIdFromPath, sessionIdFromPath } from '../transcript-paths.js';
import { FIXTURE_CWD, FIXTURE_TS, jsonl, TRANSCRIPT_FIXTURES, TRANSCRIPT_KINDS, writeTranscript } from './transcript-fixtures.js';

let tmpDir: string | undefined;

function makeTmpDir(): string {
  tmpDir = mkdtempSync(join(tmpdir(), 'pan-indexer-'));
  return tmpDir;
}

function line(entry: unknown): string {
  return `${JSON.stringify(entry)}\n`;
}

function message(role: string, text: string): unknown {
  return { type: role, timestamp: '2026-06-02T01:00:00.000Z', message: { role, content: [{ type: 'text', text }] } };
}

function config(overrides: Partial<NormalizedConversationSearchConfig> = {}): NormalizedConversationSearchConfig {
  return { enabled: true, provider: 'openai', model: 'text-embedding-3-small', apiKeyRef: undefined, dbPath: '/tmp/embeddings.db', ...overrides };
}

function fakeDb(): EmbeddingsDbHandle & { chunks: ChunkInsert[]; cursors: Map<string, number> } {
  const cursors = new Map<string, number>();
  const chunks: ChunkInsert[] = [];
  return {
    available: true,
    dimensions: 2,
    chunks,
    cursors,
    getChunkText: (sessionId, byteOffset) => chunks.find((chunk) => chunk.sessionId === sessionId && chunk.byteOffset === byteOffset)?.text ?? null,
    upsertChunk(chunk) {
      const existing = chunks.findIndex((row) => row.sessionId === chunk.sessionId && row.byteOffset === chunk.byteOffset);
      if (existing >= 0) chunks[existing] = chunk;
      else chunks.push(chunk);
      return existing >= 0 ? existing + 1 : chunks.length;
    },
    upsertEmbedding: vi.fn(),
    getCursor: (filePath) => cursors.get(filePath) ?? 0,
    setCursor: (filePath, byteOffset) => { cursors.set(filePath, byteOffset); },
    searchBm25: vi.fn(),
    searchVector: vi.fn(),
    getStats: vi.fn(() => ({ chunkCount: chunks.length, indexedFileCount: cursors.size, lastIndexedAt: null })),
    deleteSession: vi.fn((sessionId: string) => {
      for (let i = chunks.length - 1; i >= 0; i -= 1) {
        if (chunks[i]!.sessionId === sessionId) chunks.splice(i, 1);
      }
    }),
    listFileCursors: vi.fn(() => [...cursors.keys()]),
    deleteCursor: vi.fn((filePath: string) => { cursors.delete(filePath); }),
    runInTransaction: <T>(fn: () => T): T => fn(),
    close: vi.fn(),
  };
}

function fakeProvider(): ConversationEmbeddingProvider {
  return {
    provider: 'openai',
    model: 'text-embedding-3-small',
    enabled: true,
    estimateCost: vi.fn(),
    embed: vi.fn(async (texts: string[]) => ({ embeddings: texts.map(() => new Float32Array([0.1, 0.2])), model: 'text-embedding-3-small' })),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  if (tmpDir) {
    rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  }
});

describe('conversation search indexer', () => {
  it('chunks, embeds, upserts, and advances the file cursor', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'session-a.jsonl');
    writeFileSync(filePath, line(message('user', 'hello indexer')) + line(message('assistant', 'indexed reply')));
    const db = fakeDb();
    const provider = fakeProvider();

    const result = await indexConversationFile({ filePath, config: config(), db, provider, now: () => '2026-06-02T01:00:00.000Z' });

    expect(result).toMatchObject({ filesScanned: 1, filesIndexed: 1, chunksIndexed: 2, disabled: false });
    expect(provider.embed).toHaveBeenCalledWith(['hello indexer', 'indexed reply']);
    expect(db.chunks.map((chunk) => chunk.text)).toEqual(['hello indexer', 'indexed reply']);
    expect(db.getCursor(filePath)).toBeGreaterThan(0);
  });

  it('indexes only bytes after the stored cursor on append', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'session-b.jsonl');
    const first = line(message('user', 'first'));
    writeFileSync(filePath, first);
    const db = fakeDb();
    const provider = fakeProvider();

    await indexConversationFile({ filePath, config: config(), db, provider });
    appendFileSync(filePath, line(message('assistant', 'second')));

    const result = await indexConversationFile({ filePath, config: config(), db, provider });

    expect(result.chunksIndexed).toBe(1);
    expect(db.chunks.map((chunk) => chunk.text)).toEqual(['first', 'second']);
  });

  it('prunes chunks and cursors for sessions whose JSONL was deleted', async () => {
    const dir = makeTmpDir();
    const gonePath = join(dir, 'session-gone.jsonl');
    const keptPath = join(dir, 'session-kept.jsonl');
    writeFileSync(gonePath, line(message('user', 'soon deleted')));
    writeFileSync(keptPath, line(message('user', 'still here')));
    const db = fakeDb();
    const provider = fakeProvider();

    await indexConversationSearch({ config: config(), roots: [dir], db, provider });
    expect(db.chunks.map((chunk) => chunk.sessionId).sort()).toEqual(['session-gone', 'session-kept']);

    rmSync(gonePath);
    const result = await indexConversationSearch({ config: config(), roots: [dir], db, provider });

    expect(result.sessionsPruned).toBe(1);
    expect(db.deleteSession).toHaveBeenCalledWith('session-gone');
    expect(db.chunks.map((chunk) => chunk.sessionId)).toEqual(['session-kept']);
    expect(db.cursors.has(gonePath)).toBe(false);
    expect(db.cursors.has(keptPath)).toBe(true);
  });

  it('reports currentPath as the absolute file path on each per-file progress call, and neither field on completion (PAN-5930)', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'session-c.jsonl');
    writeFileSync(filePath, line(message('user', 'hello')));
    const db = fakeDb();
    const provider = fakeProvider();
    const onProgress = vi.fn();

    await indexConversationSearch({ config: config(), roots: [dir], db, provider, onProgress });

    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ currentFile: 'session-c.jsonl', currentPath: filePath }),
    );
    const completionCall = onProgress.mock.calls.at(-1)![0];
    expect(completionCall.currentFile).toBeUndefined();
    expect(completionCall.currentPath).toBeUndefined();
  });

  it('records the parent session id on subagent chunks (PAN-3982)', async () => {
    const dir = makeTmpDir();
    const parent = '3f2b1a4c-5d6e-4f70-8a91-b2c3d4e5f607';
    const projectDir = join(dir, 'projects', 'enc');
    mkdirSync(join(projectDir, parent, 'subagents'), { recursive: true });
    writeFileSync(join(projectDir, `${parent}.jsonl`), line(message('user', 'parent text')));
    writeFileSync(join(projectDir, parent, 'subagents', 'agent-abc123.jsonl'), line(message('user', 'subagent text')));
    const db = fakeDb();

    await indexConversationSearch({ config: config(), roots: [dir], db, provider: fakeProvider() });

    const byText = Object.fromEntries(db.chunks.map((chunk) => [chunk.text, chunk]));
    expect(byText['subagent text']).toMatchObject({ sessionId: 'agent-abc123', parentSessionId: parent });
    expect(byText['parent text']).toMatchObject({ sessionId: parent, parentSessionId: null });
  });

  it('never indexes background AI utility transcripts, and prunes ones already indexed', async () => {
    const dir = makeTmpDir();
    const overdeckHome = join(dir, 'overdeck-home');
    vi.stubEnv('OVERDECK_HOME', overdeckHome);
    const projects = join(dir, 'projects');
    const backgroundDir = join(projects, encodeClaudeProjectDir(join(overdeckHome, 'tmp', 'background-ai')));
    const realDir = join(projects, '-home-user-project');
    mkdirSync(backgroundDir, { recursive: true });
    mkdirSync(realDir, { recursive: true });
    const backgroundPath = join(backgroundDir, 'session-bg.jsonl');
    writeFileSync(backgroundPath, line(message('assistant', 'a generated conversation title')));
    writeFileSync(join(realDir, 'session-real.jsonl'), line(message('user', 'a real conversation')));
    const db = fakeDb();
    const provider = fakeProvider();

    // Seed the index as if the transcript had been indexed before the exclusion existed.
    db.upsertChunk({
      sessionId: 'session-bg',
      projectId: 'background',
      role: 'assistant',
      byteOffset: 0,
      charLength: 5,
      text: 'stale',
      tokenCount: 1,
      indexedAt: '2026-06-02T01:00:00.000Z',
    });
    db.setCursor(backgroundPath, 10);

    const result = await indexConversationSearch({ config: config(), roots: [projects], db, provider });

    expect(db.chunks.map((chunk) => chunk.sessionId)).toEqual(['session-real']);
    expect(db.cursors.has(backgroundPath)).toBe(false);
    expect(result.sessionsPruned).toBe(1);

    // The file watcher indexes new transcripts one at a time, bypassing the sweep.
    const direct = await indexConversationFile({ filePath: backgroundPath, config: config(), db, provider });
    expect(direct.chunksIndexed).toBe(0);
    expect(db.chunks.map((chunk) => chunk.sessionId)).toEqual(['session-real']);
  });

  it('skips a transcript deleted before indexing instead of reporting an error (PAN-3915)', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'session-gone.jsonl');
    writeFileSync(filePath, line(message('user', 'short-lived')));
    rmSync(filePath);
    const provider = fakeProvider();

    const result = await indexConversationFile({ filePath, config: config(), db: fakeDb(), provider });

    expect(result.errors).toEqual([]);
    expect(result.chunksSkipped).toBe(1);
    expect(provider.embed).not.toHaveBeenCalled();
  });

  it('skips a transcript older than modifiedSince from its stat, before the cursor lookup (PAN-3915)', async () => {
    const root = makeTmpDir();
    const projectDir = join(root, '-home-user-project');
    mkdirSync(projectDir);
    const oldFile = join(projectDir, '11111111-1111-4111-8111-111111111111.jsonl');
    const newFile = join(projectDir, '22222222-2222-4222-8222-222222222222.jsonl');
    writeFileSync(oldFile, line(message('user', 'old transcript')));
    writeFileSync(newFile, line(message('user', 'new transcript')));
    const since = Date.now() - 60_000;
    utimesSync(oldFile, new Date(since - 1), new Date(since - 1));
    const db = fakeDb();
    const getCursor = vi.spyOn(db, 'getCursor');

    const result = await indexConversationSearch({ config: config(), db, provider: fakeProvider(), roots: [root], modifiedSince: since });

    expect(result.errors).toEqual([]);
    expect(result.chunksSkipped).toBe(1);
    expect(db.chunks.map((chunk) => chunk.text).join('\n')).toContain('new transcript');
    expect(db.chunks.map((chunk) => chunk.text).join('\n')).not.toContain('old transcript');
    expect(getCursor).not.toHaveBeenCalledWith(oldFile);
  });

  it('no-ops when conversation search is disabled', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'session-c.jsonl');
    writeFileSync(filePath, line(message('user', 'disabled')));
    const provider = fakeProvider();

    const result = await indexConversationFile({ filePath, config: config({ enabled: false }), db: fakeDb(), provider });

    expect(result.disabled).toBe(true);
    expect(provider.embed).not.toHaveBeenCalled();
  });

  it('full reindex no-ops without touching cursors when conversation search is disabled', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'session-disabled-full.jsonl');
    writeFileSync(filePath, line(message('user', 'disabled full')));
    const db = fakeDb();
    const provider = fakeProvider();

    const result = await fullReindexConversationSearch({ config: config({ enabled: false }), roots: [dir], db, provider });

    expect(result.disabled).toBe(true);
    expect(db.cursors.size).toBe(0);
    expect(provider.embed).not.toHaveBeenCalled();
  });

  it('does not advance the cursor past a trailing partial JSONL line', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'session-partial.jsonl');
    const complete = line(message('user', 'complete before partial'));
    writeFileSync(filePath, `${complete}{"type":"assistant"`);
    const db = fakeDb();
    const provider = fakeProvider();

    await indexConversationFile({ filePath, config: config(), db, provider });

    expect(db.getCursor(filePath)).toBe(Buffer.byteLength(complete, 'utf8'));
    appendFileSync(filePath, `,"timestamp":"2026-06-02T01:00:00.000Z","message":{"role":"assistant","content":[{"type":"text","text":"completed later"}]}}\n`);
    const result = await indexConversationFile({ filePath, config: config(), db, provider });

    expect(result.chunksIndexed).toBe(1);
    expect(db.chunks.map((chunk) => chunk.text)).toEqual(['complete before partial', 'completed later']);
  });

  it('embeds and persists large appends in bounded batches', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'session-batches.jsonl');
    writeFileSync(filePath, [0, 1, 2].map((i) => line(message('user', `batch ${i}`))).join(''));
    const db = fakeDb();
    const provider = fakeProvider();

    const result = await indexConversationFile({ filePath, config: config(), db, provider, batchSize: 2 });

    expect(result.chunksIndexed).toBe(3);
    expect(provider.embed).toHaveBeenCalledTimes(2);
    expect(provider.embed).toHaveBeenNthCalledWith(1, ['batch 0', 'batch 1']);
    expect(provider.embed).toHaveBeenNthCalledWith(2, ['batch 2']);
    expect(db.getCursor(filePath)).toBe(Buffer.byteLength(readFileSync(filePath), 'utf8'));
  });

  describe('batch transactions (PAN-6437)', () => {
    /** Wraps a fake so every write records whether it ran inside runInTransaction. */
    function trackTransactions(db: ReturnType<typeof fakeDb>) {
      let depth = 0;
      const outside: string[] = [];
      const transactions = vi.fn(<T>(fn: () => T): T => {
        depth += 1;
        try { return fn(); } finally { depth -= 1; }
      });
      const upsertChunk = db.upsertChunk.bind(db);
      const setCursor = db.setCursor.bind(db);
      const upsertEmbedding = db.upsertEmbedding;
      db.runInTransaction = transactions;
      db.upsertChunk = (chunk) => { if (depth === 0) outside.push('upsertChunk'); return upsertChunk(chunk); };
      db.upsertEmbedding = (...args) => { if (depth === 0) outside.push('upsertEmbedding'); return upsertEmbedding(...args); };
      db.setCursor = (filePath, offset) => { if (depth === 0) outside.push(`setCursor:${offset}`); setCursor(filePath, offset); };
      return { transactions, outside };
    }

    it('commits one embed batch (chunks, embeddings, cursor) inside a single runInTransaction call', async () => {
      const dir = makeTmpDir();
      const filePath = join(dir, 'session-tx.jsonl');
      writeFileSync(filePath, Array.from({ length: 64 }, (_, i) => line(message('user', `tx chunk ${i}`))).join(''));
      const db = fakeDb();
      const { transactions, outside } = trackTransactions(db);

      const result = await indexConversationFile({ filePath, config: config(), db, provider: fakeProvider() });

      expect(result.chunksIndexed).toBe(64);
      expect(result.errors).toEqual([]);
      expect(transactions).toHaveBeenCalledTimes(1);
      // Every chunk and embedding write of the batch, and the batch cursor, ran inside it;
      // only the end-of-file cursor commit after all batches runs on its own.
      expect(outside).toEqual([`setCursor:${Buffer.byteLength(readFileSync(filePath))}`]);
    });

    it('does not advance the cursor when a write in the batch throws', async () => {
      const dir = makeTmpDir();
      const filePath = join(dir, 'session-tx-fail.jsonl');
      writeFileSync(filePath, Array.from({ length: 5 }, (_, i) => line(message('user', `failing chunk ${i}`))).join(''));
      const db = openEmbeddingsDb(join(dir, 'embeddings.db'), 2);
      try {
        expect(db.available).toBe(true);
        const upsertEmbedding = db.upsertEmbedding.bind(db);
        let calls = 0;
        db.upsertEmbedding = (...args) => {
          calls += 1;
          if (calls === 3) throw new Error('embedding write failed');
          upsertEmbedding(...args);
        };

        const result = await indexConversationFile({ filePath, config: config(), db, provider: fakeProvider() });

        expect(result.errors).toEqual([{ filePath, message: 'embedding write failed' }]);
        expect(db.getCursor(filePath)).toBe(0);
        expect(db.getStats().chunkCount).toBe(0);
        expect(db.searchBm25('failing', 10)).toEqual([]);
      } finally {
        db.close();
      }
    });

    it('fullReindexConversationSearch resets every cursor inside one runInTransaction call', async () => {
      const dir = makeTmpDir();
      const files = [0, 1, 2, 3, 4].map((i) => join(dir, `session-reset-${i}.jsonl`));
      for (const filePath of files) writeFileSync(filePath, line(message('user', 'reset me')));
      const db = fakeDb();
      for (const filePath of files) db.cursors.set(filePath, 999);
      const resets: Array<{ filePath: string; transaction: number }> = [];
      let current = 0;
      let started = 0;
      const setCursor = db.setCursor.bind(db);
      db.setCursor = (filePath, offset) => {
        if (offset === 0) resets.push({ filePath, transaction: current });
        setCursor(filePath, offset);
      };
      const transactions = vi.fn(<T>(fn: () => T): T => {
        started += 1;
        current = started;
        try { return fn(); } finally { current = 0; }
      });
      db.runInTransaction = transactions;
      // Embedding fails, so no batch transaction follows the reset.
      const provider = { ...fakeProvider(), embed: vi.fn(async () => { throw new Error('stop after reset'); }) };

      await fullReindexConversationSearch({ config: config(), roots: [dir], db, provider });

      expect(transactions).toHaveBeenCalledTimes(1);
      expect(resets.map((reset) => reset.transaction)).toEqual([1, 1, 1, 1, 1]);
      expect(new Set(resets.map((reset) => reset.filePath))).toEqual(new Set(files));
    });
  });

  describe('runConversationSweep (PAN-6437)', () => {
    function fileResult(overrides: Partial<ConversationIndexResult> = {}): ConversationIndexResult {
      return { filesScanned: 1, filesIndexed: 1, chunksIndexed: 2, chunksSkipped: 0, sessionsPruned: 0, errors: [], disabled: false, ...overrides };
    }

    it('returns disabled with the reason and never indexes when prune reports the DB unavailable', async () => {
      const indexFile = vi.fn(async () => fileResult());

      const result = await runConversationSweep({
        files: ['/a.jsonl', '/b.jsonl'],
        runners: { prune: async () => ({ unavailableReason: 'locked' }), indexFile },
      });

      expect(result).toMatchObject({ filesScanned: 2, disabled: true, unavailableReason: 'locked' });
      expect(indexFile).not.toHaveBeenCalled();
    });

    it('returns the prune runner count as sessionsPruned', async () => {
      const result = await runConversationSweep({
        files: ['/a.jsonl'],
        runners: { prune: async () => ({ pruned: 2 }), indexFile: async () => fileResult() },
      });

      expect(result).toMatchObject({ filesScanned: 1, filesIndexed: 1, chunksIndexed: 2, sessionsPruned: 2, disabled: false });
    });

    it('reports progress per file and stops on a disabled file result', async () => {
      const progress: Array<{ filesIndexed: number; currentPath?: string }> = [];
      const indexFile = vi.fn(async (filePath: string) => (filePath === '/b.jsonl'
        ? fileResult({ filesIndexed: 0, chunksIndexed: 0, disabled: true, unavailableReason: 'provider gone' })
        : fileResult()));

      const result = await runConversationSweep({
        files: ['/a.jsonl', '/b.jsonl', '/c.jsonl'],
        onProgress: (update) => progress.push({ filesIndexed: update.filesIndexed, currentPath: update.currentPath }),
        runners: { prune: async () => ({ pruned: 0 }), indexFile },
      });

      expect(result).toMatchObject({ disabled: true, unavailableReason: 'provider gone', filesIndexed: 1, chunksIndexed: 2 });
      expect(indexFile.mock.calls.map(([filePath]) => filePath)).toEqual(['/a.jsonl', '/b.jsonl']);
      expect(progress).toEqual([{ filesIndexed: 0, currentPath: '/a.jsonl' }, { filesIndexed: 1, currentPath: '/b.jsonl' }]);
    });

    it('accumulates file results and ends with one progress call without a current file', async () => {
      const progress: Array<{ filesIndexed: number; chunksIndexed: number; currentFile?: string }> = [];

      const result = await runConversationSweep({
        files: ['/a.jsonl', '/b.jsonl'],
        onProgress: (update) => progress.push({ filesIndexed: update.filesIndexed, chunksIndexed: update.chunksIndexed, currentFile: update.currentFile }),
        runners: {
          prune: async () => ({ pruned: 0 }),
          indexFile: async (filePath) => fileResult({ chunksSkipped: 1, errors: [{ filePath, message: 'bad line' }] }),
        },
      });

      expect(result).toMatchObject({ filesScanned: 2, filesIndexed: 2, chunksIndexed: 4, chunksSkipped: 2, disabled: false });
      expect(result.errors).toEqual([{ filePath: '/a.jsonl', message: 'bad line' }, { filePath: '/b.jsonl', message: 'bad line' }]);
      expect(progress.at(-1)).toEqual({ filesIndexed: 2, chunksIndexed: 4, currentFile: undefined });
    });
  });

  it('estimates full reindex cost without embedding chunks', async () => {
    const dir = makeTmpDir();
    const projectDir = join(dir, 'projects', 'overdeck');
    const filePath = join(projectDir, 'session-d.jsonl');
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(filePath, line(message('assistant', 'cost estimate text')));
    const provider = fakeProvider();
    vi.mocked(provider.estimateCost).mockReturnValue({
      provider: 'openai',
      model: 'text-embedding-3-small',
      tokenCount: 4,
      pricePerMillionTokens: 0.02,
      estimatedUsd: 0.00000008,
    });

    const estimate = await estimateFullReindexConversationSearchCost({ config: config(), roots: [join(dir, 'projects')], provider });

    expect(provider.embed).not.toHaveBeenCalled();
    expect(provider.estimateCost).toHaveBeenCalledWith(['cost estimate text']);
    expect(estimate).toMatchObject({ filesScanned: 1, chunksEstimated: 1, disabled: false, estimatedUsd: 0.00000008 });
  });
});

describe('parentSessionIdFromPath', () => {
  const parent = '3f2b1a4c-5d6e-4f70-8a91-b2c3d4e5f607';

  it('returns the parent uuid only for <uuid>/subagents/agent-*.jsonl', () => {
    expect(parentSessionIdFromPath(`/h/.claude/projects/enc/${parent}/subagents/agent-abc.jsonl`)).toBe(parent);
    expect(parentSessionIdFromPath(`/h/.claude/projects/enc/${parent}.jsonl`)).toBeNull();
    expect(parentSessionIdFromPath('/h/.claude/projects/enc/not-a-uuid/subagents/agent-abc.jsonl')).toBeNull();
    expect(parentSessionIdFromPath(`C:\\h\\.claude\\projects\\enc\\${parent}\\subagents\\agent-abc.jsonl`)).toBe(parent);
  });
});

describe('scanConversationFileForUpgrade (PAN-5850)', () => {
  const queuedLine = line({
    type: 'attachment',
    timestamp: '2026-12-02T00:25:28.953Z',
    attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: 'Starting new sessions takes a SUPER long time' },
  });
  const blobLine = line({ type: 'api-request-blob', message: { role: 'user', content: [{ type: 'text', text: 'The user sent a new message while you were working' }] } });
  const promptLine = line(message('user', 'typed prompt'));

  it('returns the blob line range, indexes the queued message, and leaves the cursor alone', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'session-upgrade.jsonl');
    writeFileSync(filePath, queuedLine + promptLine + blobLine);
    const size = Buffer.byteLength(queuedLine + promptLine + blobLine);
    const db = fakeDb();
    db.setCursor(filePath, size);
    const provider = fakeProvider();

    const result = await scanConversationFileForUpgrade({ filePath, config: config(), db, provider, now: () => '2026-12-02T01:00:00.000Z' });

    const blobStart = Buffer.byteLength(queuedLine + promptLine);
    expect(result).toEqual({ blobRanges: [[blobStart, size]], queuedChunksIndexed: 1 });
    expect(db.chunks).toEqual([expect.objectContaining({
      role: 'user',
      ts: '2026-12-02T00:25:28.953Z',
      origin: 'prompt',
      text: 'Starting new sessions takes a SUPER long time',
    })]);
    expect(db.upsertEmbedding).toHaveBeenCalledWith(1, expect.any(Float32Array), 'prompt');
    expect(provider.embed).toHaveBeenCalledWith(['Starting new sessions takes a SUPER long time']);
    expect(db.getCursor(filePath)).toBe(size);
  });

  it('reads nothing past the cursor', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'session-partial-upgrade.jsonl');
    writeFileSync(filePath, promptLine + blobLine + queuedLine);
    const db = fakeDb();
    db.setCursor(filePath, Buffer.byteLength(promptLine));

    const result = await scanConversationFileForUpgrade({ filePath, config: config(), db, provider: fakeProvider() });

    expect(result).toEqual({ blobRanges: [], queuedChunksIndexed: 0 });
    expect(db.chunks).toEqual([]);
  });

  it('returns empty results for a missing file', async () => {
    const dir = makeTmpDir();
    const filePath = join(dir, 'gone.jsonl');
    const db = fakeDb();
    db.setCursor(filePath, 500);

    await expect(scanConversationFileForUpgrade({ filePath, config: config(), db, provider: fakeProvider() }))
      .resolves.toEqual({ blobRanges: [], queuedChunksIndexed: 0 });
  });
});

describe('transcripts of every harness (PAN-2649)', () => {
  const filler = (word: string) => Array.from({ length: 700 }, (_, index) => `${word}${index}`).join(' ');
  const embedded = (provider: ConversationEmbeddingProvider) => vi.mocked(provider.embed).mock.calls.flatMap(([texts]) => texts);

  function open(home: string) {
    const cfg = config({ dbPath: join(home, 'embeddings.db') });
    const db = openEmbeddingsDb(cfg.dbPath, 1536);
    const provider = fakeProvider();
    vi.mocked(provider.embed).mockImplementation(async (texts) => ({ embeddings: texts.map(() => new Float32Array(1536).fill(0.1)), model: 'm' }));
    return { cfg, db, provider, index: (filePath: string) => indexConversationFile({ filePath, config: cfg, db, provider }) };
  }

  it.each(TRANSCRIPT_KINDS)('finds a word from the middle of a %s conversation, in a question and in an answer', async (kind) => {
    const home = makeTmpDir();
    const { user, answer } = TRANSCRIPT_FIXTURES[kind];
    const path = writeTranscript(kind, home, 'conv-one',
      user(`${filler('a')} quokka ${filler('b')}`) + answer(`${filler('c')} narwhal ${filler('d')}`) + user('the end'));
    const { db, index } = open(home);
    try {
      expect((await index(path)).errors).toEqual([]);

      const sessionId = sessionIdFromPath(path);
      expect(db.searchBm25('quokka', 10)[0]).toMatchObject({ sessionId, role: 'user', origin: 'prompt', ts: FIXTURE_TS });
      expect(db.searchBm25('narwhal', 10)[0]).toMatchObject({ sessionId, role: 'assistant', origin: null });
      for (const hidden of ['hiddenthought', 'hiddenoutput', 'hiddencommand']) expect(db.searchBm25(hidden, 10)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('keeps the transcripts apart whose files have the same name', async () => {
    const home = makeTmpDir();
    const paths = (['acp-jsonl', 'kimi-wire-jsonl', 'muse-jsonl'] as const).flatMap((kind) =>
      ['conv-one', 'conv-two'].map((name) => writeTranscript(kind, home, name, TRANSCRIPT_FIXTURES[kind].user(`sharedword ${kind} ${name}`))));
    const { cfg, db, index } = open(home);
    try {
      for (const path of paths) await index(path);
      const sessions = () => db.searchBm25('sharedword', 20).map((row) => row.sessionId).sort();
      expect(new Set(sessions()).size).toBe(6);

      removeConversationSearchFileJob({ filePath: paths[0]!, config: cfg });
      expect(sessions()).toEqual(paths.slice(1).map(sessionIdFromPath).sort());
    } finally {
      closeChunkSearchHandles();
      db.close();
    }
  });

  it.each(TRANSCRIPT_KINDS)('sends only the appended text of %s to the embedder', async (kind) => {
    const home = makeTmpDir();
    const { user, answer } = TRANSCRIPT_FIXTURES[kind];
    const path = writeTranscript(kind, home, 'conv-one', user('first') + answer('second'));
    const db = fakeDb();
    const provider = fakeProvider();
    await indexConversationFile({ filePath: path, config: config(), db, provider });
    vi.mocked(provider.embed).mockClear();

    appendFileSync(path, user('third'));
    await indexConversationFile({ filePath: path, config: config(), db, provider });

    expect(embedded(provider)).toEqual(['third']);
    expect(db.chunks.map((chunk) => chunk.text)).toEqual(['first', 'second', 'third']);
  });

  it('replaces the rows of an ACP answer that grew, and moves on when it ended', async () => {
    const home = makeTmpDir();
    const acp = (role: string, content: string, extra = {}) => jsonl({ timestamp: FIXTURE_TS, role, content, ...extra });
    const path = writeTranscript('acp-jsonl', home, 'conv-one', acp('user', 'question') + acp('assistant', `${filler('a')} mock`));
    const db = fakeDb();
    const provider = fakeProvider();
    const index = () => indexConversationFile({ filePath: path, config: config(), db, provider });
    await index();
    expect(db.getCursor(path)).toBe(Buffer.byteLength(acp('user', 'question')));

    appendFileSync(path, acp('assistant', `up ${filler('b')}`));
    await index();
    const answers = db.chunks.filter((chunk) => chunk.role === 'assistant');
    expect(answers.filter((chunk) => /\bmockup\b/.test(chunk.text))).toHaveLength(1);
    expect(answers.some((chunk) => /\bmock\b/.test(chunk.text))).toBe(false);
    expect(answers).toHaveLength(3); // 1401 words in windows of 512 that overlap by 64
    expect(db.chunks.filter((chunk) => chunk.text === 'question')).toHaveLength(1);

    appendFileSync(path, acp('system', '', { event: 'turn_completed' }) + acp('user', 'thanks'));
    await index();
    vi.mocked(provider.embed).mockClear();
    await index();
    expect(provider.embed).not.toHaveBeenCalled();
    expect(db.getCursor(path)).toBe(readFileSync(path).length);
  });

  it('embeds the last answer of a finished ACP conversation once, and only what grew of it', async () => {
    const home = makeTmpDir();
    const { user, answer } = TRANSCRIPT_FIXTURES['acp-jsonl'];
    const path = writeTranscript('acp-jsonl', home, 'conv-one', user('question') + answer(`${filler('a')} ${filler('b')}`));
    const { db, index, provider } = open(home);
    const embed = vi.mocked(provider.embed);
    try {
      await index(path);
      embed.mockClear();
      expect(await index(path)).toMatchObject({ chunksIndexed: 0, errors: [] });
      expect(embed).not.toHaveBeenCalled();

      appendFileSync(path, jsonl({ timestamp: FIXTURE_TS, role: 'assistant', content: ' and quokka' }));
      await index(path);
      expect(embed.mock.calls.flatMap(([texts]) => texts)).toEqual([expect.stringMatching(/ and quokka$/)]);
      expect(db.searchBm25('quokka', 10)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it.each(['guardian_review', 'subagent'])('leaves out a Codex rollout with thread_source %s and does not read it again', async (threadSource) => {
    const home = makeTmpDir();
    const path = writeTranscript('codex-rollout-jsonl', home, 'conv-one', '');
    writeFileSync(path, jsonl({ type: 'session_meta', payload: { cwd: FIXTURE_CWD, thread_source: threadSource } }) + TRANSCRIPT_FIXTURES['codex-rollout-jsonl'].user('machine text'));
    const db = fakeDb();
    const provider = fakeProvider();
    const setCursor = vi.spyOn(db, 'setCursor');

    await indexConversationFile({ filePath: path, config: config(), db, provider });
    expect(setCursor).toHaveBeenCalledExactlyOnceWith(path, readFileSync(path).length);
    await indexConversationFile({ filePath: path, config: config(), db, provider });

    // At the cursor the indexer returns before it opens the file or writes anything.
    expect(setCursor).toHaveBeenCalledTimes(1);
    expect(db.chunks).toEqual([]);
    expect(provider.embed).not.toHaveBeenCalled();
  });

  it('keeps the keys of Claude chunks, and an existing index as it is', async () => {
    const home = makeTmpDir();
    const { user, answer } = TRANSCRIPT_FIXTURES['claude-jsonl'];
    const question = user('claudeword question');
    const path = writeTranscript('claude-jsonl', home, 'conv-one', question + answer('claudeword answer'));
    const first = open(home);
    await first.index(path);
    const rows = first.db.searchBm25('claudeword', 10);
    const state = first.db.vectorIndexState();
    first.db.close();
    expect(rows.map(({ sessionId, projectId, origin, byteOffset, text }) => ({ sessionId, projectId, origin, byteOffset, text }))
      .sort((a, b) => a.byteOffset - b.byteOffset)).toEqual([
      { sessionId: path.split('/').at(-1)!.replace('.jsonl', ''), projectId: encodeClaudeProjectDir(FIXTURE_CWD), origin: 'prompt', byteOffset: question.indexOf('claudeword'), text: 'claudeword question' },
      { sessionId: path.split('/').at(-1)!.replace('.jsonl', ''), projectId: encodeClaudeProjectDir(FIXTURE_CWD), origin: null, byteOffset: question.length + answer('claudeword answer').indexOf('claudeword'), text: 'claudeword answer' },
    ]);

    const second = open(home);
    try {
      await second.index(path);
      expect(second.provider.embed).not.toHaveBeenCalled();
      expect(second.db.vectorIndexState()).toEqual(state);
      expect(second.db.searchBm25('claudeword', 10)).toEqual(rows);
    } finally {
      second.db.close();
    }
  });
});
