import { describe, expect, it } from 'vitest';

import { groupConversationHits } from '../group-hits.js';
import type { ConversationIdentity, TitleMatchedConversation } from '../group-hits.js';
import type { ConversationSearchHit } from '../ranker.js';

function hit(overrides: Partial<ConversationSearchHit> & { rowid: number }): ConversationSearchHit {
  return {
    sessionId: 'sess',
    projectId: 'project',
    role: 'assistant',
    ts: '2026-06-02T01:00:00.000Z',
    byteOffset: overrides.rowid * 100,
    charLength: 20,
    text: `chunk ${overrides.rowid}`,
    rank: overrides.rowid,
    rrfScore: 1 / overrides.rowid,
    excerpt: '',
    excerptSegments: [],
    ...overrides,
  };
}

function identity(overrides: Partial<ConversationIdentity> & { conversationId: string }): ConversationIdentity {
  return { projectKey: null, title: null, archived: false, startedBy: 'operator', registered: true, ...overrides };
}

function titleMatch(overrides: Partial<TitleMatchedConversation> & { conversationId: string; title: string }): TitleMatchedConversation {
  return {
    projectKey: null,
    archived: false,
    sessionId: null,
    cwd: '/home/eltmon',
    lastActivityAt: null,
    startedBy: 'operator',
    ...overrides,
  };
}

function resolveBySessionId(map: Record<string, ConversationIdentity>) {
  return (rootSessionId: string): ConversationIdentity => {
    const found = map[rootSessionId];
    if (!found) throw new Error(`no identity for ${rootSessionId}`);
    return found;
  };
}

describe('groupConversationHits', () => {
  it('groups three chunks from one session into one row', () => {
    const hits = [
      hit({ rowid: 1, sessionId: 'sess-a', text: 'first prose match needle' }),
      hit({ rowid: 2, sessionId: 'sess-a', text: 'second prose match needle' }),
      hit({ rowid: 3, sessionId: 'sess-a', text: 'third prose match needle' }),
    ];
    const { rows } = groupConversationHits({
      hits,
      titleMatches: [],
      query: 'needle',
      resolve: resolveBySessionId({ 'sess-a': identity({ conversationId: 'conv-a' }) }),
      limit: 10,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0].hitCount).toBe(3);
    expect(rows[0].bestHit?.rowid).toBe(1);
  });

  it('folds a subagent chunk into its parent conversation, keeping the higher-scored subagent as bestHit', () => {
    // hits arrive RRF-descending, as fuseRankedRows() produces them — the higher-scored subagent chunk comes first.
    const hits = [
      hit({ rowid: 2, sessionId: 'sub', parentSessionId: 'parent', text: 'subagent prose needle', rrfScore: 0.9 }),
      hit({ rowid: 1, sessionId: 'parent', text: 'parent prose needle', rrfScore: 0.1 }),
    ];
    const { rows } = groupConversationHits({
      hits,
      titleMatches: [],
      query: 'needle',
      resolve: resolveBySessionId({ parent: identity({ conversationId: 'conv-parent' }) }),
      limit: 10,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0].identity.conversationId).toBe('conv-parent');
    expect(rows[0].bestHit?.sessionId).toBe('sub');
  });

  it('groups two sessions resolving to the same conversation name into one row', () => {
    const hits = [
      hit({ rowid: 1, sessionId: 'sess-a', text: 'needle in prose' }),
      hit({ rowid: 2, sessionId: 'sess-b', text: 'needle in prose too' }),
    ];
    const { rows } = groupConversationHits({
      hits,
      titleMatches: [],
      query: 'needle',
      resolve: resolveBySessionId({
        'sess-a': identity({ conversationId: 'conv-shared' }),
        'sess-b': identity({ conversationId: 'conv-shared' }),
      }),
      limit: 10,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0].hitCount).toBe(2);
  });

  it('gives a title-only match no bestHit and zero hitCount', () => {
    const { rows } = groupConversationHits({
      hits: [],
      titleMatches: [titleMatch({ conversationId: 'conv-title', title: 'Personal portfolio deployment' })],
      query: 'portfolio',
      resolve: resolveBySessionId({}),
      limit: 10,
    });

    expect(rows).toMatchObject([{ bestHit: null, hitCount: 0, tier: 'title', identity: { registered: true } }]);
  });

  it('keeps hitCount and bestHit, tier title, when a title match also has chunk hits', () => {
    const hits = [hit({ rowid: 1, sessionId: 'sess-a', text: 'portfolio in prose' })];
    const { rows } = groupConversationHits({
      hits,
      titleMatches: [titleMatch({ conversationId: 'conv-a', title: 'Personal portfolio deployment' })],
      query: 'portfolio',
      resolve: resolveBySessionId({ 'sess-a': identity({ conversationId: 'conv-a' }) }),
      limit: 10,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0].tier).toBe('title');
    expect(rows[0].hitCount).toBe(1);
    expect(rows[0].bestHit?.rowid).toBe(1);
  });

  it('ranks a path-only conversation with the higher RRF score below a text conversation', () => {
    const hits = [
      hit({ rowid: 1, sessionId: 'sess-path', text: '/home/eltmon/needle/x', rrfScore: 0.9 }),
      hit({ rowid: 2, sessionId: 'sess-text', text: 'we saw needle in the logs', rrfScore: 0.1 }),
    ];
    const { rows } = groupConversationHits({
      hits,
      titleMatches: [],
      query: 'needle',
      resolve: resolveBySessionId({
        'sess-path': identity({ conversationId: 'conv-path' }),
        'sess-text': identity({ conversationId: 'conv-text' }),
      }),
      limit: 10,
    });

    expect(rows.map((row) => row.identity.conversationId)).toEqual(['conv-text', 'conv-path']);
    expect(rows[1].tier).toBe('path');
  });

  it('picks the prose chunk as bestHit over a higher-RRF path chunk in the same group', () => {
    const hits = [
      hit({ rowid: 1, sessionId: 'sess-a', text: '/home/eltmon/needle/x', rrfScore: 0.9 }),
      hit({ rowid: 2, sessionId: 'sess-a', text: 'we saw needle in the logs', rrfScore: 0.1 }),
    ];
    const { rows } = groupConversationHits({
      hits,
      titleMatches: [],
      query: 'needle',
      resolve: resolveBySessionId({ 'sess-a': identity({ conversationId: 'conv-a' }) }),
      limit: 10,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0].bestHit?.rowid).toBe(2);
  });

  it('limit counts conversations, not chunks', () => {
    const hits = [
      hit({ rowid: 1, sessionId: 'sess-a', text: 'needle a' }),
      hit({ rowid: 2, sessionId: 'sess-b', text: 'needle b' }),
      hit({ rowid: 3, sessionId: 'sess-c', text: 'needle c' }),
      hit({ rowid: 4, sessionId: 'sess-d', text: 'needle d' }),
    ];
    const { rows } = groupConversationHits({
      hits,
      titleMatches: [],
      query: 'needle',
      resolve: resolveBySessionId({
        'sess-a': identity({ conversationId: 'conv-a' }),
        'sess-b': identity({ conversationId: 'conv-b' }),
        'sess-c': identity({ conversationId: 'conv-c' }),
        'sess-d': identity({ conversationId: 'conv-d' }),
      }),
      limit: 2,
    });

    expect(rows).toHaveLength(2);
  });

  it('carries archived: true from resolve() and from a title match', () => {
    const hits = [hit({ rowid: 1, sessionId: 'sess-a', text: 'needle in prose' })];
    const { rows } = groupConversationHits({
      hits,
      titleMatches: [titleMatch({ conversationId: 'conv-title', title: 'Archived title needle', archived: true })],
      query: 'needle',
      resolve: resolveBySessionId({ 'sess-a': identity({ conversationId: 'conv-a', archived: true }) }),
      limit: 10,
    });

    const archivedFromHit = rows.find((row) => row.identity.conversationId === 'conv-a');
    const archivedFromTitle = rows.find((row) => row.identity.conversationId === 'conv-title');
    expect(archivedFromHit?.identity.archived).toBe(true);
    expect(archivedFromTitle?.identity.archived).toBe(true);
  });
});

describe('recent sort (PAN-5677)', () => {
  it('old-best/new-mention: recent mode returns the recently-mentioned conversation first; relevance mode returns the higher-scored one first', () => {
    const hits = [
      hit({ rowid: 1, sessionId: 'sess-a', text: 'needle best match', ts: '2026-01-01T00:00:00.000Z', rrfScore: 0.5 }),
      hit({ rowid: 2, sessionId: 'sess-b', text: 'needle higher score', ts: '2026-11-20T00:00:00.000Z', rrfScore: 0.95 }),
      hit({ rowid: 3, sessionId: 'sess-a', text: 'needle weaker but newer', ts: '2026-11-24T00:00:00.000Z', rrfScore: 0.1 }),
    ];
    const resolve = resolveBySessionId({
      'sess-a': identity({ conversationId: 'conv-a' }),
      'sess-b': identity({ conversationId: 'conv-b' }),
    });

    const { rows: relevanceRows } = groupConversationHits({ hits, titleMatches: [], query: 'needle', resolve, limit: 10 });
    expect(relevanceRows.map((row) => row.identity.conversationId)).toEqual(['conv-b', 'conv-a']);

    const { rows: recentRows } = groupConversationHits({ hits, titleMatches: [], query: 'needle', resolve, limit: 10, sort: 'recent' });
    expect(recentRows.map((row) => row.identity.conversationId)).toEqual(['conv-a', 'conv-b']);
    expect(recentRows[0]?.latestMatchAt).toBe('2026-11-24T00:00:00.000Z');
  });

  it('truncation: recent mode includes the newest, lowest-scored conversation inside the limit; relevance mode excludes it', () => {
    const olderHits: ConversationSearchHit[] = [];
    const identities: Record<string, ConversationIdentity> = {};
    for (let i = 1; i <= 20; i++) {
      const sessionId = `sess-${i}`;
      olderHits.push(hit({
        rowid: i,
        sessionId,
        text: `needle older ${i}`,
        ts: `2026-11-${String(i).padStart(2, '0')}T00:00:00.000Z`,
        rrfScore: 1 / i,
      }));
      identities[sessionId] = identity({ conversationId: `conv-older-${i}` });
    }
    const newestHit = hit({ rowid: 100, sessionId: 'sess-newest', text: 'needle newest', ts: '2026-11-26T00:00:00.000Z', rrfScore: 0.0001 });
    identities['sess-newest'] = identity({ conversationId: 'conv-newest' });
    const hits = [...olderHits, newestHit];
    const resolve = resolveBySessionId(identities);

    const { rows: relevanceRows } = groupConversationHits({ hits, titleMatches: [], query: 'needle', resolve, limit: 15 });
    expect(relevanceRows.map((row) => row.identity.conversationId)).not.toContain('conv-newest');

    const { rows: recentRows } = groupConversationHits({ hits, titleMatches: [], query: 'needle', resolve, limit: 15, sort: 'recent' });
    expect(recentRows[0]?.identity.conversationId).toBe('conv-newest');
  });

  it('null last: a row with no valid timestamp sorts after a timestamped row of the same tier in recent mode', () => {
    const hits = [
      hit({ rowid: 1, sessionId: 'sess-null', text: 'needle without a timestamp', ts: null }),
      hit({ rowid: 2, sessionId: 'sess-ts', text: 'needle with a timestamp', ts: '2026-01-01T00:00:00.000Z' }),
    ];
    const { rows } = groupConversationHits({
      hits,
      titleMatches: [],
      query: 'needle',
      resolve: resolveBySessionId({
        'sess-null': identity({ conversationId: 'conv-null' }),
        'sess-ts': identity({ conversationId: 'conv-ts' }),
      }),
      limit: 10,
      sort: 'recent',
    });

    expect(rows.map((row) => row.identity.conversationId)).toEqual(['conv-ts', 'conv-null']);
  });

  it('a title match with chunk hits takes latestMatchAt from the later of its newest chunk and its lastActivityAt', () => {
    const hits = [hit({ rowid: 1, sessionId: 'sess-a', text: 'needle in prose', ts: '2026-11-20T00:00:00.000Z' })];
    const { rows } = groupConversationHits({
      hits,
      titleMatches: [titleMatch({ conversationId: 'conv-a', title: 'Needle title', lastActivityAt: '2026-01-01T00:00:00.000Z' })],
      query: 'needle',
      resolve: resolveBySessionId({ 'sess-a': identity({ conversationId: 'conv-a' }) }),
      limit: 10,
    });

    expect(rows[0]?.latestMatchAt).toBe('2026-11-20T00:00:00.000Z');
  });

  it('existing relevance-mode tests pass unchanged: no sort argument defaults to relevance order', () => {
    const hits = [
      hit({ rowid: 1, sessionId: 'sess-a', text: '/home/eltmon/needle/x', rrfScore: 0.9 }),
      hit({ rowid: 2, sessionId: 'sess-b', text: 'we saw needle in the logs', rrfScore: 0.1 }),
    ];
    const { rows } = groupConversationHits({
      hits,
      titleMatches: [],
      query: 'needle',
      resolve: resolveBySessionId({
        'sess-a': identity({ conversationId: 'conv-path' }),
        'sess-b': identity({ conversationId: 'conv-text' }),
      }),
      limit: 10,
    });

    expect(rows.map((row) => row.identity.conversationId)).toEqual(['conv-text', 'conv-path']);
  });
});

describe('the order of rows (PAN-2649 D-6)', () => {
  const NOW = Date.parse('2026-12-30T12:00:00.000Z');
  const daysAgo = (days: number) => new Date(NOW - days * 86_400_000).toISOString();

  /** One text hit per conversation; the row is named after its key. */
  interface Row { ts?: string; text?: string; score?: number; origin?: 'prompt' | 'injected'; identity?: Partial<ConversationIdentity>; hits?: number }
  function order(rows: Record<string, Row>, sort: 'relevance' | 'recent', titleMatches: TitleMatchedConversation[] = []) {
    let rowid = 0;
    const hits = Object.entries(rows).flatMap(([name, { ts = daysAgo(1), text = 'the needle in prose', score = 0.02, origin, hits: count = 1 }]) => (
      Array.from({ length: count }, () => hit({ rowid: ++rowid, sessionId: name, ts, text, rrfScore: score, origin }))
    ));
    return groupConversationHits({
      hits, titleMatches, query: 'Needle case', limit: 10, sort, now: NOW,
      resolve: (id) => identity({ conversationId: id, ...rows[id]!.identity }),
    }).rows.map((row) => row.identity.conversationId);
  }

  describe.each(['relevance', 'recent'] as const)('sort=%s', (sort) => {
    // Every later step speaks for the other row.
    const better: Row = { ts: daysAgo(0), score: 0.09, hits: 3 };
    const worse: Row = { ts: daysAgo(200), score: 0.001 };

    it('1. a title that is the whole query, also when it is archived and old', () => {
      const rows = { other: better, exact: { ...worse, text: '/needle/case', identity: { title: 'needle  CASE!', archived: true, startedBy: 'agent' as const } } };
      expect(order(rows, sort)).toEqual(['exact', 'other']);
      const only = [titleMatch({ conversationId: 'exact', title: 'Needle case', archived: true, lastActivityAt: daysAgo(300) })];
      expect(order({ other: better }, sort, only)).toEqual(['exact', 'other']);
    });

    it('a title with the words in another order, or with more words, is not the whole query', () => {
      const rows = { other: better, turned: { ...worse, identity: { title: 'Case needle' } }, longer: { ...worse, ts: daysAgo(201), identity: { title: 'Needle case two' } } };
      expect(order(rows, sort)).toEqual(['other', 'turned', 'longer']);
    });

    it('2. words of a person or agent, then only paths or code, then only injected text', () => {
      const rows = {
        injected: { ...better, origin: 'injected' as const },
        path: { ts: daysAgo(5), score: 0.05, text: 'see /home/needle/x' },
        text: { ...worse, identity: { archived: true, startedBy: 'agent' as const } },
      };
      expect(order(rows, sort)).toEqual(['text', 'path', 'injected']);
    });

    it('2. a title word counts like text', () => {
      const title = [titleMatch({ conversationId: 'titled', title: 'About the needle case', lastActivityAt: daysAgo(200) })];
      expect(order({ path: { ...better, text: 'see /home/needle/x' } }, sort, title)).toEqual(['titled', 'path']);
    });

    it('3. active, then archived, then a session without a conversation', () => {
      const rows = {
        unregistered: { ...better, identity: { registered: false } },
        archived: { ts: daysAgo(5), score: 0.05, identity: { archived: true } },
        active: { ...worse, identity: { startedBy: 'agent' as const } },
      };
      expect(order(rows, sort)).toEqual(['active', 'archived', 'unregistered']);
    });

    it('4. started by a person or unknown, then by an agent or the pipeline', () => {
      const rows = {
        agent: { ...better, identity: { startedBy: 'agent' as const } },
        pipeline: { ts: daysAgo(5), score: 0.05, identity: { startedBy: 'pipeline' as const } },
        operator: worse,
        unknown: { ts: daysAgo(201), score: 0.001, identity: { startedBy: 'unknown' as const } },
      };
      expect(order(rows, sort)).toEqual(['operator', 'unknown', 'agent', 'pipeline']);
    });

    it('6. more hits, then the id', () => {
      expect(order({ c: {}, b: {}, a: { hits: 2 }, d: { hits: 3 } }, sort)).toEqual(['d', 'a', 'b', 'c']);
    });
  });

  it('5. recent takes the newest match, relevance the score halved every 30 days', () => {
    const rows = { newest: { ts: daysAgo(1), score: 0.01 }, best: { ts: daysAgo(31), score: 0.03 }, old: { ts: daysAgo(121), score: 0.09 } };
    expect(order(rows, 'recent')).toEqual(['newest', 'best', 'old']);
    // 0.0098, 0.0147 and 0.0055.
    expect(order(rows, 'relevance')).toEqual(['best', 'newest', 'old']);
  });

  it('5. a title word adds 2/61 to the relevance score, and a row of the newest-match query scores 1/361', () => {
    const ts = daysAgo(1);
    const title = [titleMatch({ conversationId: 'titled', title: 'About the needle case', lastActivityAt: ts })];
    expect(order({ strong: { ts, score: 0.036 }, weak: { ts, score: 0.035 } }, 'relevance', title)).toEqual(['strong', 'titled', 'weak']);
    expect(order({ newestOnly: { ts, score: 0 }, lowest: { ts, score: 1 / 361, hits: 2 } }, 'relevance')).toEqual(['lowest', 'newestOnly']);
  });

  it('dates a row by its newest match that is not injected', () => {
    const latest = (hits: ConversationSearchHit[], titleMatches: TitleMatchedConversation[] = []) => groupConversationHits({
      hits, titleMatches, query: 'needle', limit: 10, sort: 'recent', now: NOW, resolve: (id) => identity({ conversationId: id }),
    }).rows[0];
    const written = hit({ rowid: 1, sessionId: 'a', text: 'a needle', ts: daysAgo(90) });
    const injected = hit({ rowid: 2, sessionId: 'a', text: 'a needle', ts: daysAgo(1), origin: 'injected' });
    expect(latest([injected, written])).toMatchObject({ latestMatchAt: daysAgo(90), bestHit: { rowid: 1 }, hitCount: 2 });
    expect(latest([injected])).toMatchObject({ latestMatchAt: daysAgo(1), bestHit: { rowid: 2 }, tier: 'text' });
    expect(latest([injected, { ...written, ts: null }])?.latestMatchAt).toBeNull();
    expect(latest([injected], [titleMatch({ conversationId: 'a', title: 'needle work', lastActivityAt: daysAgo(80) })])?.latestMatchAt).toBe(daysAgo(80));
  });
});
