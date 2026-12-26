import { describe, expect, it } from 'vitest';

import type { OrderBook, OrderBookItem, ReleasePrereq } from '@overdeck/contracts';

import {
  evaluateOrderDispatchEligibility,
  releasePrereqKey,
  releasesSatisfied,
  type OrderReleaseState,
} from '../../../../src/lib/orders/eligibility.js';
import type { OrderBookProgress } from '../../../../src/lib/orders/types.js';
import { getDispatchableItems, hasFileOverlap } from '../../../../src/lib/xbrief/dag.js';
import type { XBriefDocument, XBriefItem } from '../../../../src/lib/xbrief/types.js';

const LIB_RELEASE: ReleasePrereq = { project: 'library', issue: 'LIB-7', tag: 'v2.4.0' };
const LIB_EVIDENCE = { ...LIB_RELEASE, object: 'a'.repeat(40), commit: 'b'.repeat(40) };

function item(issue: string, extra: Partial<OrderBookItem> = {}): OrderBookItem {
  return {
    issue,
    lane: 'A',
    order: 0,
    prereqs: [],
    reVerify: false,
    addedAt: '2026-12-01T00:00:00Z',
    addedBy: 'test',
    ...extra,
  };
}

function book(items: OrderBookItem[]): OrderBook {
  return {
    id: 'book-1',
    name: 'Library rollout',
    status: 'running',
    settings: { laneAConcurrency: 2, posture: 'open' },
    items,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  };
}

function progress(b: OrderBook, terminal: Record<string, boolean>): OrderBookProgress {
  return {
    bookId: b.id,
    total: b.items.length,
    landed: 0,
    drained: false,
    items: b.items.map((entry) => ({
      issue: entry.issue,
      lane: entry.lane,
      order: entry.order,
      closed: terminal[entry.issue] === true,
      parked: false,
      terminal: terminal[entry.issue] === true,
    })),
  };
}

function svcBook(): OrderBook {
  return book([
    item('LIB-7', { order: 0 }),
    item('SVC-42', { order: 1, prereqs: ['LIB-7'], releasePrereqs: [LIB_RELEASE] }),
  ]);
}

function evaluate(b: OrderBook, issueId: string, releaseStates?: ReadonlyMap<string, OrderReleaseState>) {
  return evaluateOrderDispatchEligibility({
    book: b,
    progress: progress(b, { 'LIB-7': true }),
    issueId,
    inFlightIssues: new Set(),
    ...(releaseStates ? { releaseStates } : {}),
  });
}

describe('releasesSatisfied', () => {
  it('passes with no requirements', () => {
    expect(releasesSatisfied(undefined, [])).toBe(true);
    expect(releasesSatisfied([], [])).toBe(true);
  });

  it('requires every triple to match project, issue and tag', () => {
    expect(releasesSatisfied([LIB_RELEASE], [LIB_EVIDENCE])).toBe(true);
    expect(releasesSatisfied([LIB_RELEASE], [{ ...LIB_EVIDENCE, tag: 'v2.4.1' }])).toBe(false);
    expect(releasesSatisfied([LIB_RELEASE], [{ ...LIB_EVIDENCE, project: 'other' }])).toBe(false);
    expect(releasesSatisfied([LIB_RELEASE], [{ ...LIB_EVIDENCE, issue: 'LIB-8' }])).toBe(false);
    expect(releasesSatisfied([LIB_RELEASE, { project: 'deploy', issue: 'DEP-1', tag: 'v1' }], [LIB_EVIDENCE])).toBe(false);
  });
});

describe('evaluateOrderDispatchEligibility release condition', () => {
  it('release-eligibility.ac1: SVC-42 with an unmet release triple waits for the library tag', () => {
    const result = evaluate(svcBook(), 'SVC-42');
    expect(result.eligible).toBe(false);
    expect(result.code).toBe('release-unmet');
    const condition = result.conditions.find((entry) => entry.key === 'release-prerequisites');
    expect(condition).toEqual({ key: 'release-prerequisites', met: false, detail: 'Waiting for library tag v2.4.0' });
    // The ordinary prerequisite is still reported on its own, and is met.
    expect(result.conditions.find((entry) => entry.key === 'prerequisites')?.met).toBe(true);
  });

  it('waits when the evidence read says waiting, and names a read failure separately', () => {
    const waiting = evaluate(svcBook(), 'SVC-42', new Map([[releasePrereqKey(LIB_RELEASE), { state: 'waiting', reason: 'tag absent' }]]));
    expect(waiting.conditions.find((entry) => entry.key === 'release-prerequisites')?.detail).toBe('Waiting for library tag v2.4.0');

    const failed = evaluate(svcBook(), 'SVC-42', new Map([[releasePrereqKey(LIB_RELEASE), { state: 'error', reason: 'origin unreachable' }]]));
    expect(failed.eligible).toBe(false);
    expect(failed.conditions.find((entry) => entry.key === 'release-prerequisites')?.detail)
      .toBe('Cannot read library tags: origin unreachable');

    const refused = evaluate(svcBook(), 'SVC-42', new Map([[releasePrereqKey(LIB_RELEASE), { state: 'refused', reason: 'Tag does not contain the merged commit' }]]));
    expect(refused.eligible).toBe(false);
    expect(refused.conditions.find((entry) => entry.key === 'release-prerequisites')?.detail)
      .toBe('library tag v2.4.0 is refused: Tag does not contain the merged commit');
  });

  it('release-eligibility.ac3: evidence for every triple and terminal ordinary prerequisites is eligible', () => {
    const states = new Map<string, OrderReleaseState>([[releasePrereqKey(LIB_RELEASE), { state: 'satisfied' }]]);
    const result = evaluate(svcBook(), 'SVC-42', states);
    expect(result.eligible).toBe(true);
    expect(result.conditions.find((entry) => entry.key === 'release-prerequisites')?.met).toBe(true);
  });

  it('keeps ordinary items without release prerequisites unchanged', () => {
    const result = evaluate(svcBook(), 'LIB-7');
    expect(result.eligible).toBe(true);
    expect(result.conditions.map((entry) => entry.key))
      .toEqual(['book-membership', 'pickup-posture', 'lane-slot', 'prerequisites', 'prd-reverified']);
  });
});

function xbItem(id: string, extra: Partial<XBriefItem> = {}): XBriefItem {
  return { id, title: id, status: 'pending', ...extra };
}

function xbDoc(items: XBriefItem[], edges: Array<{ from: string; to: string }>): XBriefDocument {
  return {
    xBRIEFInfo: { version: '1.0', created: '2026-12-01T00:00:00Z' },
    plan: {
      id: 'PLAN',
      title: 'Plan',
      status: 'active',
      items,
      edges: edges.map((edge) => ({ ...edge, type: 'blocks' as const })),
    },
  };
}

describe('getDispatchableItems release waits', () => {
  const doc = xbDoc(
    [
      xbItem('consume', { releasePrereqs: [LIB_RELEASE] }),
      xbItem('after-consume'),
      xbItem('independent'),
    ],
    [{ from: 'consume', to: 'after-consume' }],
  );

  it('release-eligibility.ac2: independent task runs while the waiting task and its dependents hold', () => {
    const ids = getDispatchableItems(doc, new Set()).map((entry) => entry.id);
    expect(ids).toEqual(['independent']);
  });

  it('dispatches the waiting task once matching evidence is passed', () => {
    const ids = getDispatchableItems(doc, new Set(), [LIB_EVIDENCE]).map((entry) => entry.id);
    expect(ids).toEqual(['consume', 'independent']);
  });
});

describe('hasFileOverlap across repos', () => {
  const scope = (files: string[]) => ({ files_scope: files });

  it('compares only items in the same repo (absent = home)', () => {
    const running = xbItem('a', { metadata: scope(['src/index.ts']) });
    expect(hasFileOverlap([running], xbItem('b', { metadata: scope(['src/index.ts']) }))).toBe(true);
    expect(hasFileOverlap([running], xbItem('c', { repo: 'library', metadata: scope(['src/index.ts']) }))).toBe(false);
    const runningLib = xbItem('d', { repo: 'library', metadata: scope(['src/**']) });
    expect(hasFileOverlap([runningLib], xbItem('e', { repo: 'library', metadata: scope(['src/index.ts']) }))).toBe(true);
  });
});

describe('a merged prerequisite (PAN-7353)', () => {
  const dependent = () => book([item('PAN-1', { order: 0 }), item('PAN-2', { order: 1, prereqs: ['PAN-1'] })]);

  function evaluateDependent(merged: boolean, wait?: string) {
    const b = dependent();
    const rows = progress(b, {});
    return evaluateOrderDispatchEligibility({
      book: b,
      progress: {
        ...rows,
        items: rows.items.map((row) => (row.issue === 'PAN-1' && merged ? { ...row, merged: true as const } : row)),
      },
      issueId: 'PAN-2',
      inFlightIssues: new Set(),
      ...(wait ? { prerequisiteWaits: new Map([['PAN-1', wait]]) } : {}),
    });
  }

  it('passes the prerequisites condition although the row is not terminal', () => {
    const result = evaluateDependent(true);
    expect(result.eligible).toBe(true);
    expect(result.conditions.find((c) => c.key === 'prerequisites')?.met).toBe(true);
  });

  it('names what is missing when a wait text is given', () => {
    const result = evaluateDependent(false, 'is not merged yet (pull request #9 is open) and is not parked');
    expect(result.message).toBe(
      'Issue PAN-2 cannot start because prerequisite PAN-1 is not merged yet (pull request #9 is open) and is not parked.',
    );
    expect(result.conditions.find((c) => c.key === 'prerequisites')?.detail)
      .toBe('Prerequisite PAN-1 is not merged yet (pull request #9 is open) and is not parked.');
  });

  it('keeps the present text without a wait text', () => {
    expect(evaluateDependent(false).message)
      .toBe('Issue PAN-2 cannot start because prerequisite PAN-1 has not landed or been parked.');
  });
});
