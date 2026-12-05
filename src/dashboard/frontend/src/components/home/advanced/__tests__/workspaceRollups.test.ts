/** PAN-6033 — workspace rollups fold every source onto the upper-case issue id. */
import { describe, expect, it } from 'vitest';
import type { MemoryObservation, MemoryStatus } from '@overdeck/contracts';
import { buildWorkspaceRollups } from '../workspaceRollups';

const obs = (id: string) => ({ id, summary: id, timestamp: '2026-12-04T00:00:00Z', tags: [] } as unknown as MemoryObservation);

describe('buildWorkspaceRollups', () => {
  it('merges mixed-case ids into one rollup instead of overwriting', () => {
    const rollups = buildWorkspaceRollups({
      issuesRaw: [{ identifier: 'PAN-1', title: 'Real title' }],
      statusByIssueId: { 'pan-1': { headline: 'Lower-case status' } as MemoryStatus },
      observationsByIssueId: { 'PAN-1': [obs('a')], 'pan-1': [obs('b')] },
      derivedIssueStateByIssueId: { 'pan-1': { issueId: 'pan-1', state: 'in-review', pr: { url: 'u', number: 1, reviewState: 'approved', checks: 'green', mergeable: true } } },
    });
    expect([...rollups.keys()]).toEqual(['PAN-1']);
    const rollup = rollups.get('PAN-1')!;
    expect(rollup.issue.title).toBe('Real title');
    expect(rollup.status?.headline).toBe('Lower-case status');
    expect(rollup.observations.map((o) => o.id).sort()).toEqual(['a', 'b']);
    expect(rollup.stats.prs).toBe(1);
  });
});
