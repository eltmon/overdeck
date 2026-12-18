import { describe, expect, it } from 'vitest';
import {
  assignToProposals,
  buildProposalIssueBody,
  DEFAULT_SIMILARITY,
  deriveProposalTitle,
  fenceFor,
  isConversionUncertain,
  jaccard,
  manualExternalId,
  markerLine,
  redactFeedbackExcerpt,
  resolveFeedbackConfig,
  similarityTokens,
  type FeedbackStoreState,
  type ProjectFeedbackConfig,
  type ResolvedFeedbackSource,
  type StoredFeedbackItem,
  type StoredProposal,
} from '../factory-signals-model.js';

function item(id: string, excerpt: string | null, overrides: Partial<StoredFeedbackItem> = {}): StoredFeedbackItem {
  return {
    id,
    key: `manual\u0000${id}`,
    sourceId: 'manual',
    externalId: `ext-${id}`,
    url: null,
    receivedAt: null,
    importedAt: '2026-12-01T00:00:00.000Z',
    importedBy: 'operator',
    consent: { basis: 'customer-agreed', recordedAt: '2026-12-01T00:00:00.000Z', recordedBy: 'operator' },
    excerpt,
    purgedAt: null,
    purgedBy: null,
    ...overrides,
  };
}

function proposal(id: string, itemIds: string[], overrides: Partial<StoredProposal> = {}): StoredProposal {
  return {
    id,
    status: 'open',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    itemIds,
    conversion: null,
    dismissal: null,
    ...overrides,
  };
}

function counter(prefix = 'new'): () => string {
  let n = 0;
  return () => `${prefix}-${++n}`;
}

function source(config: ReturnType<typeof resolveFeedbackConfig>, index: number): ResolvedFeedbackSource {
  if (!config.enabled) throw new Error('expected enabled config');
  const resolved = config.sources[index];
  if (!resolved) throw new Error(`no source at ${index}`);
  return resolved;
}

describe('resolveFeedbackConfig', () => {
  it('is disabled without feedback.enabled === true', () => {
    expect(resolveFeedbackConfig(undefined)).toEqual({ enabled: false });
    expect(resolveFeedbackConfig(null)).toEqual({ enabled: false });
    expect(resolveFeedbackConfig({})).toEqual({ enabled: false });
    expect(resolveFeedbackConfig({ feedback: {} })).toEqual({ enabled: false });
    expect(resolveFeedbackConfig({ feedback: { enabled: 'yes' as unknown as boolean } })).toEqual({ enabled: false });
  });

  it('starts with the manual source and uses defaults', () => {
    const config = resolveFeedbackConfig({ feedback: { enabled: true } });
    expect(config).toEqual({
      enabled: true,
      similarity: DEFAULT_SIMILARITY,
      labels: [],
      sources: [{ id: 'manual', kind: 'manual', label: 'Manual', valid: true, error: null, consent: 'customer-agreed' }],
    });
  });

  it('refuses a per-item tracker source and the reserved "manual" id, and clamps similarity', () => {
    const config = resolveFeedbackConfig({
      feedback: {
        enabled: true,
        similarity: 5,
        sources: [
          { id: 'public-issues', kind: 'tracker', tracker: 'github', repo: 'acme/app', label: 'feedback', consent: 'per-item' },
          { id: 'manual', kind: 'file', path: '/tmp/x.jsonl' },
        ],
      },
    });
    if (!config.enabled) throw new Error('expected enabled');
    expect(config.similarity).toBe(0.9);
    expect(config.sources[0]?.id).toBe('manual');
    expect(config.sources[0]?.valid).toBe(true);
    expect(config.sources[1]).toMatchObject({ id: 'public-issues', valid: false });
    expect(config.sources[1]?.error).toMatch(/source-terms/);
    expect(config.sources[2]).toMatchObject({ id: 'manual', valid: false });
    expect(config.sources[2]?.error).toMatch(/reserved/);
  });

  it('clamps a low similarity and ignores a non-number', () => {
    expect(resolveFeedbackConfig({ feedback: { enabled: true, similarity: 0 } })).toMatchObject({ similarity: 0.1 });
    expect(resolveFeedbackConfig({ feedback: { enabled: true, similarity: Number.NaN } })).toMatchObject({ similarity: DEFAULT_SIMILARITY });
    expect(resolveFeedbackConfig({ feedback: { enabled: true, similarity: 0.5 } })).toMatchObject({ similarity: 0.5 });
  });

  it('keeps at most ten valid labels of 1-50 characters', () => {
    const labels = ['customer-feedback', '', 'x'.repeat(51), ...Array.from({ length: 12 }, (_, i) => `l${i}`)];
    const config = resolveFeedbackConfig({ feedback: { enabled: true, labels } });
    if (!config.enabled) throw new Error('expected enabled');
    expect(config.labels).toHaveLength(10);
    expect(config.labels[0]).toBe('customer-feedback');
  });

  it('resolves valid file and tracker sources', () => {
    const config = resolveFeedbackConfig({
      feedback: {
        enabled: true,
        sources: [
          { id: 'support-export', kind: 'file', path: '~/exports/support.jsonl' },
          { id: 'public-issues', kind: 'tracker', tracker: 'github', repo: 'acme/app-feedback', label: 'feedback', consent: 'source-terms' },
          { id: 'linear-feedback', kind: 'tracker', tracker: 'linear', team: 'CUST', label: 'feedback', consent: 'source-terms' },
        ],
      },
    });
    expect(source(config, 1)).toMatchObject({ id: 'support-export', kind: 'file', valid: true, error: null, consent: 'per-item', path: '~/exports/support.jsonl' });
    expect(source(config, 2)).toMatchObject({ kind: 'tracker', tracker: 'github', owner: 'acme', repo: 'app-feedback', trackerLabel: 'feedback', valid: true, consent: 'source-terms' });
    expect(source(config, 3)).toMatchObject({ kind: 'tracker', tracker: 'linear', team: 'CUST', valid: true });
  });

  it.each([
    ['a bad id', { id: 'Bad_Id', kind: 'file', path: '/x' }, /id must match/],
    ['an unknown kind', { id: 'x', kind: 'email' }, /kind must be/],
    ['a file without path', { id: 'x', kind: 'file' }, /path/],
    ['an unknown tracker', { id: 'x', kind: 'tracker', tracker: 'jira', label: 'l', consent: 'source-terms' }, /github or linear/],
    ['github without owner/repo', { id: 'x', kind: 'tracker', tracker: 'github', repo: 'acme', label: 'l', consent: 'source-terms' }, /owner\/repo/],
    ['linear without team', { id: 'x', kind: 'tracker', tracker: 'linear', label: 'l', consent: 'source-terms' }, /team/],
    ['a tracker without label', { id: 'x', kind: 'tracker', tracker: 'github', repo: 'a/b', consent: 'source-terms' }, /label/],
    ['a tracker without consent', { id: 'x', kind: 'tracker', tracker: 'github', repo: 'a/b', label: 'l' }, /source-terms/],
    ['an unknown consent', { id: 'x', kind: 'file', path: '/x', consent: 'always' }, /consent must be/],
  ])('refuses %s', (_name, raw, error) => {
    const resolved = source(resolveFeedbackConfig({ feedback: { enabled: true, sources: [raw] } }), 1);
    expect(resolved.valid).toBe(false);
    expect(resolved.error).toMatch(error);
  });

  it('refuses a duplicate id and ignores sources beyond ten', () => {
    const sources = Array.from({ length: 12 }, (_, i) => ({ id: i === 1 ? 's0' : `s${i}`, kind: 'file', path: `/f${i}` }));
    const config = resolveFeedbackConfig({ feedback: { enabled: true, sources } });
    if (!config.enabled) throw new Error('expected enabled');
    expect(config.sources).toHaveLength(11);
    expect(config.sources[1]?.valid).toBe(true);
    expect(config.sources[2]).toMatchObject({ id: 's0', valid: false });
    expect(config.sources[2]?.error).toMatch(/another source/);
  });

  it('never throws on malformed values', () => {
    const malformed = { enabled: true, sources: 'nope', labels: 'x' } as unknown as ProjectFeedbackConfig;
    expect(resolveFeedbackConfig({ feedback: malformed })).toMatchObject({ enabled: true, sources: [{ id: 'manual' }], labels: [] });
    const nullEntry = { enabled: true, sources: [null] } as unknown as ProjectFeedbackConfig;
    const config = resolveFeedbackConfig({ feedback: nullEntry });
    expect(source(config, 1).valid).toBe(false);
  });
});

describe('redactFeedbackExcerpt', () => {
  it('removes secrets, e-mail, phone numbers and URL queries', () => {
    const key = 'sk-' + 'ant-' + 'api03-' + 'A1b2C3d4E5f6G7h8I9j0';
    const text = `My key ${key} leaked.\nMail alice@example.com or call +1 (555) 123-4567.   See https://x.test/p?token=abc now`;
    const out = redactFeedbackExcerpt(text);
    expect(out).toContain('[email]');
    expect(out).toContain('[phone]');
    expect(out).toContain('https://x.test/p');
    expect(out).not.toContain(key);
    expect(out).not.toContain('alice@example.com');
    expect(out).not.toContain('555');
    expect(out).not.toContain('4567');
    expect(out).not.toContain('token=abc');
    expect(out).not.toMatch(/\s{2,}|\n/);
  });

  it('replaces e-mail addresses next to each other and inside text', () => {
    expect(redactFeedbackExcerpt('a.b+c@ex-ample.co.uk,bob@test.io and x@y and @lone')).toBe('[email],[email] and x@y and @lone');
  });

  it('scans long address-like runs with and without an @ in linear time', () => {
    const started = performance.now();
    expect(redactFeedbackExcerpt('a'.repeat(20_000))).toHaveLength(1000);
    const out = redactFeedbackExcerpt(`${'a'.repeat(19_000)}@${'b'.repeat(900)}`);
    expect(performance.now() - started).toBeLessThan(150);
    expect(out.endsWith('…')).toBe(true);
    expect(out).not.toContain('[email]');
  });

  it('keeps short digit runs', () => {
    expect(redactFeedbackExcerpt('Version 2026-12-14 broke')).toBe('Version 2026-12-14 broke');
  });

  it('cuts a long input to exactly 1,000 characters ending in …', () => {
    const text = 'word '.repeat(600);
    expect(text.length).toBe(3000);
    const out = redactFeedbackExcerpt(text);
    expect(out).toHaveLength(1000);
    expect(out.endsWith('…')).toBe(true);
  });
});

describe('manualExternalId', () => {
  it('is manual- plus 16 hex characters and stable for the same excerpt', () => {
    const id = manualExternalId('same text');
    expect(id).toMatch(/^manual-[0-9a-f]{16}$/);
    expect(manualExternalId('same text')).toBe(id);
    expect(manualExternalId('other text')).not.toBe(id);
  });
});

describe('similarityTokens and jaccard', () => {
  it('scores the D-5 example 0.4', () => {
    const a = similarityTokens('The export button does not work');
    const b = similarityTokens('Export to CSV button broken');
    expect(a).toEqual(new Set(['export', 'button', 'work']));
    expect(b).toEqual(new Set(['export', 'csv', 'button', 'broken']));
    expect(jaccard(a, b)).toBe(0.4);
  });

  it('drops placeholders and a plural s but keeps ss', () => {
    expect(similarityTokens('[email] [phone] [REDACTED_API_KEY] exports access')).toEqual(new Set(['export', 'access']));
  });

  it('is 0 for two empty sets', () => {
    expect(jaccard(new Set(), new Set())).toBe(0);
  });
});

describe('assignToProposals', () => {
  const now = '2026-12-14T00:00:00.000Z';

  function baseState(): FeedbackStoreState {
    return {
      v: 1,
      projectKey: 'acme',
      items: [item('a', 'The export button does not work')],
      proposals: [proposal('p-open', ['a'])],
    };
  }

  it('joins a similar item, opens a proposal for an unrelated one, and is deterministic', () => {
    const state = baseState();
    const snapshot = structuredClone(state);
    const newItems = [item('b', 'Export to CSV button broken'), item('c', 'Dark mode please')];
    const first = assignToProposals(state, newItems, 0.3, now, counter());
    const second = assignToProposals(state, newItems, 0.3, now, counter());
    expect(second).toEqual(first);
    expect(state).toEqual(snapshot);
    expect(first.items.map((i) => i.id)).toEqual(['a', 'b', 'c']);
    expect(first.proposals).toHaveLength(2);
    expect(first.proposals[0]).toMatchObject({ id: 'p-open', itemIds: ['a', 'b'], updatedAt: now });
    expect(first.proposals[1]).toMatchObject({ id: 'new-1', status: 'open', itemIds: ['c'], createdAt: now, updatedAt: now });
    // Applying the result again changes nothing.
    expect(assignToProposals(first, newItems, 0.3, now, counter('again'))).toEqual(first);
  });

  it('never places items in dismissed or converted proposals', () => {
    const state: FeedbackStoreState = {
      v: 1,
      projectKey: 'acme',
      items: [item('a', 'The export button does not work'), item('d', 'The export button does not work')],
      proposals: [
        proposal('p-dismissed', ['a'], { status: 'dismissed', dismissal: { at: now, by: 'operator', reason: null } }),
        proposal('p-converted', ['d'], { status: 'converted' }),
      ],
    };
    const next = assignToProposals(state, [item('b', 'Export to CSV button broken')], 0.3, now, counter());
    expect(next.proposals[0]?.itemIds).toEqual(['a']);
    expect(next.proposals[1]?.itemIds).toEqual(['d']);
    expect(next.proposals[2]).toMatchObject({ id: 'new-1', itemIds: ['b'] });
  });

  it('never joins a proposal whose conversion is uncertain', () => {
    const state: FeedbackStoreState = {
      v: 1,
      projectKey: 'acme',
      items: [item('a', 'The export button does not work'), item('d', 'The export button does not work')],
      proposals: [
        proposal('p-creating', ['a'], { conversion: { state: 'creating', attempt: 1, startedAt: now, by: 'operator' } }),
        proposal('p-failed', ['d'], { conversion: { state: 'failed', attempt: 1, failedAt: now, by: 'operator', definitive: false, error: 'timeout' } }),
      ],
    };
    const next = assignToProposals(state, [item('b', 'Export to CSV button broken')], 0.3, now, counter());
    expect(next.proposals.map((p) => p.itemIds)).toEqual([['a'], ['d'], ['b']]);
    expect(isConversionUncertain(state.proposals[0]?.conversion ?? null)).toBe(true);
    expect(isConversionUncertain({ state: 'failed', attempt: 1, failedAt: now, by: 'operator', definitive: true, error: 'x' })).toBe(false);
    expect(isConversionUncertain(null)).toBe(false);
  });

  it('breaks a tie by earlier createdAt, then smaller id', () => {
    const state: FeedbackStoreState = {
      v: 1,
      projectKey: 'acme',
      items: [item('x', 'Export button broken'), item('y', 'Export button broken'), item('z', 'Export button broken')],
      proposals: [
        proposal('p-late', ['x'], { createdAt: '2026-12-03T00:00:00.000Z' }),
        proposal('p-b', ['y'], { createdAt: '2026-12-02T00:00:00.000Z' }),
        proposal('p-a', ['z'], { createdAt: '2026-12-02T00:00:00.000Z' }),
      ],
    };
    const next = assignToProposals(state, [item('n', 'Export button broken')], 0.3, now, counter());
    expect(next.proposals.find((p) => p.id === 'p-a')?.itemIds).toEqual(['z', 'n']);
    expect(next.proposals.find((p) => p.id === 'p-b')?.itemIds).toEqual(['y']);
  });

  it('ignores purged members and lets later batch items join a new proposal', () => {
    const state: FeedbackStoreState = {
      v: 1,
      projectKey: 'acme',
      items: [item('a', null, { purgedAt: now, purgedBy: 'operator' })],
      proposals: [proposal('p-open', ['a'])],
    };
    const newItems = [
      item('m2', 'Export to CSV button broken', { receivedAt: '2026-12-05T00:00:00.000Z' }),
      item('m1', 'The export button does not work', { receivedAt: '2026-12-04T00:00:00.000Z' }),
    ];
    const next = assignToProposals(state, newItems, 0.3, now, counter());
    expect(next.proposals[0]?.itemIds).toEqual(['a']);
    expect(next.proposals[1]).toMatchObject({ id: 'new-1', itemIds: ['m1', 'm2'] });
  });
});

describe('deriveProposalTitle', () => {
  it('takes the first sentence of the earliest excerpt', () => {
    expect(deriveProposalTitle(['The export is broken. It fails daily.', 'Other'], 2)).toBe('The export is broken');
  });

  it('cuts at a word boundary to at most 80 characters', () => {
    const title = deriveProposalTitle(['word '.repeat(40)], 1);
    expect(title.length).toBeLessThanOrEqual(80);
    expect(title.endsWith('word…')).toBe(true);
  });

  it('names the item count without an excerpt', () => {
    expect(deriveProposalTitle([], 3)).toBe('Customer feedback (3 items)');
  });
});

describe('buildProposalIssueBody', () => {
  it('fences an excerpt containing three backticks with four', () => {
    expect(fenceFor('plain')).toBe('```');
    expect(fenceFor('run ``` this')).toBe('````');
  });

  it('lists at most 20 items and ends with the marker line', () => {
    const items = Array.from({ length: 25 }, (_, i) => item(`i${String(i).padStart(2, '0')}`, `Excerpt number ${i}`, {
      sourceId: i % 2 === 0 ? 'manual' : 'support-export',
      receivedAt: `2026-11-${String(i + 1).padStart(2, '0')}T10:00:00.000Z`,
      url: i % 2 === 0 ? null : `https://support.test/t/${i}`,
    }));
    const body = buildProposalIssueBody({ proposalId: 'prop-1', projectKey: 'acme', items });
    const lines = body.split('\n');
    expect(lines.filter((line) => line.startsWith('### '))).toHaveLength(20);
    expect(body).toContain('…and 5 more item(s) in Overdeck.');
    expect(lines.at(-1)).toBe(markerLine('prop-1'));
    expect(lines[0]).toBe('Proposed from customer feedback in Overdeck (project acme, proposal prop-1). 25 feedback item(s) from manual, support-export.');
    expect(body).toContain('### 1. manual · ext-i00\nReceived 2026-11-01 · consent: customer-agreed (recorded 2026-12-01) · source: manual submission\n```text\nExcerpt number 0\n```');
    expect(body).toContain('source: https://support.test/t/1');
  });

  it('skips purged items and fences backticks', () => {
    const items = [
      item('a', 'Use ``` here', { sourceId: 'support-export' }),
      item('b', null, { purgedAt: '2026-12-02T00:00:00.000Z', purgedBy: 'operator' }),
    ];
    const body = buildProposalIssueBody({ proposalId: 'p', projectKey: 'acme', items });
    expect(body).toContain('1 feedback item(s) from support-export.');
    expect(body).toContain('source: no link\n````text\nUse ``` here\n````');
    expect(body).not.toContain('more item(s)');
    expect(body.endsWith('\nOverdeck-Feedback-Proposal: p')).toBe(true);
  });
});
