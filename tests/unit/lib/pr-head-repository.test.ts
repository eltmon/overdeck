import { describe, expect, it } from 'vitest';

import { isOwnRepository, ownProjectMergeRequests, ownRepositoryRows } from '../../../src/lib/pr-head-repository.js';

describe('isOwnRepository (PAN-6285)', () => {
  const own = { id: 1, full_name: 'Acme/Demo' };

  it.each([
    ['the same id, whatever the name says', { id: 1, full_name: 'acme/renamed' }, true],
    ['the same id with no name', { id: 1 }, true],
    ['another id under the same name', { id: 2, full_name: 'Acme/Demo' }, false],
    ['the same name in another case, with no id', { full_name: 'acme/demo' }, true],
    ['another owner', { full_name: 'stranger/demo' }, false],
    ['a deleted fork', null, false],
    ['a payload without the head repository', undefined, false],
    ['a reference that names nothing', {}, false],
  ])('%s', (_label, head, expected) => {
    expect(isOwnRepository(head, own)).toBe(expected);
  });

  it('is false when the project repository is unknown', () => {
    expect(isOwnRepository({ id: 1 }, undefined)).toBe(false);
    expect(isOwnRepository({}, {})).toBe(false);
  });
});

describe('ownRepositoryRows (PAN-6285)', () => {
  it('keeps only rows GitHub says are not from a fork', () => {
    const rows = [
      { number: 1, isCrossRepository: true },
      { number: 2, isCrossRepository: false },
      { number: 3, isCrossRepository: null },
      { number: 4 },
    ];
    expect(ownRepositoryRows(rows).map((row) => row.number)).toEqual([2]);
  });
});

describe('ownProjectMergeRequests (PAN-6285)', () => {
  it('drops a fork and a deleted fork, and keeps rows that carry no project ids', () => {
    const rows = [
      { iid: 1, source_project_id: 9, target_project_id: 5 },
      { iid: 2, source_project_id: 5, target_project_id: 5 },
      { iid: 3, source_project_id: null, target_project_id: 5 },
      { iid: 4 },
    ];
    expect(ownProjectMergeRequests(rows).map((row) => row.iid)).toEqual([2, 4]);
  });
});
