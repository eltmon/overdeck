import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TitleSearchMatch } from '../../../../lib/overdeck/conversation-title-search.js';

vi.mock('../../../../lib/projects.js', () => ({
  listProjectsSync: vi.fn(() => []),
}));

vi.mock('../../../../lib/memory/fts-db.js', () => ({
  runMemoryFtsStatement: vi.fn(() => []),
}));

vi.mock('../../../../lib/overdeck/conversation-batch-lookup.js', () => ({
  resolveConversationsByClaudeSessionIds: vi.fn(() => new Map()),
}));

vi.mock('../../../../lib/overdeck/conversation-title-search.js', () => ({
  searchConversationTitles: vi.fn(() => []),
}));

vi.mock('../../services/conversation-search-service.js', () => ({
  searchConversationChunks: vi.fn(async () => ({ hits: [], semantic: { state: 'off' }, capped: false })),
}));

vi.mock('../../services/conversation-search-status.js', () => ({
  getConversationSearchStatus: vi.fn(),
}));

import type { RuntimeName } from '@overdeck/contracts';
import { beginHarnessCoverage, recordTranscriptCoverage, resetHarnessCoverage } from '../../../../lib/conversation-search/harness-coverage.js';
import { searchConversationTitles } from '../../../../lib/overdeck/conversation-title-search.js';
import { searchConversationChunks } from '../../services/conversation-search-service.js';
import { getConversationSearchStatus } from '../../services/conversation-search-status.js';
import { runPaletteSearch } from '../palette.js';

describe('palette search conversationIndex (PAN-3771)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(searchConversationTitles).mockReturnValue([]);
    vi.mocked(searchConversationChunks).mockResolvedValue({ hits: [], semantic: { state: 'off' }, capped: false });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('ac1: zero chunk hits and zero title matches returns conversationIndex from the status', async () => {
    vi.mocked(getConversationSearchStatus).mockResolvedValue({
      enabled: false,
      available: false,
      unavailableReason: 'conversationSearch is disabled',
      chunkCount: 0,
      indexedFileCount: 0,
      lastIndexedAt: null,
      health: { lastErrorAt: null, lastErrorReason: null, lastSuccessAt: null },
    });

    const result = await runPaletteSearch('flywheel', 5);

    expect(result.conversations).toEqual([]);
    expect(result.conversationIndex).toBeDefined();
    expect(result.conversationIndex?.enabled).toBe(false);
  });

  it('ac2: one title match returns no conversationIndex key and never calls the status', async () => {
    vi.mocked(searchConversationTitles).mockReturnValue([{
      conversationId: 'title-only-conv',
      projectKey: null,
      title: 'Personal portfolio deployment to GitHub',
      archived: false,
      sessionId: null,
      cwd: '/home/eltmon/Projects/portfolio',
      lastActivityAt: '2026-06-02T00:00:00.000Z',
    } as unknown as TitleSearchMatch]);

    const result = await runPaletteSearch('portfolio', 5);

    expect(result.conversations.length).toBeGreaterThan(0);
    expect('conversationIndex' in result).toBe(false);
    expect(getConversationSearchStatus).not.toHaveBeenCalled();
  });

  it('ac3: a rejected status lookup resolves without a conversationIndex key', async () => {
    vi.mocked(getConversationSearchStatus).mockRejectedValue(new Error('status read failed'));

    const result = await runPaletteSearch('flywheel', 5);

    expect(result.conversations).toEqual([]);
    expect('conversationIndex' in result).toBe(false);
  });
});

describe('palette search conversationCoverage (PAN-2649)', () => {
  const transcript = (harness: RuntimeName, path: string) => ({ harness, path, mtimeMs: 0 });
  const search = async () => {
    vi.mocked(searchConversationTitles).mockReturnValue([{
      conversationId: 'a-hit', projectKey: null, title: 'Personal portfolio', archived: false, sessionId: null, cwd: '/p',
      lastActivityAt: '2026-06-02T00:00:00.000Z', startedBy: 'operator', startedFrom: null, harness: 'pi', model: null,
    }]);
    const result = await runPaletteSearch('portfolio', 5);
    expect(result.conversations).toHaveLength(1);
    return result;
  };

  beforeEach(() => { vi.mocked(searchConversationChunks).mockResolvedValue({ hits: [], semantic: { state: 'off' }, capped: false }); });
  afterEach(() => resetHarnessCoverage());

  it('names Codex, Pi and Muse Code with their reasons beside the hits', async () => {
    const codex = Array.from({ length: 1150 }, (_, index) => transcript('codex', `/codex/${index}.jsonl`));
    beginHarnessCoverage({
      transcripts: [...codex, transcript('muse', '/muse/a'), transcript('muse', '/muse/b'), transcript('grok', '/grok/a')],
      unreadable: new Set(['pi']),
      withoutCursor: codex.slice(0, 412).map(({ path }) => path),
    });
    recordTranscriptCoverage('/muse/a', 'failed');
    recordTranscriptCoverage('/muse/b', 'failed');

    const { conversationCoverage } = await search();
    expect(conversationCoverage?.text).toBe("Not fully searched: Pi (folder can't be read), Codex (412 of 1,150 conversations still being indexed), Muse Code (2 conversations could not be indexed).");
    expect(conversationCoverage?.missing).toContainEqual({ harness: 'codex', files: 1150, indexed: 738, reason: 'pending', affected: 412 });
  });

  it('is absent when every transcript is indexed, before the first sweep, and once the search is off', async () => {
    expect('conversationCoverage' in await search()).toBe(false);
    beginHarnessCoverage({ transcripts: [transcript('codex', '/codex/a')], unreadable: new Set(), withoutCursor: [] });
    expect('conversationCoverage' in await search()).toBe(false);
    beginHarnessCoverage({ transcripts: [transcript('codex', '/codex/a'), transcript('codex', '/codex/b')], unreadable: new Set(), withoutCursor: ['/codex/b'] });
    expect('conversationCoverage' in await search()).toBe(true);
    resetHarnessCoverage();
    expect('conversationCoverage' in await search()).toBe(false);
  });
});
