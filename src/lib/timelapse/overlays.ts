/**
 * Host overlays of the dashboard codebase timelapse (PAN-6669 WI-7): the
 * merged-PR markers track (PRD D10, from git subjects only), the daily spend
 * heat track (D9) and the workspace fork-point milestone (D3).
 */
import { formatUsd } from '@overdeck/contracts';
import type { Milestone, Track, TrackPoint } from '@overdeck/timelapse';

import type { CommitMeta } from './commit-meta.js';

const DAY_SECONDS = 86_400;

/** One marker per squash-merged PR commit; a subject with an issue id links to its issue view. */
export function prTrack(commits: Iterable<CommitMeta>): Track | null {
  const points: TrackPoint[] = [];
  for (const commit of commits) {
    if (commit.prNumber === null) continue;
    const point: TrackPoint = { t: commit.t, label: commit.subject };
    if (commit.subjectIssue) point.href = `/issues/${encodeURIComponent(commit.subjectIssue)}`;
    points.push(point);
  }
  if (points.length === 0) return null;
  points.sort((a, b) => a.t - b.t);
  return { id: 'prs', label: 'Merged PRs', kind: 'markers', points };
}

/**
 * Daily USD of the buckets `belongs` accepts, for the UTC days that overlap
 * `[startT, endT]`. A day that starts before `startT` is placed at `startT`
 * so its cell stays on the timeline. Null when every kept day is zero.
 */
export function spendTrack(
  days: ReadonlyMap<number, ReadonlyMap<string, number>>,
  belongs: (bucket: string) => boolean,
  range: { startT: number; endT: number },
): Track | null {
  const points: TrackPoint[] = [];
  for (const [day, buckets] of days) {
    if (day + DAY_SECONDS <= range.startT || day > range.endT) continue;
    let value = 0;
    for (const [bucket, usd] of buckets) if (belongs(bucket)) value += usd;
    if (!(value > 0)) continue;
    points.push({ t: Math.max(day, range.startT), value, label: formatUsd(value) });
  }
  if (points.length === 0) return null;
  points.sort((a, b) => a.t - b.t);
  return { id: 'spend', label: 'Daily spend', kind: 'heat', points };
}

/** The workspace's "Left main" milestone, or none. */
export function forkMilestone(forkT: number | null): Milestone[] {
  return forkT === null ? [] : [{ t: forkT, label: 'Left main' }];
}
