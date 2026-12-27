import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OrderBook } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  backlogCandidates,
  computeBookProgress,
  firstReadyBookInQueue,
  liveOrderIssueLookup,
  membership,
  ensureOrderIssueStore,
  orderIssueStoreStatus,
} from '../../../../src/lib/orders/resolver.js';
import { formatJiraIssue } from '../../../../src/dashboard/server/services/jira-issue-poller.js';
import type { Issue } from '../../../../src/lib/tracker/interface.js';
import {
  getSharedIssueService,
  isSharedIssueServiceStarted,
  startSharedIssueService,
} from '../../../../src/dashboard/server/services/issue-service-singleton.js';

vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: vi.fn(),
  startSharedIssueService: vi.fn(),
  isSharedIssueServiceStarted: vi.fn(),
}));

const roots: string[] = [];
const at = '2026-07-17T12:00:00.000Z';

function fixtureRoot(): string {
  const root = join(process.cwd(), `.test-orders-resolver-${process.pid}-${roots.length}`);
  roots.push(root);
  mkdirSync(join(root, 'orders'), { recursive: true });
  return root;
}

function book(id: string, status: OrderBook['status'], issues: string[]): OrderBook {
  return {
    id,
    name: id,
    status,
    settings: { laneAConcurrency: 2, posture: 'open' },
    items: issues.map((issue, index) => ({
      issue,
      lane: index % 2 === 0 ? 'A' : 'B',
      order: index + 1,
      prereqs: [],
      reVerify: false,
      addedAt: at,
      addedBy: 'operator',
    })),
    createdAt: at,
    updatedAt: at,
  };
}

function writeBooks(root: string, books: OrderBook[]): void {
  for (const value of books) {
    writeFileSync(join(root, 'orders', `${value.id}.json`), JSON.stringify(value), 'utf8');
  }
  writeFileSync(
    join(root, 'orders', 'index.json'),
    JSON.stringify(books.map(({ id, name, status, runId, updatedAt }) => ({ id, name, status, runId, updatedAt }))),
    'utf8',
  );
}

function writeSequence(root: string): void {
  mkdirSync(join(root, 'backlog'), { recursive: true });
  const nodes = ['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4'].map((issue, index) => ({
    issue,
    rank: index + 1,
    size: 'S',
    importance: 'medium',
    score: 50,
    condition: 'ok',
    dependsOn: [],
    why: issue,
    gate: 'auto',
    planning: 'auto',
  }));
  const doc = {
    version: 1,
    project: 'overdeck',
    generatedAt: at,
    model: 'test',
    pass: 'creation',
    openCount: nodes.length,
    nodes,
    edges: [],
  };
  writeFileSync(join(root, 'backlog', 'sequence.md'), `# Backlog\n\n\`\`\`json\n${JSON.stringify(doc)}\n\`\`\`\n`, 'utf8');
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('orders resolver', () => {
  it('excludes non-complete membership from backlog candidates without changing rank', () => {
    const root = fixtureRoot();
    writeBooks(root, [
      book('2026-07-17-active', 'ready', ['PAN-2']),
      book('2026-07-17-complete', 'complete', ['PAN-3']),
    ]);
    writeSequence(root);

    expect([...membership(root)]).toEqual([['PAN-2', '2026-07-17-active']]);
    expect(backlogCandidates(root, 10).map(({ issue, rank }) => ({ issue, rank }))).toEqual([
      { issue: 'PAN-1', rank: 1 },
      { issue: 'PAN-3', rank: 3 },
      { issue: 'PAN-4', rank: 4 },
    ]);
  });

  it('drains exactly when every item is closed or parked', () => {
    const value = book('2026-07-17-progress', 'running', ['PAN-1', 'PAN-2']);
    const lookup = (parkSecond: boolean) => () => new Map([
      ['PAN-1', { issue: 'PAN-1', open: false, parked: false }],
      ['PAN-2', { issue: 'PAN-2', open: true, parked: parkSecond }],
    ]);

    expect(computeBookProgress(value, lookup(false)).drained).toBe(false);
    const progress = computeBookProgress(value, lookup(true));
    expect(progress.drained).toBe(true);
    expect(progress.landed).toBe(1);
  });

  it('returns the first ready book in index.json queue order, skipping non-ready statuses', async () => {
    const root = fixtureRoot();
    writeBooks(root, [
      book('2026-07-17-draft', 'draft', ['PAN-1']),
      book('2026-07-17-running', 'running', ['PAN-2']),
      book('2026-07-17-first-ready', 'ready', ['PAN-3']),
      book('2026-07-17-second-ready', 'ready', ['PAN-4']),
      book('2026-07-17-complete', 'complete', ['PAN-5']),
    ]);

    expect((await firstReadyBookInQueue(root))?.id).toBe('2026-07-17-first-ready');
  });

  it('returns null when the queue is empty or no book is ready', async () => {
    const emptyRoot = fixtureRoot();
    expect(await firstReadyBookInQueue(emptyRoot)).toBeNull();

    const noReadyRoot = fixtureRoot();
    writeBooks(noReadyRoot, [
      book('2026-07-17-draft-only', 'draft', ['PAN-1']),
      book('2026-07-17-running-only', 'running', ['PAN-2']),
    ]);
    expect(await firstReadyBookInQueue(noReadyRoot)).toBeNull();
  });

  describe('ensureOrderIssueStore', () => {
    it('starts the shared issue service without polling', async () => {
      await ensureOrderIssueStore();

      expect(startSharedIssueService).toHaveBeenCalledWith({ skipPolling: true });
    });
  });

  describe('orderIssueStoreStatus', () => {
    it('reports the shared service start state and issue count', async () => {
      await ensureOrderIssueStore();
      vi.mocked(isSharedIssueServiceStarted).mockReturnValue(true);
      vi.mocked(getSharedIssueService).mockReturnValue({
        getIssues: vi.fn(() => [{ identifier: 'PAN-1' }, { identifier: 'PAN-2' }]),
      } as never);

      expect(orderIssueStoreStatus()).toEqual({ started: true, issueCount: 2 });
    });

    it('falls back to unavailable when the shared service throws', async () => {
      await ensureOrderIssueStore();
      vi.mocked(isSharedIssueServiceStarted).mockImplementation(() => {
        throw new Error('service unavailable');
      });

      expect(orderIssueStoreStatus()).toEqual({ started: false, issueCount: 0 });
    });
  });

  describe('liveOrderIssueLookup with Jira rows (FR-11, open-issue-reread.ac5)', () => {
    it('resolves open, done and parked rows made by formatJiraIssue', async () => {
      await ensureOrderIssueStore();
      const project = { key: 'JGOTU', name: 'Jira Gotu' };
      const openIssue = {
        id: '1', ref: 'JGOTU-1', title: 'Open', description: '', state: 'open', labels: [], canonicalState: 'todo',
      } as Issue;
      const doneIssue = {
        id: '2', ref: 'JGOTU-2', title: 'Done', description: '', state: 'closed', labels: [], canonicalState: 'done',
      } as Issue;
      const parkedIssue = {
        id: '3', ref: 'JGOTU-3', title: 'Parked', description: '', state: 'open', labels: ['parked'], canonicalState: 'todo',
      } as Issue;
      const rows = [openIssue, doneIssue, parkedIssue].map((issue) => formatJiraIssue(issue, project));
      vi.mocked(getSharedIssueService).mockReturnValue({
        getIssues: vi.fn(() => rows),
      } as never);

      const result = liveOrderIssueLookup(['JGOTU-1', 'JGOTU-2', 'JGOTU-3']);

      expect(result.get('JGOTU-1')).toMatchObject({ open: true, parked: false });
      expect(result.get('JGOTU-2')).toMatchObject({ open: false });
      expect(result.get('JGOTU-3')).toMatchObject({ open: true, parked: true });
    });
  });

  describe('issues closed without their work (PAN-7627)', () => {
    async function lookupOf(...rows: Array<Record<string, unknown>>) {
      await ensureOrderIssueStore();
      vi.mocked(getSharedIssueService).mockReturnValue({ getIssues: vi.fn(() => rows) } as never);
      return liveOrderIssueLookup;
    }
    const notPlanned = { identifier: 'PAN-1', title: 'One', canonicalStatus: 'done', status: 'Done', closedWithoutWork: true };
    const done = { identifier: 'PAN-2', title: 'Two', canonicalStatus: 'done', status: 'Done' };

    it('an abandoned issue is terminal but not landed', async () => {
      const progress = computeBookProgress(book('b', 'running', ['PAN-1', 'PAN-2']), await lookupOf(notPlanned, done));

      expect(progress.items[0]).toMatchObject({ closed: true, terminal: true, abandoned: true });
      expect(progress.items[1]).not.toHaveProperty('abandoned');
      expect(progress).toMatchObject({ landed: 1, total: 2, drained: true });
    });

    it('closed-out wins over not planned', async () => {
      const lookup = await lookupOf({ ...notPlanned, labels: ['closed-out'] });
      const progress = computeBookProgress(book('b', 'running', ['PAN-1']), lookup);

      expect(progress.landed).toBe(1);
      expect(progress.items[0]).not.toHaveProperty('abandoned');
    });

    it('a canceled row reads as abandoned', async () => {
      const lookup = await lookupOf({ identifier: 'PAN-1', title: 'One', canonicalStatus: 'canceled', status: 'Todo', state: 'canceled' });

      expect(lookup(['PAN-1']).get('PAN-1')).toMatchObject({ open: false, abandoned: true });
    });

    it('marks an open issue that carries a merged label', async () => {
      const lookup = await lookupOf(
        { identifier: 'PAN-1', title: 'One', canonicalStatus: 'verifying_on_main', labels: ['verifying-on-main'] },
        { ...done, labels: ['merged'] },
      );

      expect(lookup(['PAN-1']).get('PAN-1')).toMatchObject({ open: true, mergedLabel: true });
      expect(lookup(['PAN-2']).get('PAN-2')).not.toHaveProperty('mergedLabel');
    });
  });
});
