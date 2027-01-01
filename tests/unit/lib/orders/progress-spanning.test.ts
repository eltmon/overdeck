/**
 * PAN-6944 orders-progress-spanning: a spanning issue counts as landed in book
 * progress only when the tracker says closed AND `verifyEveryMemberPr` proves
 * every member PR merged. An early closure reads `incomplete` and keeps its
 * dependents blocked; ordinary issues keep the legacy result exactly.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrderBook } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockHasRegisteredMembers, mockVerifyEveryMemberPr } = vi.hoisted(() => ({
  mockHasRegisteredMembers: vi.fn((_issueId: string): boolean => false),
  mockVerifyEveryMemberPr: vi.fn(async (_issueId: string) => ({ merged: false, reason: 'stub', landed: 0, required: 2, repos: [] })),
}));

vi.mock('../../../../src/lib/workspace-manager/issue-members.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/lib/workspace-manager/issue-members.js')>(),
  hasRegisteredMembers: mockHasRegisteredMembers,
}));

vi.mock('../../../../src/lib/cloister/merge-completeness.js', () => ({
  verifyEveryMemberPr: mockVerifyEveryMemberPr,
}));

import {
  clearSpanningLandingMemo,
  computeBookProgress,
  orderIssueLanding,
  readBookSpanningLandings,
  readSpanningLandings,
} from '../../../../src/lib/orders/resolver.js';
import type { BlockerLanding } from '../../../../src/lib/orders/blocker-landing.js';
import { evaluateOrderDispatchEligibility } from '../../../../src/lib/orders/eligibility.js';
import { readReleaseEvidence, type ReleaseEvidenceDeps } from '../../../../src/lib/orders/release-prereqs.js';
import { activeOrderBookIndex } from '../../../../src/lib/cloister/flywheel.js';
import { getOrdersPayload } from '../../../../src/dashboard/server/routes/orders.js';
import type { OrderIssueLookup, OrderIssueState } from '../../../../src/lib/orders/types.js';

const at = '2026-12-21T00:00:00.000Z';

function book(items: Array<{ issue: string; prereqs?: string[] }>): OrderBook {
  return {
    id: '2026-12-21-spanning',
    name: 'spanning',
    status: 'running',
    settings: { laneAConcurrency: 2, posture: 'open' },
    items: items.map((item, index) => ({
      issue: item.issue,
      lane: 'A',
      order: index + 1,
      prereqs: item.prereqs ?? [],
      reVerify: false,
      addedAt: at,
      addedBy: 'operator',
    })),
    createdAt: at,
    updatedAt: at,
  };
}

function lookup(states: Record<string, Partial<OrderIssueState>>): OrderIssueLookup {
  return (ids) => new Map(ids.flatMap((id) => {
    const upper = id.toUpperCase();
    const state = states[upper];
    return state ? [[upper, { issue: upper, open: true, parked: false, ...state }] as const] : [];
  }));
}

const svcBook = book([{ issue: 'SVC-42' }, { issue: 'SVC-43', prereqs: ['SVC-42'] }]);
const svcClosed = lookup({ 'SVC-42': { open: false }, 'SVC-43': { open: true } });

function dependentEligibility(progress: ReturnType<typeof computeBookProgress>, prerequisiteTerminal?: ReadonlyMap<string, boolean>) {
  return evaluateOrderDispatchEligibility({
    book: svcBook,
    progress,
    issueId: 'SVC-43',
    inFlightIssues: new Set(),
    ...(prerequisiteTerminal ? { prerequisiteTerminal } : {}),
  });
}

beforeEach(() => {
  mockHasRegisteredMembers.mockReset();
  mockHasRegisteredMembers.mockImplementation((issueId: string) => issueId.toUpperCase().startsWith('SVC-'));
  mockVerifyEveryMemberPr.mockReset();
  clearSpanningLandingMemo();
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A plan home `.pan` directory holding `books`, for the orders route. */
function panDirWith(books: OrderBook[]): string {
  const root = mkdtempSync(join(tmpdir(), 'pan-6944-progress-'));
  roots.push(root);
  mkdirSync(join(root, 'orders'), { recursive: true });
  for (const value of books) writeFileSync(join(root, 'orders', `${value.id}.json`), JSON.stringify(value), 'utf8');
  writeFileSync(
    join(root, 'orders', 'index.json'),
    JSON.stringify(books.map(({ id, name, status, updatedAt }) => ({ id, name, status, updatedAt }))),
    'utf8',
  );
  return root;
}

describe('computeBookProgress for a spanning issue (PAN-6944)', () => {
  it('reports SVC-42 incomplete when the tracker closed it with deploy unmerged, and keeps the dependent blocked (ac1)', async () => {
    mockVerifyEveryMemberPr.mockResolvedValue({
      merged: false,
      reason: '1 of 2 member PRs merged: deploy has no merged PR',
      landed: 1,
      required: 2,
      repos: [],
    });

    const landings = await readBookSpanningLandings([svcBook], svcClosed);
    const progress = computeBookProgress(svcBook, svcClosed, landings);

    expect(mockVerifyEveryMemberPr).toHaveBeenCalledWith('SVC-42');
    expect(landings.get('SVC-42')).toBe(false);
    expect(progress.items[0]).toEqual({
      issue: 'SVC-42', lane: 'A', order: 1, closed: false, parked: false, terminal: false, incomplete: true,
    });
    expect(progress.landed).toBe(0);
    expect(progress.drained).toBe(false);

    const eligibility = dependentEligibility(progress);
    expect(eligibility.eligible).toBe(false);
    expect(eligibility.code).toBe('prerequisite-unmet');
  });

  it('reads incomplete without a verdict, with an unreadable membership record, or when the proof throws', async () => {
    expect(computeBookProgress(svcBook, svcClosed).items[0]?.incomplete).toBe(true);

    mockHasRegisteredMembers.mockImplementation(() => {
      throw new Error('the record could not be read');
    });
    const unreadable = computeBookProgress(svcBook, svcClosed, new Map());
    expect(unreadable.items[0]).toMatchObject({ closed: false, terminal: false, incomplete: true });

    mockHasRegisteredMembers.mockImplementation((issueId: string) => issueId.startsWith('SVC-'));
    mockVerifyEveryMemberPr.mockRejectedValue(new Error('forge down'));
    expect((await readSpanningLandings(['SVC-42'], svcClosed)).get('SVC-42')).toBe(false);
  });

  it('keeps an early-closed spanning issue non-terminal even when parked', () => {
    const parked = lookup({ 'SVC-42': { open: false, parked: true } });
    expect(orderIssueLanding('SVC-42', parked(['SVC-42']).get('SVC-42'), new Map([['SVC-42', false]]))).toEqual({
      closed: false, parked: true, terminal: false, incomplete: true,
    });
  });

  it('applies the same rule to an external prerequisite from another book', async () => {
    const consumer = book([{ issue: 'APP-7', prereqs: ['SVC-42'] }]);
    const states = lookup({ 'SVC-42': { open: false }, 'APP-7': { open: true } });
    mockVerifyEveryMemberPr.mockResolvedValue({ merged: false, reason: 'deploy unmerged', landed: 1, required: 2, repos: [] });

    const unmerged = await readBookSpanningLandings([consumer], states);
    const terminal = new Map([['SVC-42', orderIssueLanding('SVC-42', states(['SVC-42']).get('SVC-42'), unmerged).terminal]]);
    const blocked = evaluateOrderDispatchEligibility({
      book: consumer,
      progress: computeBookProgress(consumer, states, unmerged),
      issueId: 'APP-7',
      inFlightIssues: new Set(),
      prerequisiteTerminal: terminal,
    });
    expect(terminal.get('SVC-42')).toBe(false);
    expect(blocked.code).toBe('prerequisite-unmet');

    mockVerifyEveryMemberPr.mockResolvedValue({ merged: true, reason: 'every member PR merged', landed: 2, required: 2, repos: [] });
    const merged = await readBookSpanningLandings([consumer], states);
    expect(orderIssueLanding('SVC-42', states(['SVC-42']).get('SVC-42'), merged).terminal).toBe(true);
  });

  it('reports an external spanning prerequisite through the orders route by the same rule', async () => {
    const consumer = book([{ issue: 'APP-7', prereqs: ['SVC-42'] }]);
    const stateRoot = panDirWith([consumer]);
    const deps = { stateRoot: () => stateRoot, issueLookup: lookup({ 'SVC-42': { open: false }, 'APP-7': { open: true } }), hasPrd: () => true };
    const terminalOf = (result: Awaited<ReturnType<typeof getOrdersPayload>>) =>
      (result.body as { books: Array<{ prerequisiteTerminal: Record<string, boolean> }> }).books[0]?.prerequisiteTerminal['SVC-42'];

    mockVerifyEveryMemberPr.mockResolvedValue({ merged: false, reason: 'deploy unmerged', landed: 1, required: 2, repos: [] });
    expect(terminalOf(await getOrdersPayload(deps))).toBe(false);

    mockVerifyEveryMemberPr.mockResolvedValue({ merged: true, reason: 'every member PR merged', landed: 2, required: 2, repos: [] });
    expect(terminalOf(await getOrdersPayload(deps))).toBe(true);
  });

  it('answers the orders route in under a second while the forge never answers (PAN-7396)', async () => {
    const stateRoot = panDirWith([book([{ issue: 'APP-7', prereqs: ['SVC-42'] }])]);
    const deps = { stateRoot: () => stateRoot, issueLookup: lookup({ 'SVC-42': { open: false }, 'APP-7': { open: true } }), hasPrd: () => true };
    clearSpanningLandingMemo();
    mockVerifyEveryMemberPr.mockReturnValue(new Promise(() => undefined));
    vi.useFakeTimers();
    try {
      let status: number | undefined;
      void getOrdersPayload(deps).then((result) => { status = result.status; });
      await vi.advanceTimersByTimeAsync(999);
      expect(mockVerifyEveryMemberPr).toHaveBeenCalled();
      expect(status).toBe(200);
    } finally {
      vi.useRealTimers();
      clearSpanningLandingMemo();
    }
  });

  it('reads a proven merge from the forge once, and an unmerged verdict every time', async () => {
    mockVerifyEveryMemberPr.mockResolvedValue({ merged: false, reason: 'deploy unmerged', landed: 1, required: 2, repos: [] });
    await readSpanningLandings(['SVC-42'], svcClosed);
    await readSpanningLandings(['SVC-42'], svcClosed);
    expect(mockVerifyEveryMemberPr).toHaveBeenCalledTimes(2);

    mockVerifyEveryMemberPr.mockResolvedValue({ merged: true, reason: 'every member PR merged', landed: 2, required: 2, repos: [] });
    await readSpanningLandings(['SVC-42'], svcClosed);
    expect((await readSpanningLandings(['SVC-42'], svcClosed)).get('SVC-42')).toBe(true);
    expect(mockVerifyEveryMemberPr).toHaveBeenCalledTimes(3);
  });

  it('counts SVC-42 landed when both PRs merged and the issue is closed (ac2)', async () => {
    mockVerifyEveryMemberPr.mockResolvedValue({ merged: true, reason: 'Every member PR is merged (2 of 2)', landed: 2, required: 2, repos: [] });

    const landings = await readBookSpanningLandings([svcBook], svcClosed);
    const progress = computeBookProgress(svcBook, svcClosed, landings);

    expect(progress.items[0]).toEqual({ issue: 'SVC-42', lane: 'A', order: 1, closed: true, parked: false, terminal: true });
    expect(progress.landed).toBe(1);
    const eligibility = dependentEligibility(progress);
    expect(eligibility.conditions.find((condition) => condition.key === 'prerequisites')?.met).toBe(true);
    expect(eligibility.code).not.toBe('prerequisite-unmet');
  });

  it('carries the merge proof into the dispatch book index', async () => {
    mockVerifyEveryMemberPr.mockResolvedValue({ merged: false, reason: 'deploy unmerged', landed: 1, required: 2, repos: [] });
    const index = await activeOrderBookIndex({
      owners: () => [{ key: 'svc', projectRoot: '/projects/svc' }],
      panDir: () => '/projects/svc/.pan',
      listBooks: () => [svcBook],
      issueLookup: svcClosed,
    });

    const entry = index.byIssue.get('SVC-43')?.[0];
    expect(entry?.progress.items[0]?.incomplete).toBe(true);
    expect(dependentEligibility(entry!.progress).code).toBe('prerequisite-unmet');
  });
});

describe('computeBookProgress for an ordinary issue (ac3)', () => {
  it('matches the result before this change and never reads a merge proof', async () => {
    mockHasRegisteredMembers.mockReturnValue(false);
    const ordinary = book([{ issue: 'PAN-1' }, { issue: 'PAN-2' }, { issue: 'PAN-3', prereqs: ['PAN-1'] }]);
    const states = lookup({ 'PAN-1': { open: false }, 'PAN-2': { open: true, parked: true }, 'PAN-3': { open: true } });

    const landings = await readBookSpanningLandings([ordinary], states);
    const expected = {
      bookId: ordinary.id,
      total: 3,
      landed: 1,
      items: [
        { issue: 'PAN-1', lane: 'A', order: 1, closed: true, parked: false, terminal: true },
        { issue: 'PAN-2', lane: 'A', order: 2, closed: false, parked: true, terminal: true },
        { issue: 'PAN-3', lane: 'A', order: 3, closed: false, parked: false, terminal: false },
      ],
      drained: false,
    };

    expect(computeBookProgress(ordinary, states, landings)).toEqual(expected);
    expect(computeBookProgress(ordinary, states)).toEqual(expected);
    expect(landings.size).toBe(0);
    expect(mockVerifyEveryMemberPr).not.toHaveBeenCalled();
    // The membership record is read only for tracker-closed issues.
    expect(mockHasRegisteredMembers.mock.calls.map(([id]) => id)).toEqual(['PAN-1', 'PAN-1', 'PAN-1']);
  });
});

describe('a merged prerequisite in book reads (PAN-7353, PAN-8314)', () => {
  const chain = book([{ issue: 'PAN-1' }, { issue: 'PAN-2', prereqs: ['PAN-1'] }]);
  const open = lookup({ 'PAN-1': {}, 'PAN-2': {} });
  const merged = () => ({ state: 'merged' as const, number: 5 });
  const landing = (value: BlockerLanding | null) => vi.fn(async (ids: readonly string[]) => new Map(value ? ids.map((id) => [id, value]) : []));

  beforeEach(() => {
    mockHasRegisteredMembers.mockReturnValue(false);
  });

  it('marks the open prerequisite merged and leaves landed and drained as they were', async () => {
    const landings = await readBookSpanningLandings([chain], open, { blockerLandings: landing({ state: 'landed' }) });
    const progress = computeBookProgress(chain, open, landings);

    expect(progress.items[0]).toEqual({
      issue: 'PAN-1', lane: 'A', order: 1, closed: false, parked: false, terminal: false, merged: true,
    });
    expect(progress.landed).toBe(0);
    expect(progress.drained).toBe(false);
  });

  it.each<[BlockerLanding | null, boolean]>([
    [{ state: 'landed' }, true], [null, false], [{ state: 'main-checking' }, false], [{ state: 'main-red' }, false],
    [{ state: 'main-unknown' }, false], [{ state: 'more-to-land', why: 'w' }, false], [{ state: 'taken-back' }, false],
  ])('a prerequisite with the landing %j makes its dependent startable: %s', async (value, startable) => {
    const peekMerge = vi.fn(merged);
    const landings = await readBookSpanningLandings([chain], open, { peekMerge, blockerLandings: landing(value) });
    const progress = computeBookProgress(chain, open, landings);
    expect(evaluateOrderDispatchEligibility({ book: chain, progress, issueId: 'PAN-2', inFlightIssues: new Set() }).eligible).toBe(startable);
    expect(peekMerge).not.toHaveBeenCalled();
  });

  it('releases on the merge alone on GitLab', async () => {
    const blockerLandings = landing(null);
    for (const [answer, size] of [[merged(), 1], [null, 0], [{ state: 'open-pr' as const, number: 9 }, 0]] as const) {
      expect((await readBookSpanningLandings([chain], open, { peekMerge: () => answer, releasesOnMerge: () => true, blockerLandings })).size).toBe(size);
    }
    expect(blockerLandings.mock.calls.flat(2)).toEqual([]);
  });

  it('asks about no epic, parked, reopened or closed issue, no item nobody depends on, and no complete book', async () => {
    const blockerLandings = landing({ state: 'landed' });
    const guarded = book([
      { issue: 'PAN-1' }, { issue: 'PAN-2' }, { issue: 'PAN-3' }, { issue: 'PAN-4' }, { issue: 'PAN-5' },
      { issue: 'PAN-9', prereqs: ['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4'] },
    ]);
    const states = lookup({
      'PAN-1': { epic: true }, 'PAN-2': { parked: true }, 'PAN-3': { closedOut: true },
      'PAN-4': { open: false }, 'PAN-5': {}, 'PAN-9': {},
    });

    const landings = await readBookSpanningLandings([guarded, { ...chain, status: 'complete' }], states, { blockerLandings });

    expect(blockerLandings.mock.calls.flat(2)).toEqual([]);
    expect(landings.size).toBe(0);
  });

  it('adds nothing when the issue lookup throws', async () => {
    const landings = await readBookSpanningLandings([chain], () => { throw new Error('no store'); }, { blockerLandings: landing({ state: 'landed' }) });
    expect(landings.size).toBe(0);
  });
});

describe('release wait for a parked producer (PAN-6944)', () => {
  it('never counts a parked producer, taking producerParked from book progress', async () => {
    const producer = computeBookProgress(book([{ issue: 'LIB-7' }]), lookup({ 'LIB-7': { open: false, parked: true } }));
    const deps: ReleaseEvidenceDeps = {
      git: vi.fn(async () => ({ stdout: '' })),
      findMergedPr: vi.fn(async () => ({ mergeCommit: 'abc' })),
      producerRepos: vi.fn(() => []),
    };
    mockHasRegisteredMembers.mockReturnValue(false);

    const result = await readReleaseEvidence(
      { project: 'library', issue: 'LIB-7', tag: 'v2.4.0' },
      { producerParked: producer.items[0]!.parked },
      deps,
    );

    expect(result.state).toBe('waiting');
    expect(deps.producerRepos).not.toHaveBeenCalled();
    expect(deps.findMergedPr).not.toHaveBeenCalled();
  });
});

describe('a reader that answers from local state (PAN-7396)', () => {
  it('waits no longer than waitMs, shares the running proof, and has its verdict on the next read', async () => {
    vi.useFakeTimers();
    try {
      clearSpanningLandingMemo();
      mockHasRegisteredMembers.mockReturnValue(true);
      let answer!: (value: { merged: boolean }) => void;
      const verifyMerged = vi.fn(() => new Promise<{ merged: boolean }>((resolve) => { answer = resolve; }));
      const closed = lookup({ 'SVC-42': { open: false }, 'SVC-43': {} });
      const read = () => readBookSpanningLandings([svcBook], closed, { verifyMerged, waitMs: 100 });
      for (let i = 0; i < 2; i += 1) {
        const landings = read();
        await vi.advanceTimersByTimeAsync(100);
        expect((await landings).get('SVC-42')).toBe(false);
      }
      expect(verifyMerged).toHaveBeenCalledTimes(1);
      answer({ merged: true });
      await vi.advanceTimersByTimeAsync(0);
      expect((await read()).get('SVC-42')).toBe(true);
    } finally {
      vi.useRealTimers();
      clearSpanningLandingMemo();
      mockHasRegisteredMembers.mockReturnValue(false);
    }
  });
});
