/**
 * PAN-6669 WI-7: the merged-PR markers track, the daily spend heat track and
 * the fork milestone (PRD D3, D9, D10).
 */
import { formatUsd } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import type { CommitMeta } from '../../../../src/lib/timelapse/commit-meta.js';
import { forkMilestone, prTrack, spendTrack } from '../../../../src/lib/timelapse/overlays.js';

const DAY = 86_400;
const D0 = Date.parse('2026-12-01T00:00:00Z') / 1000;

function commit(sha: string, t: number, subject: string, subjectIssue: string | null, prNumber: number | null): CommitMeta {
  return { sha, t, subject, body: `${subject}\n`, attribution: null, subjectIssue, prNumber };
}

describe('prTrack', () => {
  it('emits one marker per PR commit, linking only issue-prefixed subjects', () => {
    const track = prTrack([
      commit('c3', D0 + 300, 'PAN-12: Add a thing (#34)', 'PAN-12', 34),
      commit('c1', D0 + 100, 'chore: bump (#30)', null, 30),
      commit('c2', D0 + 200, 'chore(workspace): backlog sequence', null, null),
    ]);
    expect(track).toEqual({
      id: 'prs',
      label: 'Merged PRs',
      kind: 'markers',
      points: [
        { t: D0 + 100, label: 'chore: bump (#30)' },
        { t: D0 + 300, label: 'PAN-12: Add a thing (#34)', href: '/issues/PAN-12' },
      ],
    });
  });

  it('returns null without PR commits', () => {
    expect(prTrack([commit('c1', D0, 'chore: x', null, null)])).toBeNull();
  });
});

describe('spendTrack', () => {
  const days = new Map<number, Map<string, number>>([
    [D0 - 5 * DAY, new Map([['PAN-1', 9]])],
    [D0, new Map([['PAN-1', 1.5], ['PAN-2', 100], ['agent:conv-x', 0.25]])],
    [D0 + DAY, new Map([['PAN-1', 2]])],
    [D0 + 9 * DAY, new Map([['PAN-1', 4]])],
  ]);
  const belongs = (bucket: string): boolean => bucket !== 'PAN-2';

  it('drops days outside the range and labels each kept day with formatUsd', () => {
    const track = spendTrack(days, belongs, { startT: D0 + 3_600, endT: D0 + 2 * DAY });
    expect(track).toEqual({
      id: 'spend',
      label: 'Daily spend',
      kind: 'heat',
      points: [
        { t: D0 + 3_600, value: 1.75, label: formatUsd(1.75) },
        { t: D0 + DAY, value: 2, label: formatUsd(2) },
      ],
    });
  });

  it('returns null when every day in range is zero', () => {
    expect(spendTrack(days, () => false, { startT: D0, endT: D0 + 2 * DAY })).toBeNull();
    expect(spendTrack(new Map([[D0, new Map([['PAN-1', 0]])]]), () => true, { startT: D0, endT: D0 + DAY })).toBeNull();
  });
});

describe('forkMilestone', () => {
  it('is empty without a fork point and one "Left main" milestone with one', () => {
    expect(forkMilestone(null)).toEqual([]);
    expect(forkMilestone(D0)).toEqual([{ t: D0, label: 'Left main' }]);
  });
});
