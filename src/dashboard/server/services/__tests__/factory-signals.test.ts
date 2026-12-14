import { describe, expect, it, vi } from 'vitest';
import {
  resolveFeedbackConfig,
  type FeedbackStoreState,
  type ProjectFeedbackConfig,
  type StoredFeedbackItem,
  type StoredProposal,
} from '../../../../lib/cloister/factory-signals-model.js';
import type { FeedbackAuditLine } from '../../../../lib/cloister/factory-signals-store.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import type { Principal, TeamAccessDeps } from '../../team-access.js';
import type { SourceEntry, SourceRead } from '../factory-signals-sources.js';
import {
  importFeedback,
  previewSource,
  purgeSource,
  readFeedbackView,
  submitManualFeedback,
  type SignalsDeps,
} from '../factory-signals.js';

const operator: Principal = { kind: 'operator' };
const editor: Principal = { kind: 'member', tokenId: 't', userId: 'u', orgId: 'o', login: 'eve' };
const owner: Principal = { kind: 'member', tokenId: 't', userId: 'u2', orgId: 'o', login: 'olga' };

const FEEDBACK: ProjectFeedbackConfig = {
  enabled: true,
  similarity: 0.3,
  sources: [
    { id: 'support-export', kind: 'file', path: '/data/support.jsonl', consent: 'per-item' },
    { id: 'public-issues', kind: 'tracker', tracker: 'github', repo: 'acme/feedback', label: 'feedback', consent: 'source-terms' },
  ],
};

/** Member `u2` (olga) is an owner; member `u` (eve) holds `role`. */
function access(role: 'viewer' | 'editor' = 'viewer'): TeamAccessDeps {
  return {
    effectiveRole: (_org, userId) => ({ fresh: true, linked: true, role: userId === 'u2' ? 'owner' : role }),
    projectExists: () => true,
    issueProject: () => null,
    agentIssue: () => null,
  };
}

interface Harness {
  deps: Partial<SignalsDeps>;
  state(): FeedbackStoreState;
  writes: FeedbackStoreState[];
  audits: FeedbackAuditLine[];
  logs: string[];
  readState: ReturnType<typeof vi.fn>;
  readSource: ReturnType<typeof vi.fn>;
}

function harness(options: { feedback?: ProjectFeedbackConfig | undefined; initial?: FeedbackStoreState; entries?: SourceEntry[]; read?: SourceRead } = {}): Harness {
  let current: FeedbackStoreState = structuredClone(options.initial ?? { v: 1, projectKey: 'acme', items: [], proposals: [] });
  const writes: FeedbackStoreState[] = [];
  const audits: FeedbackAuditLine[] = [];
  const logs: string[] = [];
  let ids = 0;
  let clock = 0;
  const project = { name: 'Acme', path: '/repo/acme', feedback: 'feedback' in options ? options.feedback : FEEDBACK } as ProjectConfig;
  const readState = vi.fn(async () => ({ kind: 'ok' as const, state: structuredClone(current) }));
  const readSource = vi.fn(async (): Promise<SourceRead> => options.read ?? { status: 'ok', entries: options.entries ?? [], invalidLines: [], truncated: false });
  const deps: Partial<SignalsDeps> = {
    config: (key) => (key === 'acme' ? { project, feedback: resolveFeedbackConfig(project) } : null),
    access: () => access(),
    readState,
    writeState: vi.fn(async (state: FeedbackStoreState) => { current = structuredClone(state); writes.push(structuredClone(state)); }),
    appendAudit: vi.fn(async (_key: string, line: FeedbackAuditLine) => { audits.push(line); }),
    readSource,
    now: () => `2026-12-14T00:00:${String(clock++).padStart(2, '0')}.000Z`,
    newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`,
    log: (line) => { logs.push(line); },
  };
  return { deps, state: () => current, writes, audits, logs, readState, readSource };
}

function storedItem(id: string, overrides: Partial<StoredFeedbackItem> = {}): StoredFeedbackItem {
  const sourceId = overrides.sourceId ?? 'support-export';
  const externalId = overrides.externalId ?? id;
  return {
    id, key: `${sourceId}\u0000${externalId}`, sourceId, externalId, url: null, receivedAt: null,
    importedAt: '2026-12-01T00:00:00.000Z', importedBy: 'operator',
    consent: { basis: 'customer-agreed', recordedAt: '2026-12-01T00:00:00.000Z', recordedBy: 'operator' },
    excerpt: `excerpt ${id}`, purgedAt: null, purgedBy: null, ...overrides,
  };
}

function storedProposal(id: string, itemIds: string[], overrides: Partial<StoredProposal> = {}): StoredProposal {
  return { id, status: 'open', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', itemIds, conversion: null, dismissal: null, ...overrides };
}

const KEY = 'sk-' + 'ant-' + 'api03-' + 'Q1w2E3r4T5y6U7i8';
const entries: SourceEntry[] = [
  { externalId: 't-1', text: `The export button does not work. alice@example.com ${KEY}`, url: 'https://support.test/t/1', receivedAt: '2026-12-02T00:00:00.000Z', consent: true },
  { externalId: 't-2', text: 'Export to CSV button broken', url: null, receivedAt: '2026-12-03T00:00:00.000Z', consent: true },
  { externalId: 't-3', text: 'Dark mode please', url: null, receivedAt: null, consent: null },
];

describe('factory-signals intake', () => {
  describe('authorization and opt-in', () => {
    it('denies an editor before any store read', async () => {
      const h = harness();
      const deps = { ...h.deps, access: () => access('editor') };
      expect(await readFeedbackView('acme', editor, deps)).toEqual({ status: 'denied', reason: 'role-too-low', httpStatus: 403 });
      expect(await importFeedback('acme', 'support-export', ['t-1'], editor, deps)).toMatchObject({ status: 'denied' });
      expect(h.readState).not.toHaveBeenCalled();
      expect(h.readSource).not.toHaveBeenCalled();
    });

    it('lets a member owner read', async () => {
      const h = harness();
      expect(await readFeedbackView('acme', owner, h.deps)).toMatchObject({ status: 'ok', view: { enabled: true } });
    });

    it('answers not-found for an unknown project and disabled without the opt-in, reading no store', async () => {
      const h = harness({ feedback: undefined });
      expect(await readFeedbackView('nope', operator, h.deps)).toEqual({ status: 'not-found' });
      expect(await readFeedbackView('acme', operator, h.deps)).toEqual({ status: 'ok', view: { projectKey: 'acme', enabled: false } });
      expect(await previewSource('acme', 'support-export', operator, h.deps)).toEqual({ status: 'disabled' });
      expect(await submitManualFeedback('acme', { text: 'x', consent: true }, operator, h.deps)).toEqual({ status: 'disabled' });
      expect(await purgeSource('acme', 'support-export', operator, h.deps)).toEqual({ status: 'disabled' });
      expect(h.readState).not.toHaveBeenCalled();
    });

    it('answers store-unreadable without writing', async () => {
      const h = harness({ entries });
      const deps = { ...h.deps, readState: vi.fn(async () => ({ kind: 'unreadable' as const })) };
      expect(await readFeedbackView('acme', operator, deps)).toEqual({ status: 'unavailable', reason: 'store-unreadable' });
      expect(await importFeedback('acme', 'support-export', ['t-1'], operator, deps)).toEqual({ status: 'unavailable', reason: 'store-unreadable' });
      expect(h.writes).toHaveLength(0);
    });
  });

  describe('previewSource', () => {
    it('returns redacted excerpts with the four states and writes nothing', async () => {
      const h = harness({
        entries: [...entries, { externalId: 't-4', text: 'Already gone', url: null, receivedAt: null, consent: true }],
        initial: {
          v: 1, projectKey: 'acme',
          items: [storedItem('i-2', { externalId: 't-2' }), storedItem('i-4', { externalId: 't-4', excerpt: null, purgedAt: 't', purgedBy: 'operator' })],
          proposals: [storedProposal('p-1', ['i-2'])],
        },
      });
      const preview = await previewSource('acme', 'support-export', operator, h.deps);
      if (preview.status !== 'ok') throw new Error(`unexpected ${preview.status}`);
      expect(preview.entries.map((entry) => [entry.externalId, entry.state, entry.consent])).toEqual([
        ['t-1', 'new', 'given'],
        ['t-2', 'duplicate', 'given'],
        ['t-3', 'no-consent', 'missing'],
        ['t-4', 'purged', 'given'],
      ]);
      expect(preview.entries[0]?.excerpt).toContain('[email]');
      expect(JSON.stringify(preview)).not.toContain('alice@example.com');
      expect(JSON.stringify(preview)).not.toContain(KEY);
      expect(h.writes).toHaveLength(0);
      expect(h.audits).toHaveLength(0);
    });

    it('marks every entry source-terms for a source-terms source', async () => {
      const h = harness({ entries: [entries[2] as SourceEntry] });
      const preview = await previewSource('acme', 'public-issues', operator, h.deps);
      expect(preview).toMatchObject({ status: 'ok', entries: [{ consent: 'source-terms', state: 'new' }] });
    });

    it('refuses unknown, manual and invalid sources and passes on an unavailable read', async () => {
      const invalid: ProjectFeedbackConfig = { enabled: true, sources: [{ id: 'broken', kind: 'file' }] };
      const h = harness({ feedback: invalid });
      expect(await previewSource('acme', 'nope', operator, h.deps)).toEqual({ status: 'refused', reason: 'unknown-source' });
      expect(await previewSource('acme', 'manual', operator, h.deps)).toEqual({ status: 'refused', reason: 'unknown-source' });
      expect(await previewSource('acme', 'broken', operator, h.deps)).toEqual({ status: 'refused', reason: 'invalid-source' });
      const missing = harness({ read: { status: 'unavailable', reason: 'source-missing' } });
      expect(await previewSource('acme', 'support-export', operator, missing.deps)).toEqual({ status: 'unavailable', reason: 'source-missing' });
    });
  });

  describe('importFeedback', () => {
    it('stores only the selected entries with provenance and one audit line', async () => {
      const h = harness({ entries });
      const result = await importFeedback('acme', 'support-export', ['t-1', 't-2'], operator, h.deps);
      expect(result).toMatchObject({ status: 'ok', duplicates: [], refused: [] });
      expect(h.writes).toHaveLength(1);
      const state = h.state();
      expect(state.items).toHaveLength(2);
      for (const item of state.items) {
        expect(item).toMatchObject({ sourceId: 'support-export', importedBy: 'operator', consent: { basis: 'customer-agreed', recordedBy: 'operator' } });
        expect(item.importedAt).toMatch(/^2026-12-14/);
      }
      expect(state.items.map((item) => item.externalId)).toEqual(['t-1', 't-2']);
      expect(state.items[0]?.excerpt).toContain('[email]');
      expect(JSON.stringify(state)).not.toContain('alice@example.com');
      expect(JSON.stringify(state)).not.toContain(KEY);
      // The two similar items share one proposal (D-6).
      expect(state.proposals).toHaveLength(1);
      expect(h.audits).toEqual([expect.objectContaining({ action: 'import', outcome: 'ok', sourceId: 'support-export', count: 2 })]);
      expect(JSON.stringify(h.audits)).not.toContain('export button');
      expect(h.logs.join('\n')).not.toMatch(/export button|alice/);
    });

    it('refuses an entry without consent from a per-item source and stores nothing', async () => {
      const h = harness({ entries });
      expect(await importFeedback('acme', 'support-export', ['t-3'], operator, h.deps)).toEqual({
        status: 'ok', imported: [], duplicates: [], refused: [{ externalId: 't-3', reason: 'no-consent' }],
      });
      expect(h.writes).toHaveLength(0);
      expect(h.state().items).toHaveLength(0);
    });

    it('accepts every entry of a source-terms source with that basis', async () => {
      const h = harness({ entries });
      await importFeedback('acme', 'public-issues', ['t-3'], operator, h.deps);
      expect(h.state().items[0]?.consent.basis).toBe('source-terms');
    });

    it('reports duplicates, purged and unknown IDs and changes nothing for them', async () => {
      const h = harness({
        entries,
        initial: {
          v: 1, projectKey: 'acme',
          items: [storedItem('i-1', { externalId: 't-1' }), storedItem('i-2', { externalId: 't-2', excerpt: null, purgedAt: 't', purgedBy: 'operator' })],
          proposals: [storedProposal('p-1', ['i-1'])],
        },
      });
      const result = await importFeedback('acme', 'support-export', ['t-1', 't-2', 'zzz'], operator, h.deps);
      expect(result).toEqual({
        status: 'ok', imported: [], duplicates: ['i-1'],
        refused: [{ externalId: 't-2', reason: 'purged' }, { externalId: 'zzz', reason: 'not-found' }],
      });
      expect(h.writes).toHaveLength(0);
      expect(h.audits).toEqual([expect.objectContaining({ action: 'import', outcome: 'duplicate', count: 0 })]);
    });

    it('refuses store-full past 2,000 open items', async () => {
      const items = Array.from({ length: 2000 }, (_, i) => storedItem(`i-${i}`, { externalId: `x-${i}` }));
      const h = harness({ entries, initial: { v: 1, projectKey: 'acme', items, proposals: [storedProposal('p-1', items.map((item) => item.id))] } });
      expect(await importFeedback('acme', 'support-export', ['t-1'], operator, h.deps)).toEqual({ status: 'refused', reason: 'store-full' });
      expect(h.writes).toHaveLength(0);
    });
  });

  describe('submitManualFeedback', () => {
    it('refuses without consent and stores nothing', async () => {
      const h = harness();
      expect(await submitManualFeedback('acme', { text: 'Please add export', consent: false }, operator, h.deps)).toEqual({ status: 'refused', reason: 'consent-required' });
      expect(await submitManualFeedback('acme', { text: '   ', consent: true }, operator, h.deps)).toEqual({ status: 'refused', reason: 'empty-text' });
      expect(await submitManualFeedback('acme', { text: 'x'.repeat(20_001), consent: true }, operator, h.deps)).toEqual({ status: 'refused', reason: 'too-long' });
      expect(h.readState).not.toHaveBeenCalled();
      expect(h.writes).toHaveLength(0);
    });

    it('stores a redacted manual item and treats the same text as a duplicate', async () => {
      const h = harness();
      const first = await submitManualFeedback('acme', { text: `Export fails for bob@example.com ${KEY}`, consent: true, reference: 'https://crm.test/c/9', receivedAt: '2026-12-10' }, owner, h.deps);
      if (first.status !== 'ok') throw new Error(`unexpected ${first.status}`);
      expect(first.duplicate).toBe(false);
      const item = h.state().items[0];
      expect(item).toMatchObject({ sourceId: 'manual', url: 'https://crm.test/c/9', receivedAt: '2026-12-10T00:00:00.000Z', importedBy: 'olga', consent: { basis: 'customer-agreed', recordedBy: 'olga' } });
      expect(item?.externalId).toMatch(/^manual-[0-9a-f]{16}$/);
      expect(JSON.stringify(h.state())).not.toContain('bob@example.com');
      expect(h.state().proposals[0]?.id).toBe(first.proposalId);

      const second = await submitManualFeedback('acme', { text: `Export fails for bob@example.com ${KEY}`, consent: true }, owner, h.deps);
      expect(second).toEqual({ status: 'ok', itemId: first.itemId, duplicate: true, proposalId: first.proposalId });
      expect(h.writes).toHaveLength(1);
      expect(h.audits.map((line) => line.outcome)).toEqual(['ok', 'duplicate']);
    });
  });

  describe('purgeSource', () => {
    it('empties excerpts, dismisses an emptied open proposal and keeps a converted issue', async () => {
      const issue = { issueId: 'ACME-7', ref: '#7', url: 'https://github.com/acme/app/issues/7', title: 'Export', tracker: 'github' as const };
      const h = harness({
        initial: {
          v: 1, projectKey: 'acme',
          items: [
            storedItem('i-1', { externalId: 't-1' }),
            storedItem('i-2', { externalId: 't-2' }),
            storedItem('i-3', { sourceId: 'manual', externalId: 'manual-abc' }),
          ],
          proposals: [
            storedProposal('p-open', ['i-1']),
            storedProposal('p-done', ['i-2', 'i-3'], {
              status: 'converted',
              conversion: { state: 'created', attempt: 1, createdAt: 't', by: 'operator', recovered: false, issue },
            }),
          ],
        },
      });
      expect(await purgeSource('acme', 'support-export', operator, h.deps)).toEqual({ status: 'ok', purged: 2, dismissedProposals: ['p-open'] });
      const state = h.state();
      for (const item of state.items.filter((entry) => entry.sourceId === 'support-export')) {
        expect(item.excerpt).toBeNull();
        expect(item.purgedAt).not.toBeNull();
        expect(item.purgedBy).toBe('operator');
      }
      expect(state.items.find((item) => item.id === 'i-2')).toMatchObject({ sourceId: 'support-export', externalId: 't-2' });
      expect(state.items.find((item) => item.id === 'i-3')?.excerpt).toBe('excerpt i-3');
      expect(state.proposals[0]).toMatchObject({ status: 'dismissed', itemIds: [], dismissal: { reason: 'source-removed', by: 'operator' } });
      expect(state.proposals[1]).toMatchObject({ status: 'converted', itemIds: ['i-2', 'i-3'] });
      expect(state.proposals[1]?.conversion).toMatchObject({ state: 'created', issue: { url: issue.url } });
      expect(h.audits).toEqual([expect.objectContaining({ action: 'purge-source', outcome: 'ok', sourceId: 'support-export', count: 2 })]);

      const view = await readFeedbackView('acme', operator, h.deps);
      if (view.status !== 'ok' || !view.view.enabled) throw new Error('expected an enabled view');
      expect(view.view.sources.find((source) => source.id === 'support-export')).toMatchObject({ configured: true, itemCount: 0, purgedCount: 2 });
    });

    it('keeps an open proposal that still holds items from other sources', async () => {
      const h = harness({
        initial: {
          v: 1, projectKey: 'acme',
          items: [storedItem('i-1'), storedItem('i-2', { sourceId: 'manual', externalId: 'manual-x' })],
          proposals: [storedProposal('p-open', ['i-1', 'i-2'])],
        },
      });
      expect(await purgeSource('acme', 'support-export', operator, h.deps)).toMatchObject({ status: 'ok', dismissedProposals: [] });
      expect(h.state().proposals[0]).toMatchObject({ status: 'open', itemIds: ['i-2'] });
    });

    it('refuses a source with no stored items', async () => {
      const h = harness();
      expect(await purgeSource('acme', 'support-export', operator, h.deps)).toEqual({ status: 'refused', reason: 'no-items' });
      expect(h.writes).toHaveLength(0);
    });
  });

  describe('readFeedbackView', () => {
    it('derives titles, lists unconfigured sources and counts proposals', async () => {
      const h = harness({
        initial: {
          v: 1, projectKey: 'acme',
          items: [
            storedItem('i-1', { excerpt: 'The export button does not work. Really.', receivedAt: '2026-12-02T00:00:00.000Z' }),
            storedItem('i-2', { sourceId: 'old-source', externalId: 'o-1' }),
          ],
          proposals: [
            storedProposal('p-1', ['i-1'], { conversion: { state: 'failed', attempt: 1, failedAt: 't', by: 'operator', definitive: false, error: 'timeout' } }),
            storedProposal('p-2', ['i-2'], { status: 'dismissed', dismissal: { at: 't', by: 'operator', reason: null } }),
          ],
        },
      });
      const view = await readFeedbackView('acme', operator, h.deps);
      if (view.status !== 'ok' || !view.view.enabled) throw new Error('expected an enabled view');
      expect(view.view.proposals[0]).toMatchObject({ id: 'p-1', title: 'The export button does not work', uncertain: true });
      expect(view.view.proposals[0]?.items[0]).not.toHaveProperty('key');
      expect(view.view.proposals[0]).not.toHaveProperty('itemIds');
      expect(view.view.sources.map((source) => [source.id, source.configured])).toEqual([
        ['manual', true], ['support-export', true], ['public-issues', true], ['old-source', false],
      ]);
      expect(view.view.counts).toEqual({ open: 1, converted: 0, dismissed: 1, items: 2 });
    });
  });
});
