import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { latestAutoMergeAllowsSchedule } from '../../cloister/auto-merge-rearm.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../infra.js';
import { cancelPending, getLatestAutoMerge, markMerged, scheduleAutoMergeWithResult } from '../merge-sync.js';

/** PAN-7352: a cancel belongs to one PR, in the real table and the real insert. */
describe('auto-merge rows of one PR', () => {
  const PR_A = 'https://github.com/eltmon/overdeck/pull/7227';
  const PR_B = 'https://github.com/eltmon/overdeck/pull/7344';
  const originalOverdeckHome = process.env.OVERDECK_HOME;
  let testHome: string;

  beforeEach(() => {
    testHome = join(tmpdir(), `latest-auto-merge-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(testHome, { recursive: true });
    process.env.OVERDECK_HOME = testHome;
    closeOverdeckDatabase();
    getOverdeckDatabase().prepare('INSERT INTO issues (id, stage, updated_at) VALUES (?, ?, ?)').run('PAN-7176', 'merging', Date.now());
  });

  afterEach(() => {
    closeOverdeckDatabase();
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
    rmSync(testHome, { recursive: true, force: true });
  });

  /** What the scheduler does once the gate passed. */
  function schedulerInsert(prUrl: string, headSha: string) {
    return scheduleAutoMergeWithResult({
      issueId: 'PAN-7176', prUrl, projectKey: 'overdeck', scheduledMergeAt: '2026-12-24T10:33:00.000Z', headSha,
      canSchedule: (latest) => latestAutoMergeAllowsSchedule(latest, { url: prUrl, headSha }),
    });
  }

  it('keeps the cancelled PR cancelled at a new head, and schedules another PR of the issue', () => {
    expect(cancelPending(schedulerInsert(PR_A, 'aaa111').entry.id, 'conv-flywheel')).toBe(true);

    expect(schedulerInsert(PR_A, 'bbb222')).toMatchObject({ created: false, entry: { status: 'cancelled', cancelledBy: 'conv-flywheel' } });
    expect(schedulerInsert(PR_B, 'ccc333')).toMatchObject({ created: true, entry: { status: 'pending', prUrl: PR_B } });
  });

  it('still holds the cancelled PR after another PR of the issue merged', () => {
    cancelPending(schedulerInsert(PR_A, 'aaa111').entry.id, 'operator');
    markMerged(schedulerInsert(PR_B, 'ccc333').entry.id);

    expect(getLatestAutoMerge('PAN-7176')).toMatchObject({ status: 'merged', prUrl: PR_B });
    expect(getLatestAutoMerge('PAN-7176', `${PR_A}/`)).toMatchObject({ status: 'cancelled', prUrl: PR_A });
    expect(schedulerInsert(PR_A, 'aaa111').created).toBe(false);
  });

  it('answers an active row of another PR first: an issue has one merge at a time', () => {
    cancelPending(schedulerInsert(PR_A, 'aaa111').entry.id, 'operator');
    schedulerInsert(PR_B, 'ccc333');
    expect(getLatestAutoMerge('PAN-7176', PR_A)).toMatchObject({ status: 'pending', prUrl: PR_B });
    expect(getLatestAutoMerge('PAN-7176', 'https://github.com/eltmon/overdeck/pull/1')).toMatchObject({ status: 'pending' });
  });

  it('a person can schedule the cancelled PR again', () => {
    cancelPending(schedulerInsert(PR_A, 'aaa111').entry.id, 'conv-flywheel');
    expect(scheduleAutoMergeWithResult({
      issueId: 'PAN-7176', prUrl: PR_A, projectKey: 'overdeck', scheduledMergeAt: '2026-12-24T10:33:00.000Z',
    })).toMatchObject({ created: true, entry: { status: 'pending' } });
  });
});
