import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/dashboard/server/services/pi-conversation-parser.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/dashboard/server/services/pi-conversation-parser.js')>();
  return {
    ...actual,
    parsePiConversationMessages: vi.fn(actual.parsePiConversationMessages),
  };
});

import {
  type DashboardDbOperation,
  runDashboardDbJob,
  workerLane,
} from '../../../src/dashboard/server/services/dashboard-db-task.js';
import { parsePiConversationMessages } from '../../../src/dashboard/server/services/pi-conversation-parser.js';
import { readTranscriptActivity } from '../../../src/lib/cloister/transcript-activity.js';
import { closeChunkSearchHandles } from '../../../src/lib/conversation-search/chunk-search-jobs.js';
import { dimensionsForModel, openEmbeddingsDb } from '../../../src/lib/overdeck/conversations-search.js';

const piFixture = new URL(
  '../../../src/dashboard/server/services/__tests__/pi-conversation-parser.fixture.jsonl',
  import.meta.url,
);

describe('dashboard database worker lanes', () => {
  it.each([
    'listSessionsFeed',
    'getSessionsFeedFacets',
    'getConversationByName',
    'getDiscoveredSessionById',
  ] satisfies DashboardDbOperation[])('routes interactive operation %s to read', operation => {
    expect(workerLane(operation)).toBe('read');
  });

  it.each([
    'scanConversations',
    'discoverConversationFiles',
    'enrichSessions',
    'embedSessions',
    'costReconcileSweep',
    'reclassifyUnknownCostEvents',
    'readTranscriptActivity',
    'ensureCostIssueDayRollup',
  ] satisfies DashboardDbOperation[])('routes bulk operation %s to long', operation => {
    expect(workerLane(operation)).toBe('long');
  });

  it('routes semantic search to its dedicated lane', () => {
    expect(workerLane('searchSessionsSemantic')).toBe('semantic');
  });

  it('routes transcript parsing to its dedicated lane', () => {
    expect(workerLane('parseTranscriptSnapshot')).toBe('parse');
  });

  it('routes searchConversationVector to conversation-vector', () => {
    expect(workerLane('searchConversationVector')).toBe('conversation-vector');
  });

  it.each([
    'searchConversationBm25',
    'filterLiveConversationSessions',
  ] satisfies DashboardDbOperation[])('routes searchConversationBm25 and filterLiveConversationSessions to conversation-text (%s)', operation => {
    expect(workerLane(operation)).toBe('conversation-text');
  });

  it.each([
    'indexConversationFile',
    'pruneConversationSearchSessions',
    'removeConversationSearchFile',
  ] satisfies DashboardDbOperation[])('routes the conversation-search watcher jobs to conversation-index (%s) (PAN-6437)', operation => {
    expect(workerLane(operation)).toBe('conversation-index');
  });

  it('dispatches transcript parsing through the job surface', async () => {
    const expected = await parsePiConversationMessages(piFixture.pathname);

    await expect(runDashboardDbJob('parseTranscriptSnapshot', {
      sessionFile: piFixture.pathname,
      parser: 'pi',
    })).resolves.toEqual(expected);
  });

  it('returns what readTranscriptActivity returns for the same query (PAN-7338)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pan-db-task-activity-'));
    try {
      const path = join(dir, 'session.jsonl');
      const record = (type: string, timestamp: string) => JSON.stringify({ type, timestamp, cwd: '/work', message: { content: 'x' } });
      writeFileSync(path, [record('user', '2026-12-20T10:00:00.000Z'), record('assistant', '2026-12-20T10:00:05.000Z')].join('\n'));
      const query = { path, kind: 'claude' as const, branch: null, sinceMs: 0, untilMs: Date.parse('2026-12-21T00:00:00.000Z') };
      const expected = await readTranscriptActivity(query);
      expect(expected?.model).toHaveLength(1);

      await expect(runDashboardDbJob('readTranscriptActivity', query)).resolves.toEqual(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects unknown transcript parsers', async () => {
    await expect(runDashboardDbJob('parseTranscriptSnapshot', {
      sessionFile: piFixture.pathname,
      parser: 'unknown',
    })).rejects.toThrow('Unknown transcript parser: unknown');
  });

  it('coalesces concurrent parses with identical payloads', async () => {
    vi.mocked(parsePiConversationMessages).mockClear();
    const payload = { sessionFile: piFixture.pathname, parser: 'pi' };

    const [first, second] = await Promise.all([
      runDashboardDbJob('parseTranscriptSnapshot', payload),
      runDashboardDbJob('parseTranscriptSnapshot', payload),
    ]);

    expect(parsePiConversationMessages).toHaveBeenCalledOnce();
    expect(first).toEqual(second);
  });

  it('runs searchConversationBm25 inline against a temp embeddings DB (PAN-5447)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pan-db-task-bm25-'));
    try {
      const model = 'text-embedding-3-small';
      const dbPath = join(dir, 'embeddings.db');
      const db = openEmbeddingsDb(dbPath, dimensionsForModel(model));
      expect(db.available).toBe(true);
      db.upsertChunk({
        sessionId: 'session-a',
        projectId: 'overdeck',
        role: 'assistant',
        byteOffset: 0,
        charLength: 32,
        text: 'The needle appears in this chunk.',
        tokenCount: 7,
        indexedAt: '2026-11-17T00:00:00.000Z',
      });
      db.close();

      const result = await runDashboardDbJob<{ available: boolean; value?: Array<{ sessionId: string }> }>(
        'searchConversationBm25',
        { dbPath, model, matchQuery: 'needle', limit: 5 },
      );

      expect(result.available).toBe(true);
      expect(result.value?.map((row) => row.sessionId)).toEqual(['session-a']);
    } finally {
      closeChunkSearchHandles();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs discoverConversationFiles inline against a temp home with one transcript (PAN-6484)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pan-db-task-discover-'));
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    const projectDir = join(home, '.claude', 'projects', '-home-user-Projects-myapp');
    mkdirSync(projectDir, { recursive: true });
    const transcriptPath = join(projectDir, 'sess1.jsonl');
    writeFileSync(transcriptPath, '{}\n', 'utf8');

    try {
      const result = await runDashboardDbJob<{ files: Array<{ jsonlPath: string }>; warnings: string[] }>(
        'discoverConversationFiles',
        { mode: 'system' },
      );

      expect(result.files.map((f) => f.jsonlPath)).toContain(transcriptPath);
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
