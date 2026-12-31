/** PAN-3771: runTranscriptSearch, driven through an injected call(). */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DashboardUnreachableError } from '../../dashboard-call.js';
import { searchAction } from '../search.js';
import { runTranscriptSearch, type TranscriptSearchHit } from '../transcript-search.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function hit(conversationId: string): TranscriptSearchHit {
  return {
    conversationId,
    sessionId: conversationId,
    title: null,
    projectKey: null,
    matchTier: 'text',
    hitCount: 1,
    role: 'assistant',
    lastMatchAt: null,
    ts: null,
    archived: false,
    excerpt: '',
    excerptSegments: [],
    parentSessionId: null,
    subagentId: null,
  };
}

describe('runTranscriptSearch (PAN-3771)', () => {
  it('ac1: sends the window-limited palette search request', async () => {
    const call = vi.fn(async () => json({ conversations: [] }));
    const result = await runTranscriptSearch('lexerra wiki', { limit: 20, offset: 0 }, { call, now: () => 0 });
    expect(call).toHaveBeenCalledWith('/api/palette/search?q=lexerra%20wiki&limit=20', { method: 'GET' });
    expect(result.kind).toBe('ok');
  });

  it('ac2: offset 5 and limit 10 requests limit=15 and returns hits 6 to 15', async () => {
    const conversations = Array.from({ length: 15 }, (_, i) => hit(`conv-${i + 1}`));
    const call = vi.fn(async () => json({ conversations }));
    const result = await runTranscriptSearch('flywheel', { limit: 10, offset: 5 }, { call, now: () => 0 });
    expect(call).toHaveBeenCalledWith('/api/palette/search?q=flywheel&limit=15', { method: 'GET' });
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(result.hits.map((h) => h.conversationId)).toEqual(['conv-6', 'conv-7', 'conv-8', 'conv-9', 'conv-10', 'conv-11', 'conv-12', 'conv-13', 'conv-14', 'conv-15']);
  });

  it('ac3: an unreachable dashboard is unavailable, naming pan up', async () => {
    const call = vi.fn(async () => { throw new DashboardUnreachableError('ECONNREFUSED'); });
    const result = await runTranscriptSearch('flywheel', { limit: 20, offset: 0 }, { call, now: () => 0 });
    expect(result).toEqual({ kind: 'unavailable', reason: expect.stringContaining('pan up') });
  });

  it('ac3: a 403 response is unavailable, naming the HTTP status', async () => {
    const call = vi.fn(async () => json({ error: 'insufficient_scope' }, 403));
    const result = await runTranscriptSearch('flywheel', { limit: 20, offset: 0 }, { call, now: () => 0 });
    expect(result).toEqual({ kind: 'unavailable', reason: expect.stringContaining('HTTP 403') });
  });

  it('rethrows an error that is not a DashboardUnreachableError', async () => {
    const call = vi.fn(async () => { throw new Error('boom'); });
    await expect(runTranscriptSearch('flywheel', { limit: 20, offset: 0 }, { call, now: () => 0 })).rejects.toThrow('boom');
  });

  it('PAN-6774 (ac5): a 200 response whose json() rejects is unavailable, with the read-failure reason', async () => {
    const call = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: () => Promise.reject(new Error('body stream aborted')),
    } as unknown as Response));
    const result = await runTranscriptSearch('flywheel', { limit: 20, offset: 0 }, { call, now: () => 0 });
    expect(result).toEqual({ kind: 'unavailable', reason: 'the dashboard response could not be read (body stream aborted)' });
  });

  it('PAN-6774 (ac5): a 200 response with a non-JSON body is unavailable, with the read-failure reason', async () => {
    const call = vi.fn(async () => new Response('not json', { status: 200 }));
    const result = await runTranscriptSearch('flywheel', { limit: 20, offset: 0 }, { call, now: () => 0 });
    expect(result.kind).toBe('unavailable');
    if (result.kind !== 'unavailable') throw new Error('expected unavailable');
    expect(result.reason.startsWith('the dashboard response could not be read (')).toBe(true);
  });

  it('PAN-6774 (ac5): a 200 response with a null body is unavailable, as an unexpected response', async () => {
    const call = vi.fn(async () => new Response('null', { status: 200 }));
    const result = await runTranscriptSearch('flywheel', { limit: 20, offset: 0 }, { call, now: () => 0 });
    expect(result).toEqual({ kind: 'unavailable', reason: 'the dashboard returned an unexpected response' });
  });

  it('parses conversationIndex and conversationSemantic from the response body', async () => {
    const call = vi.fn(async () => json({
      conversations: [],
      conversationSemantic: { state: 'off' },
      conversationIndex: {
        enabled: true,
        available: true,
        unavailableReason: null,
        chunkCount: 10,
        indexedFileCount: 2,
        lastIndexedAt: null,
        recentFailure: null,
      },
    }));
    const result = await runTranscriptSearch('flywheel', { limit: 20, offset: 0 }, { call, now: () => 0 });
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(result.semantic).toEqual({ state: 'off' });
    expect(result.index?.chunkCount).toBe(10);
  });

  it('defaults conversationSemantic and conversationIndex to null when absent or malformed', async () => {
    const call = vi.fn(async () => json({ conversations: [] }));
    const result = await runTranscriptSearch('flywheel', { limit: 20, offset: 0 }, { call, now: () => 0 });
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(result.semantic).toBeNull();
    expect(result.index).toBeNull();
  });

  it('defaults conversations to [] when the body field is not an array', async () => {
    const call = vi.fn(async () => json({ conversations: 'nope' }));
    const result = await runTranscriptSearch('flywheel', { limit: 20, offset: 0 }, { call, now: () => 0 });
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(result.hits).toEqual([]);
  });

  it('computes durationMs from the injected clock', async () => {
    const call = vi.fn(async () => json({ conversations: [] }));
    const now = vi.fn().mockReturnValueOnce(100).mockReturnValueOnce(142);
    const result = await runTranscriptSearch('flywheel', { limit: 20, offset: 0 }, { call, now });
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(result.durationMs).toBe(42);
  });
});

describe('pan conversations search names what it could not search (PAN-2649)', () => {
  const text = "Not fully searched: Pi (folder can't be read).";
  const run = async (conversations: TranscriptSearchHit[], format: string) => {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line) => { out.push(String(line)); });
    vi.spyOn(console, 'error').mockImplementation((line) => { err.push(String(line)); });
    const call = async () => json({ conversations, conversationCoverage: { text, missing: [] } });
    await searchAction('needle', { format }, { transcriptSearch: (query, opts) => runTranscriptSearch(query, opts, { call }) });
    return { out: out.join('\n'), err: err.join('\n') };
  };
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(['table', 'brief', 'ids', 'json'])('beside hits, on stderr (%s)', async (format) => {
    const { out, err } = await run([hit('conv-1')], format);
    expect(err).toContain(text);
    expect(out).not.toContain(text);
    if (format === 'json') expect(JSON.parse(out)).toHaveLength(1);
  });

  it('beside the reason for an empty result', async () => {
    expect((await run([], 'table')).out).toContain(text);
  });
});
