import { describe, expect, it } from 'vitest';

import type { CommitCheckRuns } from '../../../../src/lib/overdeck/pull-requests.js';
import type { ProjectConfig } from '../../../../src/lib/projects.js';
import {
  OVERDECK_MAIN_VERIFY_REQUIRED_CHECKS,
  allChecksGreen,
  allChecksPrimaryObserved,
  ranCheckNames,
  resolveMainVerifyChecks,
} from '../../../../src/lib/lifecycle/dod-main-verify-checks.js';

const runs = (successful: string[], failed: string[] = [], pending: string[] = []): CommitCheckRuns => ({
  total: successful.length + failed.length + pending.length,
  names: [...successful, ...failed, ...pending],
  successful,
  failed,
  pending,
});

describe('resolveMainVerifyChecks', () => {
  it('returns [] for a project with no list and a non-Overdeck slug', () => {
    const project = { name: 'bt', path: '/x' } as ProjectConfig;
    expect(resolveMainVerifyChecks(project, 'eltmon/botstogether')).toEqual([]);
  });

  it("returns the project's own list when set", () => {
    const project = { name: 'bt', path: '/x', main_verify_required_checks: ['test'] } as ProjectConfig;
    expect(resolveMainVerifyChecks(project, 'eltmon/botstogether')).toEqual(['test']);
  });

  it('returns the Overdeck list for a null project on eltmon/overdeck, case-insensitively', () => {
    expect(resolveMainVerifyChecks(null, 'eltmon/overdeck')).toEqual(OVERDECK_MAIN_VERIFY_REQUIRED_CHECKS);
    expect(resolveMainVerifyChecks(null, 'Eltmon/Overdeck')).toEqual(OVERDECK_MAIN_VERIFY_REQUIRED_CHECKS);
  });

  it("prefers the project's own list over the Overdeck list on eltmon/overdeck", () => {
    const project = { name: 'overdeck', path: '/x', main_verify_required_checks: ['selftest'] } as ProjectConfig;
    expect(resolveMainVerifyChecks(project, 'eltmon/overdeck')).toEqual(['selftest']);
  });

  it('treats an empty list as unset (all-checks mode)', () => {
    const project = { name: 'okf', path: '/x', main_verify_required_checks: [] } as ProjectConfig;
    expect(resolveMainVerifyChecks(project, 'eltmon/okf')).toEqual([]);
  });
});

describe('allChecksGreen', () => {
  it('is true with at least one success, nothing failed, nothing pending', () => {
    expect(allChecksGreen(runs(['test']))).toBe(true);
  });

  it('is false with a failed run', () => {
    expect(allChecksGreen(runs([], ['test']))).toBe(false);
  });

  it('is false with a pending run', () => {
    expect(allChecksGreen(runs([], [], ['test']))).toBe(false);
  });

  it('is false when every run is skipped or neutral (none successful/failed/pending)', () => {
    const allSkipped: CommitCheckRuns = { total: 2, names: ['a', 'b'], successful: [], failed: [], pending: [] };
    expect(allChecksGreen(allSkipped)).toBe(false);
  });

  it('is false with zero runs', () => {
    expect(allChecksGreen(runs([]))).toBe(false);
  });
});

describe('ranCheckNames', () => {
  it('deduplicates successful names', () => {
    expect(ranCheckNames(runs(['selftest', 'selftest']))).toEqual(['selftest']);
  });

  it('excludes names present only in `names` (skipped/neutral runs)', () => {
    const checks: CommitCheckRuns = {
      total: 2,
      names: ['test', 'Mintlify Deployment'],
      successful: ['test'],
      failed: [],
      pending: [],
    };
    expect(ranCheckNames(checks)).toEqual(['test']);
  });
});

describe('allChecksPrimaryObserved', () => {
  const prefix = 'no main_verify_required_checks set, so every check run must pass: ';

  it('reports zero check runs', () => {
    expect(allChecksPrimaryObserved(runs([]), 'abc123')).toBe(`${prefix}no check runs reported on abc123`);
  });

  it('reports failed check runs', () => {
    expect(allChecksPrimaryObserved(runs([], ['test']), 'abc123'))
      .toBe(`${prefix}check runs not successful on abc123: test`);
  });

  it('reports pending check runs', () => {
    expect(allChecksPrimaryObserved(runs([], [], ['test']), 'abc123'))
      .toBe(`${prefix}check runs still running on abc123: test`);
  });

  it('reports an all-skipped-or-neutral outcome', () => {
    const allSkipped: CommitCheckRuns = { total: 2, names: ['a', 'b'], successful: [], failed: [], pending: [] };
    expect(allChecksPrimaryObserved(allSkipped, 'abc123'))
      .toBe(`${prefix}no check run on abc123 concluded success (all skipped or neutral)`);
  });
});
