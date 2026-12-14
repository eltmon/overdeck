import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resolveFeedbackConfig,
  type FeedbackStoreState,
  type ProjectFeedbackConfig,
  type StoredFeedbackItem,
  type StoredProposal,
} from '../../../../lib/cloister/factory-signals-model.js';
import {
  appendFeedbackAudit,
  customerFeedbackDir,
  readFeedbackAudit,
  readFeedbackState,
  writeFeedbackState,
  type FeedbackAuditLine,
} from '../../../../lib/cloister/factory-signals-store.js';
import { GitHubApiError } from '../../../../lib/errors.js';
import type { Issue, IssueTracker, NewIssue } from '../../../../lib/tracker/interface.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import type { Principal, TeamAccessDeps } from '../../team-access.js';
import type { SourceEntry, SourceRead } from '../factory-signals-sources.js';
import {
  dismissProposal,
  importFeedback,
  previewSource,
  proposeIssue,
  purgeSource,
  readFeedbackView,
  splitProposal,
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
    trackerType: () => 'github',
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

  describe('audit and uncertain conversions', () => {
    it('returns the committed result and logs when the audit append fails', async () => {
      const h = harness({ entries });
      const deps = { ...h.deps, appendAudit: vi.fn(async () => { throw new Error('ENOSPC'); }) };
      const result = await importFeedback('acme', 'support-export', ['t-1'], operator, deps);
      expect(result).toMatchObject({ status: 'ok', imported: [expect.any(String)] });
      expect(h.state().items).toHaveLength(1);
      expect(h.logs.at(-1)).toMatch(/^\[feedback\] import acme ok .*audit-append-failed$/);
    });

    it('refuses to split a proposal whose conversion is uncertain', async () => {
      const proposalId = '00000000-0000-4000-8000-0000000000aa';
      const h = harness({
        initial: {
          v: 1, projectKey: 'acme',
          items: [storedItem('i-1'), storedItem('i-2', { externalId: 'two' })],
          proposals: [storedProposal(proposalId, ['i-1', 'i-2'], {
            conversion: { state: 'failed', attempt: 1, failedAt: 't', by: 'operator', definitive: false, error: 'timeout' },
          })],
        },
      });
      expect(await splitProposal('acme', proposalId, ['i-2'], operator, h.deps)).toEqual({ status: 'refused', reason: 'conversion-uncertain' });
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
      expect(view.view.tracker).toBe('github');
    });
  });
});

// ─── Proposals: split, dismiss and proposeIssue (W6) ────────────────────────

const viewer: Principal = { kind: 'member', tokenId: 't', userId: 'u', orgId: 'o', login: 'vic' };

interface FakeTracker {
  tracker: IssueTracker;
  createIssue: ReturnType<typeof vi.fn>;
  listIssues: ReturnType<typeof vi.fn>;
  created: Issue[];
}

/** A GitHub-shaped tracker. `failures` lists the createIssue outcomes to fail with, in order; later calls succeed. */
function fakeTracker(failures: GitHubApiError[] = []): FakeTracker {
  const created: Issue[] = [];
  const pending = [...failures];
  const createIssue = vi.fn((input: NewIssue) => {
    const failure = pending.shift();
    if (failure) return Effect.fail(failure);
    const n = 100 + created.length;
    const issue: Issue = {
      id: `gh-${n}`, ref: `#${n}`, title: input.title, description: input.description ?? '', state: 'open', labels: input.labels ?? [],
      url: `https://github.com/acme/app/issues/${n}`, tracker: 'github', createdAt: 't', updatedAt: 't',
    };
    created.push(issue);
    return Effect.succeed(issue);
  });
  const listIssues = vi.fn(() => Effect.succeed([...created].reverse()));
  return { tracker: { name: 'github', createIssue, listIssues } as unknown as IssueTracker, createIssue, listIssues, created };
}

/** Live store under a temp OVERDECK_HOME, with counted reads; fake sources, tracker and team. */
function liveHarness(options: {
  projects: Record<string, ProjectFeedbackConfig | undefined>;
  entries?: Record<string, SourceEntry[]>;
  tracker: FakeTracker;
  role?: 'viewer' | 'editor';
}) {
  const logs: string[] = [];
  const readState = vi.fn(readFeedbackState);
  const writeState = vi.fn(writeFeedbackState);
  const appendAudit = vi.fn(appendFeedbackAudit);
  const deps: Partial<SignalsDeps> = {
    config: (key) => {
      if (!(key in options.projects)) return null;
      const project = { name: key, path: `/repo/${key}`, issue_prefix: 'ACME', feedback: options.projects[key] } as ProjectConfig;
      return { project, feedback: resolveFeedbackConfig(project) };
    },
    access: () => access(options.role ?? 'viewer'),
    readState,
    writeState,
    appendAudit,
    readSource: vi.fn(async (source) => ({ status: 'ok' as const, entries: options.entries?.[source.id] ?? [], invalidLines: [], truncated: false })),
    resolveTracker: () => ({ ok: true, tracker: options.tracker.tracker, type: 'github', prefix: 'ACME', team: null }),
    trackerType: () => 'github',
    log: (line) => { logs.push(line); },
  };
  return { deps, logs, readState, writeState };
}

describe('factory-signals proposals', () => {
  let home: string;
  let savedHome: string | undefined;

  beforeEach(async () => {
    savedHome = process.env.OVERDECK_HOME;
    home = await mkdtemp(join(tmpdir(), 'feedback-signals-'));
    process.env.OVERDECK_HOME = home;
  });

  afterEach(async () => {
    if (savedHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = savedHome;
    await rm(home, { recursive: true, force: true });
  });

  it('signals applies the configured behavior', async () => {
    const secret = 'sk-' + 'ant-' + 'api03-' + 'P0o9I8u7Y6t5R4e3';
    const sensitiveText = `The export button does not work for alice@example.com ${secret}`;
    const fake = fakeTracker();
    const h = liveHarness({
      projects: { a: FEEDBACK, b: FEEDBACK },
      tracker: fake,
      entries: {
        'support-export': [
          { externalId: 's-1', text: sensitiveText, url: null, receivedAt: '2026-12-01T00:00:00.000Z', consent: true },
          { externalId: 's-2', text: 'Export to CSV button broken', url: null, receivedAt: '2026-12-02T00:00:00.000Z', consent: true },
          { externalId: 's-3', text: 'Dark mode please', url: null, receivedAt: '2026-12-03T00:00:00.000Z', consent: true },
        ],
        'public-issues': [{ externalId: '#9', text: 'Calendar sync loses events', url: 'https://github.com/acme/feedback/issues/9', receivedAt: null, consent: null }],
      },
    });

    // Importing the same entry twice stores one item and reports one duplicate.
    const first = await importFeedback('a', 'support-export', ['s-1', 's-2', 's-3'], operator, h.deps);
    if (first.status !== 'ok') throw new Error(`unexpected ${first.status}`);
    expect(first.imported).toHaveLength(3);
    expect(await importFeedback('a', 'support-export', ['s-1'], operator, h.deps)).toMatchObject({ status: 'ok', imported: [], duplicates: [first.imported[0]] });
    const afterImport = await readFeedbackState('a');
    if (afterImport.kind !== 'ok') throw new Error('unreadable');
    expect(afterImport.state.items).toHaveLength(3);
    expect(afterImport.state.items.find((item) => item.externalId === 's-1')?.excerpt).toContain('[email]');

    // The similar pair shares one proposal; the unrelated item gets its own.
    expect(afterImport.state.proposals.map((proposal) => proposal.itemIds.length).sort()).toEqual([1, 2]);
    const pair = afterImport.state.proposals.find((proposal) => proposal.itemIds.length === 2);
    if (!pair) throw new Error('no pair');

    // A viewer is denied with zero store reads.
    const viewerDeps = { ...h.deps, access: () => access('viewer') };
    h.readState.mockClear();
    expect(await proposeIssue('a', pair.id, viewer, {}, viewerDeps)).toEqual({ status: 'denied', reason: 'role-too-low', httpStatus: 403 });
    expect(await importFeedback('a', 'support-export', ['s-1'], viewer, viewerDeps)).toEqual({ status: 'denied', reason: 'role-too-low', httpStatus: 403 });
    expect(h.readState).not.toHaveBeenCalled();

    // Two approvals, one after the other, create one issue.
    const approved = await proposeIssue('a', pair.id, operator, {}, h.deps);
    const again = await proposeIssue('a', pair.id, operator, {}, h.deps);
    expect(approved).toMatchObject({ status: 'converted', created: true, issue: { issueId: 'ACME-100', tracker: 'github' } });
    expect(again).toMatchObject({ status: 'converted', created: false });
    expect(fake.createIssue).toHaveBeenCalledTimes(1);
    if (approved.status !== 'converted' || again.status !== 'converted') throw new Error('expected converted');
    expect(again.issue.url).toBe(approved.issue.url);
    const body = (fake.createIssue.mock.calls[0]?.[0] as NewIssue).description ?? '';
    expect(body).toContain('[email]');
    expect(body).not.toContain('alice@example.com');
    expect(body).not.toContain(secret);
    expect(body.split('\n').at(-1)).toBe(`Overdeck-Feedback-Proposal: ${pair.id}`);

    // Two approvals started together create one issue.
    const tracker2 = fakeTracker();
    const h2 = liveHarness({ projects: { b: FEEDBACK }, tracker: tracker2, entries: { 'public-issues': [{ externalId: '#9', text: 'Calendar sync loses events', url: null, receivedAt: null, consent: null }] } });
    await importFeedback('b', 'public-issues', ['#9'], operator, h2.deps);
    const bState = await readFeedbackState('b');
    if (bState.kind !== 'ok') throw new Error('unreadable');
    const bProposal = bState.state.proposals[0];
    if (!bProposal) throw new Error('no proposal');
    const [one, two] = await Promise.all([
      proposeIssue('b', bProposal.id, operator, {}, h2.deps),
      proposeIssue('b', bProposal.id, operator, {}, h2.deps),
    ]);
    expect(tracker2.createIssue).toHaveBeenCalledTimes(1);
    if (one.status !== 'converted' || two.status !== 'converted') throw new Error('expected converted');
    expect(one.issue.url).toBe(two.issue.url);

    // Purging a source leaves no excerpt from it in the view.
    expect(await purgeSource('a', 'support-export', operator, h.deps)).toMatchObject({ status: 'ok', purged: 3 });
    const viewA = await readFeedbackView('a', operator, h.deps);
    if (viewA.status !== 'ok' || !viewA.view.enabled) throw new Error('expected a view');
    const itemsA = viewA.view.proposals.flatMap((proposal) => proposal.items).filter((item) => item.sourceId === 'support-export');
    expect(itemsA.length).toBeGreaterThan(0);
    expect(itemsA.every((item) => item.excerpt === null)).toBe(true);

    // Nothing from project a reaches project b, the logs or the audit lines.
    const viewB = await readFeedbackView('b', operator, h2.deps);
    const leaks = [JSON.stringify(viewB), h.logs.join('\n'), h2.logs.join('\n'), JSON.stringify(await readFeedbackAudit('a')), JSON.stringify(await readFeedbackAudit('b'))];
    for (const text of leaks) {
      expect(text).not.toContain('alice@example.com');
      expect(text).not.toContain(secret);
      expect(text).not.toContain('export button');
      expect(text).not.toContain('[email]');
    }
  });

  it('signals preserves state on refusal or retry', async () => {
    const fake = fakeTracker([new GitHubApiError({ operation: 'createIssue', status: 500, message: 'upstream' })]);
    const h = liveHarness({
      projects: { a: FEEDBACK, control: undefined },
      tracker: fake,
      entries: {
        'support-export': [
          { externalId: 's-1', text: 'The export button does not work', url: null, receivedAt: '2026-12-01T00:00:00.000Z', consent: true },
          { externalId: 's-2', text: 'Export to CSV button broken', url: null, receivedAt: '2026-12-02T00:00:00.000Z', consent: true },
          { externalId: 's-3', text: 'Export button broken on CSV', url: null, receivedAt: '2026-12-03T00:00:00.000Z', consent: true },
          { externalId: 's-4', text: 'Dark mode please', url: null, receivedAt: '2026-12-04T00:00:00.000Z', consent: true },
        ],
      },
    });

    // Control: a project without feedback.enabled answers disabled everywhere, reads nothing and writes nothing.
    const id = '00000000-0000-4000-8000-000000000001';
    expect(await readFeedbackView('control', operator, h.deps)).toEqual({ status: 'ok', view: { projectKey: 'control', enabled: false } });
    expect(await previewSource('control', 'support-export', operator, h.deps)).toEqual({ status: 'disabled' });
    expect(await importFeedback('control', 'support-export', ['s-1'], operator, h.deps)).toEqual({ status: 'disabled' });
    expect(await submitManualFeedback('control', { text: 'x', consent: true }, operator, h.deps)).toEqual({ status: 'disabled' });
    expect(await purgeSource('control', 'support-export', operator, h.deps)).toEqual({ status: 'disabled' });
    expect(await splitProposal('control', id, ['x'], operator, h.deps)).toEqual({ status: 'disabled' });
    expect(await dismissProposal('control', id, null, operator, h.deps)).toEqual({ status: 'disabled' });
    expect(await proposeIssue('control', id, operator, {}, h.deps)).toEqual({ status: 'disabled' });
    expect(h.readState).not.toHaveBeenCalled();
    expect(existsSync(join(home, 'customer-feedback'))).toBe(false);

    await importFeedback('a', 'support-export', ['s-1', 's-2', 's-3', 's-4'], operator, h.deps);
    const imported = await readFeedbackState('a');
    if (imported.kind !== 'ok') throw new Error('unreadable');
    const group = imported.state.proposals.find((proposal) => proposal.itemIds.length === 3);
    const lone = imported.state.proposals.find((proposal) => proposal.itemIds.length === 1);
    if (!group || !lone) throw new Error('unexpected grouping');

    // A dismissed proposal refuses approval with zero tracker calls and an unchanged state file.
    expect(await dismissProposal('a', lone.id, '  not now  ', operator, h.deps)).toEqual({ status: 'ok' });
    const stateFile = join(customerFeedbackDir('a'), 'state.json');
    const beforeRefusal = await readFile(stateFile, 'utf8');
    expect(await proposeIssue('a', lone.id, operator, {}, h.deps)).toEqual({ status: 'refused', reason: 'dismissed' });
    expect(await dismissProposal('a', lone.id, null, operator, h.deps)).toEqual({ status: 'refused', reason: 'not-open' });
    expect(await readFile(stateFile, 'utf8')).toBe(beforeRefusal);
    expect(fake.createIssue).not.toHaveBeenCalled();
    expect(fake.listIssues).not.toHaveBeenCalled();

    // A repeated split with the same item IDs is refused and changes nothing.
    const moved = group.itemIds[2] as string;
    expect(await splitProposal('a', group.id, [moved], operator, h.deps)).toMatchObject({ status: 'ok', proposalId: group.id });
    const afterSplit = await readFeedbackState('a');
    if (afterSplit.kind !== 'ok') throw new Error('unreadable');
    expect(await splitProposal('a', group.id, [moved], operator, h.deps)).toEqual({ status: 'refused', reason: 'invalid-split' });
    const afterRepeat = await readFeedbackState('a');
    if (afterRepeat.kind !== 'ok') throw new Error('unreadable');
    expect(afterRepeat.state.proposals).toHaveLength(afterSplit.state.proposals.length);
    expect(afterRepeat.state).toEqual(afterSplit.state);

    // A 500 failure makes the next call uncertain: one scan, no create.
    expect(await proposeIssue('a', group.id, operator, {}, h.deps)).toMatchObject({ status: 'error', reason: 'tracker-uncertain' });
    expect(fake.createIssue).toHaveBeenCalledTimes(1);
    expect(await proposeIssue('a', group.id, operator, {}, h.deps)).toEqual({ status: 'refused', reason: 'conversion-uncertain' });
    expect(fake.listIssues).toHaveBeenCalledTimes(1);
    expect(fake.createIssue).toHaveBeenCalledTimes(1);

    // Create anyway: one more createIssue call, attempt 2, and an audit line per attempt.
    const retried = await proposeIssue('a', group.id, operator, { confirmRetry: true }, h.deps);
    expect(retried).toMatchObject({ status: 'converted', created: true });
    expect(fake.createIssue).toHaveBeenCalledTimes(2);
    const final = await readFeedbackState('a');
    if (final.kind !== 'ok') throw new Error('unreadable');
    expect(final.state.proposals.find((proposal) => proposal.id === group.id)?.conversion).toMatchObject({ state: 'created', attempt: 2, recovered: false });
    const approvals = (await readFeedbackAudit('a')).filter((line) => line.action === 'approve' && line.proposalId === group.id);
    expect(approvals.filter((line) => line.outcome === 'failed').map((line) => line.attempt)).toEqual([1]);
    expect(approvals.filter((line) => line.outcome === 'created').map((line) => line.attempt)).toEqual([2]);
  });

  it('recovers a creating record from the marker scan without calling createIssue', async () => {
    const fake = fakeTracker();
    const h = liveHarness({ projects: { a: FEEDBACK }, tracker: fake });
    const proposalId = '00000000-0000-4000-8000-0000000000aa';
    const state: FeedbackStoreState = {
      v: 1, projectKey: 'a',
      items: [storedItem('i-1')],
      proposals: [storedProposal(proposalId, ['i-1'], { conversion: { state: 'creating', attempt: 1, startedAt: 't', by: 'operator' } })],
    };
    await writeFeedbackState(state);
    const existing: Issue = {
      id: 'gh-55', ref: '#55', title: 'Export', description: `body\n\nOverdeck-Feedback-Proposal: ${proposalId}`, state: 'open', labels: [],
      url: 'https://github.com/acme/app/issues/55', tracker: 'github', createdAt: 't', updatedAt: 't',
    };
    fake.listIssues.mockImplementation(() => Effect.succeed([existing]));
    expect(await proposeIssue('a', proposalId, operator, {}, h.deps)).toEqual({
      status: 'converted', created: false, recovered: true,
      issue: { issueId: 'ACME-55', ref: '#55', url: existing.url, title: 'Export', tracker: 'github' },
    });
    expect(fake.createIssue).not.toHaveBeenCalled();
    const after = await readFeedbackState('a');
    if (after.kind !== 'ok') throw new Error('unreadable');
    expect(after.state.proposals[0]).toMatchObject({ status: 'converted', conversion: { state: 'created', recovered: true, attempt: 1 } });
    expect((await readFeedbackAudit('a')).map((line) => line.outcome)).toEqual(['recovered']);
  });

  it('answers tracker-unavailable when the marker scan fails, leaving the record', async () => {
    const fake = fakeTracker();
    const h = liveHarness({ projects: { a: FEEDBACK }, tracker: fake });
    const proposalId = '00000000-0000-4000-8000-0000000000bb';
    await writeFeedbackState({
      v: 1, projectKey: 'a', items: [storedItem('i-1')],
      proposals: [storedProposal(proposalId, ['i-1'], { conversion: { state: 'creating', attempt: 1, startedAt: 't', by: 'operator' } })],
    });
    fake.listIssues.mockImplementation(() => Effect.fail(new GitHubApiError({ operation: 'listIssues', status: 502, message: 'x' })));
    expect(await proposeIssue('a', proposalId, operator, { confirmRetry: true }, h.deps)).toEqual({ status: 'unavailable', reason: 'tracker-unavailable' });
    expect(fake.createIssue).not.toHaveBeenCalled();
    const after = await readFeedbackState('a');
    expect(after.kind === 'ok' && after.state.proposals[0]?.conversion).toMatchObject({ state: 'creating', attempt: 1 });
  });

  it('allows a plain retry after a definitive failure and passes title and labels', async () => {
    const fake = fakeTracker([new GitHubApiError({ operation: 'createIssue', status: 422, message: 'validation failed' })]);
    const h = liveHarness({ projects: { a: { ...FEEDBACK, labels: ['customer-feedback'] } }, tracker: fake });
    const proposalId = '00000000-0000-4000-8000-0000000000cc';
    await writeFeedbackState({ v: 1, projectKey: 'a', items: [storedItem('i-1')], proposals: [storedProposal(proposalId, ['i-1'])] });
    expect(await proposeIssue('a', proposalId, operator, { title: '  Export fails  ' }, h.deps)).toEqual({ status: 'error', reason: 'tracker-refused', detail: 'validation failed' });
    expect(await proposeIssue('a', proposalId, operator, { title: 'Export fails' }, h.deps)).toMatchObject({ status: 'converted', created: true, issue: { title: 'Export fails' } });
    expect(fake.listIssues).not.toHaveBeenCalled();
    expect(fake.createIssue).toHaveBeenCalledTimes(2);
    expect(fake.createIssue.mock.calls[1]?.[0]).toMatchObject({ title: 'Export fails', labels: ['customer-feedback'] });
    expect(fake.createIssue.mock.calls[1]?.[0]).not.toHaveProperty('team');
  });

  it('refuses an empty proposal and passes the Linear team', async () => {
    const fake = fakeTracker();
    const h = liveHarness({ projects: { a: FEEDBACK }, tracker: fake });
    const deps = { ...h.deps, resolveTracker: () => ({ ok: true as const, tracker: fake.tracker, type: 'linear' as const, prefix: 'MIN', team: 'MIN' }) };
    const emptyId = '00000000-0000-4000-8000-0000000000dd';
    const fullId = '00000000-0000-4000-8000-0000000000ee';
    await writeFeedbackState({
      v: 1, projectKey: 'a',
      items: [storedItem('i-1'), storedItem('i-2', { externalId: 'gone', excerpt: null, purgedAt: 't', purgedBy: 'operator' })],
      proposals: [
        storedProposal(emptyId, ['i-2'], { status: 'converted' }),
        storedProposal(fullId, ['i-1']),
      ],
    });
    expect(await proposeIssue('a', emptyId, operator, {}, deps)).toEqual({ status: 'refused', reason: 'empty' });
    await proposeIssue('a', fullId, operator, {}, deps);
    expect(fake.createIssue).toHaveBeenCalledTimes(1);
    expect(fake.createIssue.mock.calls[0]?.[0]).toMatchObject({ team: 'MIN' });
    expect(await proposeIssue('a', '00000000-0000-4000-8000-0000000000ff', operator, {}, deps)).toEqual({ status: 'not-found' });
  });

  it('moves exactly the listed items on split, and a later import never re-merges them', async () => {
    const fake = fakeTracker();
    const h = liveHarness({
      projects: { a: FEEDBACK },
      tracker: fake,
      entries: {
        'support-export': [
          { externalId: 's-1', text: 'Export button broken', url: null, receivedAt: '2026-12-01T00:00:00.000Z', consent: true },
          { externalId: 's-2', text: 'Export button broken today', url: null, receivedAt: '2026-12-02T00:00:00.000Z', consent: true },
          { externalId: 's-3', text: 'Calendar export button broken', url: null, receivedAt: '2026-12-03T00:00:00.000Z', consent: true },
          { externalId: 's-4', text: 'Calendar export button broken again', url: null, receivedAt: '2026-12-04T00:00:00.000Z', consent: true },
        ],
      },
    });
    await importFeedback('a', 'support-export', ['s-1', 's-2', 's-3'], operator, h.deps);
    const before = await readFeedbackState('a');
    if (before.kind !== 'ok') throw new Error('unreadable');
    expect(before.state.proposals).toHaveLength(1);
    const original = before.state.proposals[0] as StoredProposal;
    const movedId = before.state.items.find((item) => item.externalId === 's-3')?.id as string;

    expect(await splitProposal('a', original.id, [], operator, h.deps)).toEqual({ status: 'refused', reason: 'invalid-split' });
    expect(await splitProposal('a', original.id, original.itemIds, operator, h.deps)).toEqual({ status: 'refused', reason: 'invalid-split' });
    expect(await splitProposal('a', original.id, ['not-a-member'], operator, h.deps)).toEqual({ status: 'refused', reason: 'invalid-split' });
    const split = await splitProposal('a', original.id, [movedId], operator, h.deps);
    if (split.status !== 'ok') throw new Error(`unexpected ${split.status}`);

    await importFeedback('a', 'support-export', ['s-4'], operator, h.deps);
    const after = await readFeedbackState('a');
    if (after.kind !== 'ok') throw new Error('unreadable');
    const open = after.state.proposals.filter((proposal) => proposal.status === 'open');
    expect(open).toHaveLength(2);
    const newItemId = after.state.items.find((item) => item.externalId === 's-4')?.id as string;
    const moved = after.state.proposals.find((proposal) => proposal.id === split.newProposalId);
    expect(moved?.itemIds).toEqual([movedId, newItemId]);
    expect(after.state.proposals.find((proposal) => proposal.id === original.id)?.itemIds).toHaveLength(2);
  });
});
