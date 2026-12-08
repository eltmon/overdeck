import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OrderBook } from '@overdeck/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureOrderIssueStore } from '../../../../src/lib/orders/resolver.js';
import { createOrderPrdLookup, hasOrderIssuePrd, validateBookForStart } from '../../../../src/lib/orders/validate.js';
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

  it('hasOrderIssuePrd accepts an uppercase draft filename (PAN-6315)', () => {
    const root = fixtureRoot();
    mkdirSync(join(root, '.pan', 'drafts'), { recursive: true });
    writeFileSync(join(root, '.pan', 'drafts', 'PAN-77.md'), '# PRD\n', 'utf8');

    expect(hasOrderIssuePrd(root, 'PAN-77')).toBe(true);
  });

  it('hasOrderIssuePrd accepts a lowercase draft filename (PAN-6315)', () => {
    const root = fixtureRoot();
    mkdirSync(join(root, '.pan', 'drafts'), { recursive: true });
    writeFileSync(join(root, '.pan', 'drafts', 'pan-78.md'), '# PRD\n', 'utf8');

    expect(hasOrderIssuePrd(root, 'PAN-78')).toBe(true);
  });

  it('hasOrderIssuePrd returns false with no draft and no spec (PAN-6315)', () => {
    const root = fixtureRoot();

    expect(hasOrderIssuePrd(root, 'PAN-79')).toBe(false);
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
  });

  it('treats a started but empty store as unavailable', () => {
    const root = fixtureRoot();
    const result = validateBookForStart(root, book([item('PAN-1', 'A')]), {
      storeStatus: () => ({ started: true, issueCount: 0 }),
      hasPrd: () => true,
    });

    expect(result.blocks).toEqual([
      expect.objectContaining({ code: 'issue-store-unavailable', issue: '2026-07-17-campaign' }),
    ]);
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

  it('reports closed issues, cross-book duplicates, unresolved prerequisites, cycles, and missing Lane B PRDs', () => {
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
      ['PAN-1', { issue: 'PAN-1', open: false, parked: false }],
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

  it('a closed issue blocks a draft book', () => {
    const root = fixtureRoot();
    const value: OrderBook = { ...book([item('PAN-1', 'A')]), status: 'draft' };
    const issueLookup = () => new Map([['PAN-1', { issue: 'PAN-1', open: false, parked: false }]]);
    const result = validateBookForStart(root, value, { issueLookup, hasPrd: () => true });
    expect(result.blocks).toContainEqual(expect.objectContaining({ code: 'issue-not-open', issue: 'PAN-1' }));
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
      message: 'PAN-404 could not be resolved as an open issue',
    });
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
});
