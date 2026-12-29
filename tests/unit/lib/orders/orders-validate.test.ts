import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OrderBook } from '@overdeck/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrderIssueSources, OrderProjectRef } from '../../../../src/lib/orders/issue-sources.js';
import type { OrderIssueState } from '../../../../src/lib/orders/types.js';
import { ensureOrderIssueStore } from '../../../../src/lib/orders/resolver.js';
import { issueMembersPath } from '../../../../src/lib/issue-home-record.js';
import { createOrderPrdLookup, validateBookForStart } from '../../../../src/lib/orders/validate.js';
import { createOrderIssueSources } from '../../../../src/dashboard/server/services/order-issue-sources.js';
import { seedSharedPrefix } from '../../../helpers/shared-prefix.js';
import { getSharedIssueService } from '../../../../src/dashboard/server/services/issue-service-singleton.js';

vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: vi.fn(),
  startSharedIssueService: vi.fn(),
  isSharedIssueServiceStarted: vi.fn(),
}));

const roots: string[] = [];
const at = '2026-07-17T12:00:00.000Z';

function fixtureRoot(): string {
  const root = join(process.cwd(), `.test-orders-validate-${process.pid}-${roots.length}`);
  roots.push(root);
  mkdirSync(join(root, 'orders'), { recursive: true });
  writeFileSync(join(root, 'orders', 'index.json'), '[]', 'utf8');
  return root;
}

function item(issue: string, lane: 'A' | 'B', prereqs: string[] = []) {
  return { issue, lane, order: 1, prereqs, reVerify: false, addedAt: at, addedBy: 'operator' } as const;
}

function book(items: OrderBook['items'], id = '2026-07-17-campaign'): OrderBook {
  return {
    id,
    name: 'Campaign',
    status: 'ready',
    settings: { laneAConcurrency: 2, posture: 'open' },
    items,
    createdAt: at,
    updatedAt: at,
  };
}

function unconnectedProjectSources(project: OrderProjectRef): OrderIssueSources {
  return {
    bookProject: project,
    bookTracker: () => ({ status: 'no-credentials', tracker: 'linear', project }),
    ownerOf: () => project,
    workProjectOf: () => project,
    workPlanDirOf: () => null,
    homeStatusOf: () => ({ kind: 'unclaimed' }),
    trackerOf: vi.fn(() => ({ status: 'no-credentials' as const, tracker: 'linear' as const, project })),
    lookupFailure: () => null,
  };
}

function writeOtherBook(root: string, value: OrderBook): void {
  writeFileSync(join(root, 'orders', `${value.id}.json`), JSON.stringify(value), 'utf8');
  writeFileSync(
    join(root, 'orders', 'index.json'),
    JSON.stringify([{ id: value.id, name: value.name, status: value.status, updatedAt: value.updatedAt }]),
    'utf8',
  );
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('order book start validation', () => {
  it('builds one reusable PRD lookup from draft and spec directories', () => {
    const root = fixtureRoot();
    mkdirSync(join(root, 'drafts'), { recursive: true });
    mkdirSync(join(root, 'specs'), { recursive: true });
    writeFileSync(join(root, 'drafts', 'pan-1.md'), '# PRD\n', 'utf8');
    writeFileSync(join(root, 'specs', '2026-07-18-PAN-2-feature.vbrief.json'), '{}\n', 'utf8');

    const hasPrd = createOrderPrdLookup(root);

    expect(hasPrd('PAN-1')).toBe(true);
    expect(hasPrd('PAN-2')).toBe(true);
    expect(hasPrd('PAN-3')).toBe(false);
  });

  it('createOrderPrdLookup accepts an uppercase draft filename (PAN-6315)', () => {
    const root = fixtureRoot();
    mkdirSync(join(root, '.pan', 'drafts'), { recursive: true });
    writeFileSync(join(root, '.pan', 'drafts', 'PAN-77.md'), '# PRD\n', 'utf8');

    expect(createOrderPrdLookup(root)('PAN-77')).toBe(true);
  });

  it('createOrderPrdLookup accepts a lowercase draft filename (PAN-6315)', () => {
    const root = fixtureRoot();
    mkdirSync(join(root, '.pan', 'drafts'), { recursive: true });
    writeFileSync(join(root, '.pan', 'drafts', 'pan-78.md'), '# PRD\n', 'utf8');

    expect(createOrderPrdLookup(root)('PAN-78')).toBe(true);
  });

  it('createOrderPrdLookup returns false with no draft and no spec (PAN-6315)', () => {
    const root = fixtureRoot();

    expect(createOrderPrdLookup(root)('PAN-79')).toBe(false);
  });

  it('blocks an empty book', () => {
    const root = fixtureRoot();

    expect(validateBookForStart(root, book([]), { issueLookup: () => new Map() }).blocks).toEqual([
      expect.objectContaining({ code: 'empty-book' }),
    ]);
  });

  it('reports one unavailable-store block, suppresses store-dependent noise, and retains other checks', () => {
    const root = fixtureRoot();
    writeOtherBook(root, book([item('PAN-1', 'A')], '2026-07-17-other'));
    const value = book([
      item('PAN-1', 'A', ['PAN-2', 'PAN-404']),
      item('PAN-2', 'B', ['PAN-1']),
    ]);

    const result = validateBookForStart(root, value, {
      storeStatus: () => ({ started: false, issueCount: 2 }),
      hasPrd: () => false,
    });
    const codes = result.blocks.map((finding) => finding.code);

    expect(codes.filter((code) => code === 'issue-store-unavailable')).toHaveLength(1);
    expect(codes).not.toContain('issue-not-open');
    expect(codes).not.toContain('unresolved-prerequisite');
    expect(codes).toEqual(expect.arrayContaining([
      'duplicate-membership',
      'prerequisite-cycle',
      'missing-prd',
    ]));
    expect(result.blocks.find((finding) => finding.code === 'issue-store-unavailable')?.message).not.toContain('pan up');
  });

  it('a started but empty store is not reported as unavailable', async () => {
    const root = fixtureRoot();
    await ensureOrderIssueStore();
    vi.mocked(getSharedIssueService).mockReturnValue({
      getIssues: vi.fn(() => []),
    } as never);

    const result = validateBookForStart(root, book([item('PAN-1', 'A')]), {
      storeStatus: () => ({ started: true, issueCount: 0 }),
      hasPrd: () => true,
    });

    expect(result.blocks).toEqual([
      expect.objectContaining({ code: 'issue-not-open', issue: 'PAN-1' }),
    ]);
    expect(result.blocks.map((finding) => finding.code)).not.toContain('issue-store-unavailable');
  });

  it('reports genuinely missing issues when the default lookup has a populated store', async () => {
    const root = fixtureRoot();
    await ensureOrderIssueStore();
    vi.mocked(getSharedIssueService).mockReturnValue({
      getIssues: vi.fn(() => []),
    } as never);

    const result = validateBookForStart(root, book([item('PAN-1', 'A', ['PAN-404'])]), {
      storeStatus: () => ({ started: true, issueCount: 10 }),
      hasPrd: () => true,
    });

    expect(result.blocks.map((finding) => finding.code)).toEqual([
      'issue-not-open',
      'unresolved-prerequisite',
    ]);
  });

  it('does not probe store status when an issue lookup is injected', () => {
    const root = fixtureRoot();
    const storeStatus = vi.fn(() => ({ started: false, issueCount: 0 }));
    const issueLookup = () => new Map([
      ['PAN-1', { issue: 'PAN-1', open: true, parked: false }],
    ]);

    expect(validateBookForStart(root, book([item('PAN-1', 'A')]), {
      issueLookup,
      storeStatus,
      hasPrd: () => true,
    }).blocks).toEqual([]);
    expect(storeStatus).not.toHaveBeenCalled();
  });

  it('reports unknown issues, cross-book duplicates, unresolved prerequisites, cycles, and missing Lane B PRDs', () => {
    const root = fixtureRoot();
    writeOtherBook(root, book([item('PAN-1', 'A')], '2026-07-17-other'));
    const value: OrderBook = {
      ...book([
        item('PAN-1', 'A'),
        item('PAN-2', 'B', ['PAN-3', 'PAN-404']),
        item('PAN-3', 'A', ['PAN-2']),
      ]),
      status: 'draft',
    };
    const issueLookup = () => new Map([
      ['PAN-2', { issue: 'PAN-2', open: true, parked: false }],
      ['PAN-3', { issue: 'PAN-3', open: true, parked: false }],
    ]);

    const result = validateBookForStart(root, value, { issueLookup, hasPrd: () => false });
    expect(result.blocks.map((finding) => finding.code)).toEqual(expect.arrayContaining([
      'issue-not-open',
      'duplicate-membership',
      'unresolved-prerequisite',
      'prerequisite-cycle',
      'missing-prd',
    ]));
    expect(result.warns).toEqual([]);
  });

  describe('PAN-7627: findings only for what a person must fix', () => {
    const lookupOf = (...states: OrderIssueState[]) => () => new Map(states.map((state) => [state.issue, state]));
    const landed = (issue: string): OrderIssueState => ({ issue, open: false, parked: false });
    const open = (issue: string): OrderIssueState => ({ issue, open: true, parked: false });
    const draft = (items: OrderBook['items']): OrderBook => ({ ...book(items), status: 'draft' });

    it('a landed issue gives a draft no finding', () => {
      const root = fixtureRoot();
      // It also sits in another book, waits for an unknown issue and closes a circle with PAN-2.
      writeOtherBook(root, book([item('PAN-1', 'A')], '2026-07-17-other'));
      const value = draft([item('PAN-1', 'A', ['PAN-2', 'PAN-404']), item('PAN-2', 'A', ['PAN-1'])]);

      expect(validateBookForStart(root, value, { issueLookup: lookupOf(landed('PAN-1'), landed('PAN-2')), hasPrd: () => true }))
        .toEqual({ blocks: [], warns: [] });
    });

    it('a landed lane B issue without a PRD gives no finding', () => {
      const root = fixtureRoot();
      const value = draft([item('PAN-1', 'B'), { ...item('PAN-2', 'B'), planAtPickup: true }]);

      expect(validateBookForStart(root, value, { issueLookup: lookupOf(landed('PAN-1'), landed('PAN-2')), hasPrd: () => false }))
        .toEqual({ blocks: [], warns: [] });
    });

    it('an abandoned issue blocks a draft and warns in a ready or running book', () => {
      const root = fixtureRoot();
      const finding = {
        code: 'issue-abandoned',
        issue: 'PAN-5',
        message: 'PAN-5 was closed without its work being done. Remove it from the book, or reopen it.',
      };
      const options = { issueLookup: lookupOf({ ...landed('PAN-5'), abandoned: true }), hasPrd: () => false };
      const items = [item('PAN-5', 'B')];

      expect(validateBookForStart(root, draft(items), options)).toEqual({ blocks: [finding], warns: [] });
      for (const status of ['ready', 'running'] as const) {
        expect(validateBookForStart(root, { ...book(items), status }, options)).toEqual({ blocks: [], warns: [finding] });
      }
    });

    it('each text says what to do', () => {
      const root = fixtureRoot();
      writeOtherBook(root, { ...book([item('PAN-5', 'A')], '2026-07-17-other'), name: 'Other book' });
      const value = draft([item('PAN-5', 'A', ['PAN-404']), item('PAN-6', 'A')]);

      const messages = validateBookForStart(root, value, { issueLookup: lookupOf(open('PAN-5')), hasPrd: () => true })
        .blocks.map((finding) => finding.message);

      expect(messages).toEqual([
        'PAN-6 could not be found. Correct the number or remove it from the book.',
        'PAN-5 is also in the book "Other book". Remove it from one of them.',
        'PAN-5 waits for PAN-404, which could not be found. Correct the prerequisites in the options of PAN-5.',
      ]);
    });

    it('a cycle through a landed issue is no cycle', () => {
      const root = fixtureRoot();
      const value = draft([item('PAN-1', 'A', ['PAN-2']), item('PAN-2', 'A', ['PAN-1'])]);

      expect(validateBookForStart(root, value, { issueLookup: lookupOf(landed('PAN-1'), open('PAN-2')), hasPrd: () => true }).blocks)
        .toEqual([]);
    });

    it('a second, open cycle is still found', () => {
      const root = fixtureRoot();
      const value = draft([
        item('PAN-8', 'A', ['PAN-9']),
        item('PAN-9', 'A', ['PAN-8']),
        item('PAN-1', 'A', ['PAN-2']),
        item('PAN-2', 'A', ['PAN-1']),
      ]);
      const issueLookup = lookupOf(landed('PAN-8'), open('PAN-9'), open('PAN-1'), open('PAN-2'));

      expect(validateBookForStart(root, value, { issueLookup, hasPrd: () => true }).blocks).toEqual([{
        code: 'prerequisite-cycle',
        issue: 'PAN-1',
        message: 'These issues wait for each other: PAN-1 → PAN-2 → PAN-1. Remove one of these prerequisites.',
      }]);
    });
  });

  it('a closed issue does not block a ready book', () => {
    const root = fixtureRoot();
    const value = book([item('PAN-1', 'A'), item('PAN-2', 'A')]);
    const issueLookup = () => new Map([
      ['PAN-1', { issue: 'PAN-1', open: false, parked: false }],
      ['PAN-2', { issue: 'PAN-2', open: true, parked: false }],
    ]);
    const result = validateBookForStart(root, value, { issueLookup, hasPrd: () => true });
    expect(result.blocks.filter((finding) => finding.code === 'issue-not-open')).toEqual([]);
  });

  it('an unresolvable issue blocks a ready book', () => {
    const root = fixtureRoot();
    const value = book([item('PAN-404', 'A')]);
    const issueLookup = () => new Map();
    const result = validateBookForStart(root, value, { issueLookup, hasPrd: () => true });
    expect(result.blocks).toContainEqual({
      code: 'issue-not-open',
      issue: 'PAN-404',
      message: 'PAN-404 could not be found. Correct the number or remove it from the book.',
    });
  });

  it('gives one tracker-not-connected block for two GOTU issues of an unconnected project, and no duplicate findings for them', () => {
    const root = fixtureRoot();
    const project: OrderProjectRef = { key: 'gotu', name: 'Gotu' };
    const value = book([
      item('GOTU-1', 'A'),
      item('GOTU-2', 'A', ['GOTU-3']),
    ]);
    const issueLookup = () => new Map();

    const result = validateBookForStart(root, value, {
      issueLookup,
      hasPrd: () => true,
      issueSources: unconnectedProjectSources(project),
    });

    const trackerBlocks = result.blocks.filter((finding) => finding.code === 'tracker-not-connected');
    expect(trackerBlocks).toHaveLength(1);
    expect(trackerBlocks[0]!.issues).toEqual(['GOTU-1', 'GOTU-2', 'GOTU-3']);
    expect(result.blocks.map((finding) => finding.code)).not.toContain('issue-not-open');
    expect(result.blocks.map((finding) => finding.code)).not.toContain('unresolved-prerequisite');
  });

  it('never calls trackerOf for a complete book', () => {
    const root = fixtureRoot();
    const project: OrderProjectRef = { key: 'gotu', name: 'Gotu' };
    const sources = unconnectedProjectSources(project);
    const value: OrderBook = { ...book([item('GOTU-1', 'A')]), status: 'complete' };
    const issueLookup = () => new Map();

    validateBookForStart(root, value, { issueLookup, hasPrd: () => true, issueSources: sources });

    expect(sources.trackerOf).not.toHaveBeenCalled();
  });

  it('gives the M-9 tracker finding and empty-book for an empty book whose project has no usable tracker', () => {
    const root = fixtureRoot();
    const project: OrderProjectRef = { key: 'gotu', name: 'Gotu' };
    const sources: OrderIssueSources = {
      bookProject: project,
      bookTracker: () => ({ status: 'no-tracker', project }),
      ownerOf: () => project,
      workProjectOf: () => project,
      workPlanDirOf: () => null,
      homeStatusOf: () => ({ kind: 'unclaimed' }),
      trackerOf: vi.fn(),
      lookupFailure: () => null,
    };
    const issueLookup = () => new Map();

    const result = validateBookForStart(root, book([]), { issueLookup, hasPrd: () => true, issueSources: sources });

    expect(result.blocks.map((finding) => finding.code)).toEqual(['tracker-not-connected', 'empty-book']);
    expect(result.blocks[0]!.issue).toBe('2026-07-17-campaign');
    expect(result.blocks[0]!.message).toContain('has no usable tracker');
  });

  it('moves only a plan-at-pickup missing-PRD finding to warnings', () => {
    const root = fixtureRoot();
    const value = book([{ ...item('PAN-2', 'B'), planAtPickup: true }]);
    const issueLookup = () => new Map([
      ['PAN-2', { issue: 'PAN-2', open: true, parked: false }],
    ]);

    const result = validateBookForStart(root, value, { issueLookup, hasPrd: () => false });
    expect(result.blocks).toEqual([]);
    expect(result.warns).toMatchObject([{ code: 'missing-prd', issue: 'PAN-2' }]);
  });

  describe('PAN-6923: foreign-project warning', () => {
    const PAN: OrderProjectRef = { key: 'overdeck', name: 'Overdeck' };
    const MYN: OrderProjectRef = { key: 'myn', name: 'MYN' };

    function foreignSources(ownerOf: (issueId: string) => OrderProjectRef | null): OrderIssueSources {
      return {
        bookProject: PAN,
        bookTracker: () => null,
        ownerOf,
        workProjectOf: ownerOf,
        workPlanDirOf: () => null,
        homeStatusOf: () => ({ kind: 'unclaimed' }),
        trackerOf: () => ({ status: 'connected', tracker: 'linear', project: PAN }),
        lookupFailure: () => null,
      };
    }

    it('foreign-project-warning.ac1: an open foreign issue warns with M-10 and never blocks', () => {
      const root = fixtureRoot();
      const value = book([item('MYN-1', 'A')]);
      const issueLookup = () => new Map([['MYN-1', { issue: 'MYN-1', open: true, parked: false }]]);
      const sources = foreignSources(() => MYN);

      const result = validateBookForStart(root, value, { issueLookup, hasPrd: () => true, issueSources: sources });

      expect(result.blocks.map((finding) => finding.code)).not.toContain('foreign-project');
      expect(result.warns).toEqual([{
        code: 'foreign-project',
        issue: 'MYN-1',
        issues: ['MYN-1'],
        message: 'MYN-1 belongs to project MYN, not Overdeck. Its work runs in MYN.',
      }]);
    });

    it('foreign-project-warning.ac2: two issues of the same other project give one plural warning', () => {
      const root = fixtureRoot();
      const value = book([item('MYN-1', 'A'), item('MYN-2', 'A')]);
      const issueLookup = () => new Map([
        ['MYN-1', { issue: 'MYN-1', open: true, parked: false }],
        ['MYN-2', { issue: 'MYN-2', open: true, parked: false }],
      ]);
      const sources = foreignSources(() => MYN);

      const result = validateBookForStart(root, value, { issueLookup, hasPrd: () => true, issueSources: sources });

      const foreignWarns = result.warns.filter((finding) => finding.code === 'foreign-project');
      expect(foreignWarns).toHaveLength(1);
      expect(foreignWarns[0]!.issues).toEqual(['MYN-1', 'MYN-2']);
      expect(foreignWarns[0]!.message).toContain('MYN-1 and MYN-2 belong to project MYN');
    });

    it('foreign-project-warning.ac3: a foreign prerequisite gives no foreign-project warning', () => {
      const root = fixtureRoot();
      const value = book([item('PAN-1', 'A', ['MYN-1'])]);
      const issueLookup = () => new Map([
        ['PAN-1', { issue: 'PAN-1', open: true, parked: false }],
        ['MYN-1', { issue: 'MYN-1', open: true, parked: false }],
      ]);
      const sources = foreignSources((id) => (id === 'PAN-1' ? PAN : MYN));

      const result = validateBookForStart(root, value, { issueLookup, hasPrd: () => true, issueSources: sources });

      expect(result.warns.filter((finding) => finding.code === 'foreign-project')).toEqual([]);
    });

    it('shared-prefix-warning.ac4: a shared-prefix issue (ownerOf is the book, workProjectOf is not) warns and never blocks', () => {
      const root = fixtureRoot();
      const value = book([item('MYN-1', 'A')]);
      const issueLookup = () => new Map([['MYN-1', { issue: 'MYN-1', open: true, parked: false }]]);
      const sources: OrderIssueSources = {
        bookProject: PAN,
        bookTracker: () => null,
        ownerOf: () => PAN,
        workProjectOf: () => MYN,
        workPlanDirOf: () => null,
        homeStatusOf: () => ({ kind: 'unclaimed' }),
        trackerOf: () => ({ status: 'connected', tracker: 'linear', project: PAN }),
        lookupFailure: () => null,
      };

      const result = validateBookForStart(root, value, { issueLookup, hasPrd: () => true, issueSources: sources });

      expect(result.blocks.map((finding) => finding.code)).not.toContain('foreign-project');
      expect(result.warns).toEqual([{
        code: 'foreign-project',
        issue: 'MYN-1',
        issues: ['MYN-1'],
        message: 'The work of MYN-1 runs in MYN, not Overdeck: both projects use the same issue prefix, and its home is MYN.',
      }]);
    });
  });

  describe('PAN-6943: PRDs in the work project', () => {
    const A: OrderProjectRef = { key: 'a', name: 'A' };
    const B: OrderProjectRef = { key: 'b', name: 'B' };

    /** workProjectOf/workPlanDirOf send `toB`'s issues to `rootB`, everything else to `rootA` (via the book project A). */
    function sourcesToB(toB: (issueId: string) => boolean, rootB: string | null): OrderIssueSources {
      return {
        bookProject: A,
        bookTracker: () => null,
        ownerOf: () => A,
        workProjectOf: (issueId) => (toB(issueId) ? B : A),
        workPlanDirOf: (issueId) => (toB(issueId) ? rootB : null),
        homeStatusOf: () => ({ kind: 'unclaimed' }),
        trackerOf: () => ({ status: 'connected', tracker: 'linear', project: A }),
        lookupFailure: () => null,
      };
    }

    it('the repro: a PRD in the work project\'s directory counts for the issue that runs there (FR-1)', () => {
      const rootA = fixtureRoot();
      const rootB = fixtureRoot();
      mkdirSync(join(rootA, 'drafts'), { recursive: true });
      writeFileSync(join(rootA, 'drafts', 'gotu-1.md'), '# PRD\n', 'utf8');
      writeFileSync(join(rootA, 'drafts', 'gotu-2.md'), '# PRD\n', 'utf8');
      mkdirSync(join(rootB, 'drafts'), { recursive: true });
      writeFileSync(join(rootB, 'drafts', 'gotu-3.md'), '# PRD\n', 'utf8');
      const sources = sourcesToB((issueId) => issueId === 'GOTU-3', rootB);
      const value = book([item('GOTU-1', 'B'), item('GOTU-2', 'B'), item('GOTU-3', 'B')]);
      const issueLookup = () => new Map([
        ['GOTU-1', { issue: 'GOTU-1', open: true, parked: false }],
        ['GOTU-2', { issue: 'GOTU-2', open: true, parked: false }],
        ['GOTU-3', { issue: 'GOTU-3', open: true, parked: false }],
      ]);

      const result = validateBookForStart(rootA, value, { issueLookup, issueSources: sources });

      expect(result.blocks.map((finding) => finding.code)).not.toContain('missing-prd');
      expect(createOrderPrdLookup(rootA, sources)('GOTU-3')).toBe(true);
    });

    it('a spec file in the work project\'s plan directory counts (FR-1)', () => {
      const rootA = fixtureRoot();
      const rootB = fixtureRoot();
      mkdirSync(join(rootB, 'specs'), { recursive: true });
      writeFileSync(join(rootB, 'specs', '2026-12-20-GOTU-4-x.xbrief.json'), '{}\n', 'utf8');
      const sources = sourcesToB((issueId) => issueId === 'GOTU-4', rootB);

      expect(createOrderPrdLookup(rootA, sources)('GOTU-4')).toBe(true);
    });

    it('a PRD in the book\'s own directory counts even when workPlanDirOf points elsewhere (FR-2)', () => {
      const rootA = fixtureRoot();
      const rootB = fixtureRoot();
      mkdirSync(join(rootA, 'drafts'), { recursive: true });
      writeFileSync(join(rootA, 'drafts', 'gotu-5.md'), '# PRD\n', 'utf8');
      const sources = sourcesToB((issueId) => issueId === 'GOTU-5', rootB);

      expect(createOrderPrdLookup(rootA, sources)('GOTU-5')).toBe(true);
    });

    it('no PRD in either directory gives a missing-prd block naming both directories and projects (M-14)', () => {
      const rootA = fixtureRoot();
      const rootB = fixtureRoot();
      const sources = sourcesToB((issueId) => issueId === 'GOTU-6', rootB);
      const value = book([item('GOTU-6', 'B')]);
      const issueLookup = () => new Map([['GOTU-6', { issue: 'GOTU-6', open: true, parked: false }]]);

      const result = validateBookForStart(rootA, value, { issueLookup, issueSources: sources });

      expect(result.blocks).toEqual([{
        code: 'missing-prd',
        issue: 'GOTU-6',
        message: `GOTU-6 has no draft PRD or canonical spec. Overdeck looked for drafts/gotu-6.md and a spec named for GOTU-6 in ${rootA} (project A) and ${rootB} (project B).`,
      }]);
    });

    it('workPlanDirOf returning the same directory as the book names it once', () => {
      const rootA = fixtureRoot();
      const sources = sourcesToB(() => true, rootA);
      const value = book([item('GOTU-7', 'B')]);
      const issueLookup = () => new Map([['GOTU-7', { issue: 'GOTU-7', open: true, parked: false }]]);

      const result = validateBookForStart(rootA, value, { issueLookup, issueSources: sources });

      expect(result.blocks).toEqual([{
        code: 'missing-prd',
        issue: 'GOTU-7',
        message: `GOTU-7 has no draft PRD or canonical spec. Overdeck looked for drafts/gotu-7.md and a spec named for GOTU-7 in ${rootA} (project A).`,
      }]);
    });

    it('no sources gives the single-directory fallback message (FR-5)', () => {
      const rootA = fixtureRoot();
      const value = book([item('GOTU-9', 'B')]);
      const issueLookup = () => new Map([['GOTU-9', { issue: 'GOTU-9', open: true, parked: false }]]);

      const result = validateBookForStart(rootA, value, { issueLookup });

      expect(result.blocks).toEqual([{
        code: 'missing-prd',
        issue: 'GOTU-9',
        message: `GOTU-9 has no draft PRD or canonical spec. Overdeck looked for drafts/gotu-9.md and a spec named for GOTU-9 in ${rootA}.`,
      }]);
      expect(createOrderPrdLookup(rootA)('GOTU-3')).toBe(false);
    });

    describe('PAN-6947: unlistable PRD directories', () => {
      it('a valid draft counts when specs is a regular file', () => {
        const root = fixtureRoot();
        mkdirSync(join(root, 'drafts'), { recursive: true });
        writeFileSync(join(root, 'drafts', 'pan-1.md'), '# PRD\n', 'utf8');
        writeFileSync(join(root, 'specs'), 'x\n', 'utf8');

        expect(createOrderPrdLookup(root)('PAN-1')).toBe(true);
      });

      it('a spec in .pan/specs counts when drafts is a regular file', () => {
        const root = fixtureRoot();
        writeFileSync(join(root, 'drafts'), 'x\n', 'utf8');
        mkdirSync(join(root, '.pan', 'specs'), { recursive: true });
        writeFileSync(join(root, '.pan', 'specs', '2026-12-20-PAN-2-x.xbrief.json'), '{}\n', 'utf8');

        expect(createOrderPrdLookup(root)('PAN-2')).toBe(true);
      });

      it('a PRD in the work project counts when the book directory cannot be listed', () => {
        const rootA = fixtureRoot();
        const rootB = fixtureRoot();
        writeFileSync(join(rootA, 'drafts'), 'x\n', 'utf8');
        writeFileSync(join(rootA, 'specs'), 'x\n', 'utf8');
        writeFileSync(join(rootA, '.pan'), 'x\n', 'utf8');
        mkdirSync(join(rootB, 'drafts'), { recursive: true });
        writeFileSync(join(rootB, 'drafts', 'gotu-10.md'), '# PRD\n', 'utf8');
        const sources = sourcesToB((issueId) => issueId === 'GOTU-10', rootB);

        expect(createOrderPrdLookup(rootA, sources)('GOTU-10')).toBe(true);
      });

      it('no PRD and an unlistable directory gives missing-prd instead of throwing', () => {
        const root = fixtureRoot();
        writeFileSync(join(root, 'specs'), 'x\n', 'utf8');
        const issueLookup = () => new Map([['PAN-3', { issue: 'PAN-3', open: true, parked: false }]]);

        const result = validateBookForStart(root, book([item('PAN-3', 'B')]), { issueLookup });

        expect(result.blocks).toEqual([{
          code: 'missing-prd',
          issue: 'PAN-3',
          message: `PAN-3 has no draft PRD or canonical spec. Overdeck looked for drafts/pan-3.md and a spec named for PAN-3 in ${root}.`,
        }]);
      });
    });
  });
});

describe('homes of a shared prefix (PAN-7807)', () => {
  let cleanup = () => {};
  afterEach(() => cleanup());

  const KEYS = ['analytics', 'assistant', 'monolith', 'shared-lib'];
  const TICKETS = [1, 2, 3, 4, 5, 6, 7].map((number) => `ACME-${number}`);
  const connected = { resolveProjectTracker: () => ({ ok: true as const, tracker: {} as never, type: 'jira' as const, prefix: 'ACME', team: null }) };
  const open = (ids: string[]) => new Map(ids.map((issue) => [issue, { issue, open: true, parked: false }]));
  const sharers = (root: string) => Object.fromEntries(KEYS.map((key) => [key, { path: join(root, key), issue_prefix: 'ACME', tracker: 'jira' as const }]));

  function plansBook(root: string) {
    return { key: 'plans', config: { name: 'plans', path: join(root, 'plans'), issue_prefix: 'PLAN' } };
  }

  it.each(['a sharer', 'another project'])('order-book-homes.ac1: one blocking finding for all seven tickets, the book in %s', (owner) => {
    const root = fixtureRoot();
    cleanup = seedSharedPrefix(sharers(root));
    const project = owner === 'a sharer' ? { key: 'monolith', config: { name: 'monolith', ...sharers(root).monolith! } } : plansBook(root);

    // The tracker knows only four of them: the other three must not read as "no connected tracker".
    const result = validateBookForStart(root, book(TICKETS.map((issue) => item(issue, 'B'))), {
      issueLookup: () => open(TICKETS.slice(0, 4)), issueSources: createOrderIssueSources(project, connected), books: [],
    });

    const homes = result.blocks.filter(({ code }) => code === 'home-missing');
    expect(homes).toHaveLength(1);
    expect(homes[0]!.issues).toEqual(TICKETS);
    expect(homes[0]!.message).toContain('shared by analytics, assistant, monolith and shared-lib');
    expect(result.blocks.map(({ code }) => code)).not.toContain('missing-prd');
    expect(result.blocks.map(({ code }) => code)).not.toContain('tracker-not-connected');
    expect(result.warns).toEqual([]);
  });

  it('order-book-homes.ac2: with homes in four projects each PRD is found in the plan directory of its own home', () => {
    const root = fixtureRoot();
    cleanup = seedSharedPrefix(sharers(root), Object.fromEntries(KEYS.map((key, index) => [`ACME-${index + 1}`, key])));
    KEYS.forEach((key, index) => {
      mkdirSync(join(root, key, '.pan', 'drafts'), { recursive: true });
      writeFileSync(join(root, key, '.pan', 'drafts', `acme-${index + 1}.md`), '# PRD\n', 'utf8');
    });
    const ids = TICKETS.slice(0, 4);
    const validate = () => validateBookForStart(root, book(ids.map((issue) => item(issue, 'B'))), {
      issueLookup: () => open(ids), issueSources: createOrderIssueSources(plansBook(root), connected), books: [],
    });

    expect(validate().blocks).toEqual([]);

    // The draft of another home does not count.
    rmSync(join(root, 'assistant', '.pan', 'drafts', 'acme-2.md'));
    writeFileSync(join(root, 'monolith', '.pan', 'drafts', 'acme-2.md'), '# PRD\n', 'utf8');
    expect(validate().blocks).toMatchObject([{ code: 'missing-prd', issue: 'ACME-2' }]);
  });

  it('asks no home for a closed ticket, for a prerequisite or in an archived book', () => {
    const root = fixtureRoot();
    cleanup = seedSharedPrefix(sharers(root), { 'ACME-2': 'monolith' });
    const items = [item('ACME-1', 'A'), item('ACME-2', 'A', ['ACME-3'])];
    const issueLookup = () => new Map([...open(['ACME-2', 'ACME-3']), ['ACME-1', { issue: 'ACME-1', open: false, parked: false }]]);
    const options = { issueLookup, issueSources: createOrderIssueSources(plansBook(root), connected), books: [] };

    expect(validateBookForStart(root, book(items), options).blocks).toEqual([]);
    expect(validateBookForStart(root, { ...book([item('ACME-3', 'A')]), status: 'complete' }, options).blocks).toEqual([]);
  });

  it('an unreadable record is one home-unresolved finding, because choosing a home cannot repair it', () => {
    const root = fixtureRoot();
    cleanup = seedSharedPrefix(sharers(root), { 'ACME-1': 'monolith' });
    writeFileSync(issueMembersPath('ACME-1'), '{broken', 'utf8');

    const { blocks } = validateBookForStart(root, book([item('ACME-1', 'B')]), {
      issueLookup: () => open(['ACME-1']), issueSources: createOrderIssueSources(plansBook(root), connected), books: [],
    });

    expect(blocks.map(({ code }) => code)).toEqual(['home-unresolved']);
  });
});
