/** PAN-7198: the readiness and progress of a plan, moved from the old viewer's panel and full-screen summary. */
import { describe, expect, it } from 'vitest';
import { buildReadinessVerdict, summarizePlan, type ReadinessItem, type ReadinessPlan } from './readiness';

const item = (id: string, status = 'pending', metadata: ReadinessItem['metadata'] = {}): ReadinessItem => ({ id, status, metadata });
const doc = (items: ReadinessItem[], edges?: Array<[string, string]>): ReadinessPlan => ({
  plan: { items, ...(edges ? { edges: edges.map(([from, to]) => ({ from, to, type: 'blocks' })) } : {}) },
});
const own = (entry: ReadinessItem) => entry.status;

describe('buildReadinessVerdict', () => {
  it('puts the open items in waves, in the order of the blocking edges', () => {
    const plan = doc([item('a', 'completed'), item('b'), item('c'), item('d'), item('e', 'cancelled')], [['a', 'b'], ['b', 'c'], ['e', 'd']]);
    expect(buildReadinessVerdict(plan, own).waves).toEqual([['b', 'd'], ['c']]);
  });

  it('leaves out items that are running, in progress or blocked, and what waits for them', () => {
    const plan = doc([item('a', 'running'), item('b', 'in_progress'), item('c', 'blocked'), item('d'), item('e')], [['b', 'd']]);
    expect(buildReadinessVerdict(plan, own).waves).toEqual([['e']]);
  });

  it('reads the live status, not the one in the file', () => {
    const plan = doc([item('a'), item('b')], [['a', 'b']]);
    expect(buildReadinessVerdict(plan, (entry) => (entry.id === 'a' ? 'completed' : entry.status)).waves).toEqual([['b']]);
  });

  it('puts every open item in the first wave of a plan without edges, and names an item without an ID by its position', () => {
    expect(buildReadinessVerdict(doc([item('a'), { status: 'pending' }]), own)).toEqual({
      waves: [['a', '@1']], conflicts: [], ownership: { declared: false, issues: [] },
    });
  });

  it('compares what the items own, without an item that is cancelled live', () => {
    const owns = { owns: ['start one job per event'] };
    const plan = doc([item('handler', 'pending', owns), item('queue', 'pending', owns)]);
    expect(buildReadinessVerdict(plan, own).ownership.issues).toMatchObject([{ rule: 'owner-duplicate', itemIds: ['handler', 'queue'] }]);
    expect(buildReadinessVerdict(plan, (entry) => (entry.id === 'queue' ? 'cancelled' : entry.status)).ownership)
      .toEqual({ declared: true, issues: [] });
  });

  it('pairs the items that share a file, and any item whose scope is uncertain', () => {
    const plan = doc([
      item('a', 'pending', { files_scope: ['src/z.ts', 'src/shared.ts'] }),
      item('b', 'pending', { files_scope: ['src/shared.ts', 'src/z.ts', 7] }),
      item('c', 'pending', { files_scope: ['src/c.ts'], files_scope_confidence: 'low' }),
    ]);
    expect(buildReadinessVerdict(plan, own).conflicts).toEqual([
      { itemIds: ['a', 'b'], sharedFiles: ['src/shared.ts', 'src/z.ts'], reason: 'file_overlap' },
      { itemIds: ['a', 'c'], sharedFiles: [], reason: 'low_confidence' },
      { itemIds: ['b', 'c'], sharedFiles: [], reason: 'low_confidence' },
    ]);
  });
});

describe('summarizePlan', () => {
  it('counts what is complete, running, ready and waiting, and the lanes', () => {
    const plan = doc([item('done', 'completed'), item('running', 'running'), item('ready'), item('waiting')], [['running', 'waiting']]);
    expect(summarizePlan(plan, own)).toEqual({ completed: 1, total: 4, percent: 25, happeningNow: 1, ready: 1, waiting: 1, lanes: 2 });
  });

  it('counts a running item once, also when it waits for another one', () => {
    const plan = doc([item('a', 'in_progress'), item('b', 'in_progress')], [['a', 'b']]);
    expect(summarizePlan(plan, own)).toMatchObject({ happeningNow: 2, ready: 0, waiting: 0 });
  });

  it('answers for an empty plan, a finished one and one with a cycle', () => {
    expect(summarizePlan(doc([]), own)).toMatchObject({ total: 0, percent: 0, lanes: 0 });
    expect(summarizePlan(doc([item('a', 'completed')]), own)).toMatchObject({ percent: 100, lanes: 0 });
    expect(summarizePlan(doc([item('a'), item('b')], [['a', 'b'], ['b', 'a']]), own)).toMatchObject({ waiting: 2, lanes: 1 });
  });
});
