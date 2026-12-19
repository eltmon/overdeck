/**
 * Regression tests for `pan conversations search` (PAN-457).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  setupOverdeckTestDb,
  teardownOverdeckTestDb,
  type OverdeckTestDb,
} from '../../../../../tests/helpers/overdeck-test-db.js';

vi.mock('chalk', () => {
  const identity = (s: unknown) => String(s);
  const chalk = new Proxy(identity, {
    get: () => new Proxy(identity, { get: () => identity }),
  });
  return { default: chalk };
});

let odb: OverdeckTestDb;

beforeEach(() => {
  odb = setupOverdeckTestDb();
});

afterEach(() => {
  teardownOverdeckTestDb(odb);
  vi.clearAllMocks();
});

async function seedSession(opts: { id: number; workspace?: string; cost?: number }) {
  const { upsertDiscoveredSession } = await import('../../../../lib/overdeck/discovered-sessions.js');
  return upsertDiscoveredSession({
    jsonlPath: `/fake/search-${opts.id}.jsonl`,
    workspacePath: opts.workspace ?? '/home/user/Projects/alpha',
    workspaceHash: `hash${opts.id}`,
    messageCount: 5,
    firstTs: '2025-01-01T00:00:00Z',
    lastTs: '2025-01-01T01:00:00Z',
    modelsUsed: ['claude-sonnet-4-6'],
    primaryModel: 'claude-sonnet-4-6',
    tokenInput: 100,
    tokenOutput: 200,
    estimatedCost: opts.cost ?? 0.01,
    toolsUsed: [],
    filesTouched: [],
    overdeckManaged: false,
    panIssueId: null,
    panAgentId: null,
    fileSize: 512,
    fileMtime: '2025-01-01T00:00:00Z',
    tags: [],
  });
}

describe('searchAction', () => {
  it('PAN-3771 (b): prints "no sessions" and that the catalog is empty when nothing matches', async () => {
    const { searchAction } = await import('../search.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await searchAction(undefined, {});

    const output = logs.join('\n');
    expect(output).toContain('No sessions found');
    expect(output).toContain('The session catalog is empty');
  });

  it('filter-only: returns matching sessions by workspace', async () => {
    await seedSession({ id: 1, workspace: '/home/user/Projects/alpha' });
    await seedSession({ id: 2, workspace: '/home/user/Projects/beta' });

    const { searchAction } = await import('../search.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await searchAction(undefined, { workspace: '/home/user/Projects/alpha' });

    const output = logs.join('\n');
    expect(output).toContain('/home/user/Projects/alpha');
    expect(output).not.toContain('/home/user/Projects/beta');
  });

  it('filter-only: minCost excludes cheap sessions', async () => {
    await seedSession({ id: 1, cost: 0.001 });
    await seedSession({ id: 2, cost: 0.50 });

    const { searchAction } = await import('../search.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await searchAction(undefined, { format: 'json', minCost: '0.10' });

    const parsed = JSON.parse(logs.join(''));
    expect(parsed.length).toBe(1);
    expect(parsed[0].estimatedCost).toBeGreaterThanOrEqual(0.10);
  });

  it('outputs JSON format', async () => {
    await seedSession({ id: 1 });

    const { searchAction } = await import('../search.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await searchAction(undefined, { format: 'json' });

    const parsed = JSON.parse(logs.join(''));
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBeGreaterThanOrEqual(1);
  });

  it('outputs brief format', async () => {
    await seedSession({ id: 1 });

    const { searchAction } = await import('../search.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await searchAction(undefined, { format: 'brief' });

    expect(logs.length).toBeGreaterThan(0);
  });

  it('respects --limit option', async () => {
    await Promise.all([1, 2, 3].map((i) => seedSession({ id: i })));

    const { searchAction } = await import('../search.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await searchAction(undefined, { format: 'json', limit: '1' });

    const parsed = JSON.parse(logs.join(''));
    expect(parsed.length).toBe(1);
  });

  function transcriptHit(conversationId = 'conv-flywheel-1') {
    return {
      conversationId,
      sessionId: conversationId,
      title: 'Flywheel loop fix',
      projectKey: 'overdeck',
      matchTier: 'text' as const,
      hitCount: 1,
      role: 'assistant',
      lastMatchAt: '2026-12-18T12:00:00.000Z',
      ts: '2026-12-18T12:00:00.000Z',
      archived: false,
      excerpt: 'the flywheel keeps moving',
      excerptSegments: [],
      parentSessionId: null,
      subagentId: null,
    };
  }

  it('PAN-3771 (a): a bare query calls the injected transcriptSearch and prints the hit\'s conversationId', async () => {
    const { searchAction } = await import('../search.js');
    const transcriptSearch = vi.fn().mockResolvedValue({ kind: 'ok', hits: [transcriptHit()], semantic: null, index: null, durationMs: 5 });
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await searchAction('lexerra', {}, { transcriptSearch });

    expect(transcriptSearch).toHaveBeenCalledWith('lexerra', { limit: 20, offset: 0 });
    expect(logs.join('\n')).toContain('conv-flywheel-1');
  });

  it('PAN-3771 (b): --summaries routes to the summary path without calling transcriptSearch', async () => {
    const { searchAction } = await import('../search.js');
    const transcriptSearch = vi.fn();
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await searchAction('lexerra', { summaries: true }, { transcriptSearch });

    expect(transcriptSearch).not.toHaveBeenCalled();
  });

  it('PAN-3771 (c): a filter flag routes to the summary path without calling transcriptSearch', async () => {
    const { searchAction } = await import('../search.js');
    const transcriptSearch = vi.fn();
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await searchAction('lexerra', { workspace: '/x' }, { transcriptSearch });

    expect(transcriptSearch).not.toHaveBeenCalled();
  });

  it('PAN-3771 (d): an empty --tag array still calls transcriptSearch', async () => {
    const { searchAction } = await import('../search.js');
    const transcriptSearch = vi.fn().mockResolvedValue({ kind: 'ok', hits: [transcriptHit()], semantic: null, index: null, durationMs: 5 });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await searchAction('lexerra', { tag: [] }, { transcriptSearch });

    expect(transcriptSearch).toHaveBeenCalled();
  });

  it('PAN-3771 (e): an unavailable outcome warns on stderr and falls through to the summary path', async () => {
    const { searchAction } = await import('../search.js');
    const transcriptSearch = vi.fn().mockResolvedValue({ kind: 'unavailable', reason: 'the dashboard is not running; start it with pan up' });
    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));
    vi.spyOn(console, 'error').mockImplementation((msg) => errors.push(String(msg ?? '')));

    await searchAction('lexerra', {}, { transcriptSearch });

    expect(errors.join('\n')).toContain('Transcript search is unavailable');
    expect(logs.join('\n')).toContain('No sessions matched "lexerra" in session summaries.');
  });

  it('PAN-3771 (f): zero hits with format json prints exactly "[]" on stdout', async () => {
    const { searchAction } = await import('../search.js');
    const transcriptSearch = vi.fn().mockResolvedValue({ kind: 'ok', hits: [], semantic: null, index: null, durationMs: 5 });
    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));
    vi.spyOn(console, 'error').mockImplementation((msg) => errors.push(String(msg ?? '')));

    await searchAction('lexerra', { format: 'json' }, { transcriptSearch });

    expect(logs).toEqual(['[]']);
  });

  it('PAN-3771 summary-empty-states (a): unenriched sessions explain why --summaries found nothing and hint at transcript search', async () => {
    await seedSession({ id: 1 });
    await seedSession({ id: 2 });

    const { searchAction } = await import('../search.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await searchAction('cache', { summaries: true });

    const output = logs.join('\n');
    expect(output).toContain('None of the 2 sessions in scope has a summary');
    expect(output).toContain('with no filter flags');
  });

  it('PAN-3771 summary-empty-states (c): a filtered-out session still prints exactly "[]" on stdout for json', async () => {
    await seedSession({ id: 1, workspace: '/home/user/Projects/alpha' });

    const { searchAction } = await import('../search.js');
    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));
    vi.spyOn(console, 'error').mockImplementation((msg) => errors.push(String(msg ?? '')));

    await searchAction(undefined, { format: 'json', workspace: '/nope' });

    expect(logs).toEqual(['[]']);
  });

  it('PAN-3771 summary-empty-states (ac4): no embeddings reports 0 of <total> sessions embedded', async () => {
    await seedSession({ id: 1 });

    const { searchAction } = await import('../search.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await searchAction(undefined, { similar: '1' });

    expect(logs.join('\n')).toContain('0 of 1 sessions in scope have a session embedding');
  });

  it('PAN-6774 (ac1/ac3): embedded count is scoped to the filter, not catalog-wide', async () => {
    const { insertEmbedding } = await import('../../../../lib/overdeck/discovered-sessions.js');
    const alpha = await seedSession({ id: 1, workspace: '/home/user/Projects/alpha' });
    const beta1 = await seedSession({ id: 2, workspace: '/home/user/Projects/beta' });
    const beta2 = await seedSession({ id: 3, workspace: '/home/user/Projects/beta' });
    insertEmbedding(beta1.id, 'text-embedding-3-small', new Float32Array([1, 0]));
    insertEmbedding(beta2.id, 'text-embedding-3-small', new Float32Array([1, 0]));

    const { searchAction } = await import('../search.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await searchAction(undefined, { similar: String(alpha.id), workspace: '/home/user/Projects/alpha' });

    const output = logs.join('\n');
    expect(output).toContain('0 of 1 sessions in scope have a session embedding');
    expect(output).not.toContain('2 of 1');
  });
});

describe('wantsTranscriptSearch (PAN-3771 D2)', () => {
  it('is false for an empty or whitespace-only query', async () => {
    const { wantsTranscriptSearch } = await import('../search.js');
    expect(wantsTranscriptSearch(undefined, {})).toBe(false);
    expect(wantsTranscriptSearch('   ', {})).toBe(false);
  });

  it('is true for a bare query with no flags', async () => {
    const { wantsTranscriptSearch } = await import('../search.js');
    expect(wantsTranscriptSearch('lexerra', {})).toBe(true);
  });

  it('is false when any disqualifying flag is set', async () => {
    const { wantsTranscriptSearch } = await import('../search.js');
    for (const flag of ['workspace', 'model', 'since', 'after', 'before', 'minCost', 'maxCost', 'minMessages', 'managed', 'unmanaged', 'enriched', 'notEnriched', 'issue', 'similar', 'semantic', 'summaries']) {
      expect(wantsTranscriptSearch('lexerra', { [flag]: true })).toBe(false);
    }
  });

  it('is false for a non-empty --tag, --tool or --file, but true when they are empty arrays', async () => {
    const { wantsTranscriptSearch } = await import('../search.js');
    expect(wantsTranscriptSearch('lexerra', { tag: ['foo'] })).toBe(false);
    expect(wantsTranscriptSearch('lexerra', { tool: ['grep'] })).toBe(false);
    expect(wantsTranscriptSearch('lexerra', { file: ['x.ts'] })).toBe(false);
    expect(wantsTranscriptSearch('lexerra', { tag: [], tool: [], file: [] })).toBe(true);
  });
});
