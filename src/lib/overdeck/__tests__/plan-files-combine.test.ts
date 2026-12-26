/** PAN-4166: how two versions of the planning files become one. */
import { describe, expect, it } from 'vitest';

import { combineOrderIndex, combinePlanFile, SEQUENCE_PATH } from '../plan-files-combine.js';

const PATH = '.pan/orders/intake.json';
const item = (issue: string, extra: Record<string, unknown> = {}) => ({
  issue, lane: 'A', order: 1, prereqs: [], reVerify: false, addedAt: '2026-12-20T00:00:00.000Z', addedBy: 'test', ...extra,
});
const book = (items: unknown[], extra: Record<string, unknown> = {}): string => JSON.stringify({
  id: 'intake', name: 'Intake', status: 'ready', settings: { laneAConcurrency: 8, posture: 'open' }, items,
  createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z', ...extra,
});
const sequence = (date: string): string => `# Backlog Sequence\n\n_Last sequenced: ${date} · model: m · open: 1_\n`;
const combine = (base: string | null, local: string | null, upstream: string | null) => combinePlanFile(PATH, { base, local, upstream });
const issuesOf = (result: ReturnType<typeof combine>): string[] =>
  result.ok && result.value ? (JSON.parse(result.value) as { items: Array<{ issue: string }> }).items.map((entry) => entry.issue) : [];

describe('combinePlanFile', () => {
  it('takes a file that only one side changed as it is', () => {
    expect(combine('a', 'b', 'a')).toEqual({ ok: true, value: 'b' });
    expect(combine('a', 'a', 'b')).toEqual({ ok: true, value: 'b' });
    expect(combine('a', null, 'a')).toEqual({ ok: true, value: null });
  });

  it('refuses a file that one side deleted and the other changed', () => {
    expect(combine('a', null, 'b')).toMatchObject({ ok: false, reason: expect.stringContaining('deleted on one side') });
  });

  it('takes the sequence with the newer date, whichever side has it', () => {
    const [older, newer] = [sequence('2026-12-23T05:06:06.000Z'), sequence('2026-12-26T21:03:43.000Z')];
    expect(combinePlanFile(SEQUENCE_PATH, { base: 'x', local: newer, upstream: older })).toEqual({ ok: true, value: newer });
    expect(combinePlanFile(SEQUENCE_PATH, { base: 'x', local: older, upstream: newer })).toEqual({ ok: true, value: newer });
    expect(combinePlanFile(SEQUENCE_PATH, { base: 'x', local: 'no date', upstream: newer })).toMatchObject({ ok: false });
  });

  it('keeps additions of both sides and a removal of one', () => {
    const base = book([item('PAN-1'), item('PAN-2')]);
    const result = combine(base, book([item('PAN-1'), item('PAN-3')]), book([item('PAN-1'), item('PAN-2'), item('PAN-4')]));
    expect(issuesOf(result)).toEqual(['PAN-1', 'PAN-3', 'PAN-4']);
  });

  it('takes the entry of upstream when both sides added the same issue in the same way', () => {
    const result = combine(book([]), book([item('PAN-1', { addedBy: 'me', order: 4 })]), book([item('PAN-1', { addedBy: 'them' })], { updatedAt: '2026-12-21T00:00:00.000Z' }));
    expect(result.ok && result.value).toContain('"them"');
    expect(result.ok && result.value).toContain('"updatedAt": "2026-12-21T00:00:00.000Z"');
  });

  it('names the entry or the field that both sides changed differently', () => {
    const base = book([item('PAN-1')]);
    expect(combine(base, book([item('PAN-1', { lane: 'B' })]), book([item('PAN-1', { reVerify: true })])))
      .toEqual({ ok: false, reason: 'PAN-1 in order book intake was changed on both sides' });
    expect(combine(base, book([]), book([item('PAN-1', { lane: 'B' })])))
      .toEqual({ ok: false, reason: 'PAN-1 in order book intake was changed on both sides' });
    expect(combine(base, book([item('PAN-1')], { name: 'A' }), book([item('PAN-1')], { name: 'B' })))
      .toEqual({ ok: false, reason: '"name" of order book intake was changed on both sides' });
  });

  it('refuses a book that cannot be read', () => {
    expect(combine(book([]), '{', book([item('PAN-1')]))).toEqual({ ok: false, reason: `${PATH} is not valid JSON` });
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
