import { describe, expect, it } from 'vitest';

import { NO_WORK_FILTERS, WORK_FILTER_PARAMS, readWorkFilters, writeWorkFilters, type WorkFilters } from './workFilters';

function written(search: string, patch: Partial<WorkFilters>): string {
  const params = new URLSearchParams(search);
  writeWorkFilters(params, patch);
  return params.toString();
}

describe('the filters of Work in the address (PAN-8035)', () => {
  it('reads no filter from an empty address, and writes none', () => {
    expect(readWorkFilters('')).toEqual(NO_WORK_FILTERS);
    expect(written('', {})).toBe('');
  });

  it('reads back every filter that it writes', () => {
    const all: WorkFilters = {
      show: 'canceled', phase: 'review', blocked: true, noPr: true, ready: true, closedOut: true, doneAll: true, sort: 'open', group: 'label',
    };
    const search = written('', all);
    expect(search).toBe('show=canceled&phase=review&blocked=1&noPr=1&ready=1&closedOut=1&done=all&sort=open&group=label');
    expect([...new URLSearchParams(search).keys()]).toEqual([...WORK_FILTER_PARAMS]);
    expect(readWorkFilters(search)).toEqual(all);
    expect(written(search, NO_WORK_FILTERS)).toBe('');
  });

  it.each(['not-started', 'planned', 'building', 'review', 'done'] as const)('keeps the group %s', (phase) => {
    expect(readWorkFilters(`?phase=${phase}`)).toEqual({ ...NO_WORK_FILTERS, phase });
  });

  it.each([
    ['ship', { phase: 'review' }],
    ['review', { phase: 'review' }],
    ['work', { phase: 'building' }],
    ['plan', { phase: 'planned' }],
    ['ready', { phase: 'not-started', ready: true }],
  ] as const)('reads phase=%s of the old List', (phase, expected) => {
    expect(readWorkFilters(`?phase=${phase}`)).toEqual({ ...NO_WORK_FILTERS, ...expected });
  });

  it('keeps the old switches and the old order', () => {
    expect(readWorkFilters('?phase=ship&blocked=1&noPr=1&sort=newest'))
      .toEqual({ ...NO_WORK_FILTERS, phase: 'review', blocked: true, noPr: true, sort: 'newest' });
  });

  it('writes an old address in the new form with the next change', () => {
    expect(written('project=a&phase=ready&issue=PAN-1', { sort: 'newest' })).toBe('project=a&issue=PAN-1&phase=not-started&ready=1&sort=newest');
  });

  it.each(['show=all', 'phase=todo', 'phase=toString', 'done=1', 'sort=priority', 'group=step'])('takes the unknown value %s as absent', (search) => {
    expect(readWorkFilters(search)).toEqual(NO_WORK_FILTERS);
    expect(written(search, {})).toBe('');
  });
});
