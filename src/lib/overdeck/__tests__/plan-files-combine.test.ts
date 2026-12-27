/** PAN-4166: how two versions of the planning files become one. */
import { describe, expect, it } from 'vitest';

import { combineOrderIndex, combinePlanFile } from '../plan-files-combine.js';

const PATH = '.pan/orders/intake.json';
const item = (issue: string, extra: Record<string, unknown> = {}) => ({
  issue, lane: 'A', order: 1, prereqs: [], reVerify: false, addedAt: '2026-12-20T00:00:00.000Z', addedBy: 'test', ...extra,
});
const book = (items: unknown[], extra: Record<string, unknown> = {}): string => JSON.stringify({
  id: 'intake', name: 'Intake', status: 'ready', settings: { laneAConcurrency: 8, posture: 'open' }, items,
  createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z', ...extra,
});
const combine = (base: string | null, local: string | null, upstream: string | null, earlierLocal: Array<string | null> = []) => combinePlanFile(PATH, {
  base, local, upstream, history: async (side, read) => (side === 'local' ? [...earlierLocal, local] : [upstream]).map(read),
});
const issuesOf = (result: Awaited<ReturnType<typeof combine>>): string[] =>
  result.ok && result.value.text ? (JSON.parse(result.value.text) as { items: Array<{ issue: string }> }).items.map((entry) => entry.issue) : [];

describe('combinePlanFile', () => {
  it('takes a file that only one side changed as it is', async () => {
    expect(await combine('a', 'b', 'a')).toEqual({ ok: true, value: { text: 'b' } });
    const history = async <T>(side: string, read: (text: string | null) => T) => [read(side === 'local' ? 'a' : 'b')];
    expect(await combinePlanFile('.pan/backlog/other.txt', { base: 'a', local: 'a', upstream: 'b', history })).toEqual({ ok: true, value: { text: 'b' } });
    expect(await combine('a', null, 'a')).toEqual({ ok: true, value: { text: null } });
  });

  it('refuses a file that one side deleted and the other changed', async () => {
    expect(await combine('a', null, 'b')).toMatchObject({ ok: false, reason: expect.stringContaining('deleted on one side') });
  });

  it('keeps additions of both sides and a removal of one', async () => {
    const base = book([item('PAN-1'), item('PAN-2')]);
    const result = await combine(base, book([item('PAN-1'), item('PAN-3')]), book([item('PAN-1'), item('PAN-2'), item('PAN-4')]));
    expect(issuesOf(result)).toEqual(['PAN-1', 'PAN-3', 'PAN-4']);
  });

  it('takes the entry of upstream when both sides added the same issue in the same way', async () => {
    const result = await combine(book([]), book([item('PAN-1', { addedBy: 'me', order: 4 })]), book([item('PAN-1', { addedBy: 'them' })], { updatedAt: '2026-12-21T00:00:00.000Z' }));
    expect(result.ok && result.value.text).toContain('"them"');
    expect(result.ok && result.value.text).toContain('"updatedAt": "2026-12-21T00:00:00.000Z"');
  });

  it('numbers a lane again when both sides gave out the same number', async () => {
    const base = book([item('PAN-1')]);
    const result = await combine(base, book([item('PAN-1'), item('PAN-3', { order: 2 })]), book([item('PAN-1'), item('PAN-2', { order: 2 })]));
    const items = result.ok ? (JSON.parse(result.value.text!) as { items: Array<{ issue: string; order: number }> }).items : [];
    expect(items.map(({ issue, order }) => [issue, order])).toEqual([['PAN-1', 1], ['PAN-3', 2], ['PAN-2', 3]]);
  });

  it('names the entry or the field that both sides changed differently', async () => {
    const base = book([item('PAN-1')]);
    expect(await combine(base, book([item('PAN-1', { lane: 'B' })]), book([item('PAN-1', { reVerify: true })])))
      .toEqual({ ok: false, reason: 'PAN-1 in order book intake was changed on both sides', plain: 'the entry PAN-1 in the order book intake was changed differently in two places' });
    expect(await combine(base, book([]), book([item('PAN-1', { lane: 'B' })])))
      .toEqual({ ok: false, reason: 'PAN-1 in order book intake was changed on both sides', plain: 'the entry PAN-1 in the order book intake was changed differently in two places' });
    expect(await combine(base, book([item('PAN-1')], { name: 'A' }), book([item('PAN-1')], { name: 'B' })))
      .toEqual({ ok: false, reason: '"name" of order book intake was changed on both sides', plain: 'the name of the order book intake was changed differently in two places' });
  });

  it('keeps a deleted book deleted when upstream only received it', async () => {
    expect(await combine(null, null, 'b', ['b'])).toEqual({ ok: true, value: { text: null } });
    expect(await combine(null, null, 'b')).toEqual({ ok: true, value: { text: 'b' } });
  });

  it('refuses a book that cannot be read', async () => {
    expect(await combine(book([]), '{', book([item('PAN-1')]))).toEqual({ ok: false, reason: `${PATH} is not valid JSON`, plain: 'the order book intake cannot be read' });
  });
});

describe('combineOrderIndex', () => {
  const entry = (id: string) => ({ id, name: id, status: 'ready', updatedAt: 'old' });
  it('keeps the local queue order, adds books of upstream, and drops a book that is gone', () => {
    const result = combineOrderIndex(
      { local: JSON.stringify([entry('b'), entry('gone'), entry('a')]), upstream: JSON.stringify([entry('a'), entry('b'), entry('c')]) },
      (id) => (id === 'gone' ? null : book([], { id, name: id })),
    );
    const ids = result.ok ? (JSON.parse(result.value) as Array<{ id: string; updatedAt: string }>) : [];
    expect(ids.map(({ id }) => id)).toEqual(['b', 'a', 'c']);
    expect(ids[0]?.updatedAt).toBe('2026-12-20T00:00:00.000Z');
  });
});
