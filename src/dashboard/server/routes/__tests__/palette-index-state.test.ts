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
