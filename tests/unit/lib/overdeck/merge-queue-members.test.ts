import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  setupOverdeckTestDb,
  teardownOverdeckTestDb,
  type OverdeckTestDb,
} from '../../../helpers/overdeck-test-db.js';

// Two registered projects: `service` (home of SVC-42) and `deploy`. Their
// ordinary merges queue under their lowercased issue prefixes, `svc` and `dep`.
vi.mock('../../../../src/lib/projects.js', () => {
  const projects: Record<string, { name: string; path: string; issue_prefix: string; github_repo: string }> = {
    service: { name: 'service', path: '/srv/projects/service', issue_prefix: 'SVC', github_repo: 'acme/service' },
    deploy: { name: 'deploy', path: '/srv/projects/deploy', issue_prefix: 'DEP', github_repo: 'acme/deploy' },
  };
  const byPrefix = (prefix: string) => Object.entries(projects).find(([, config]) => config.issue_prefix === prefix.toUpperCase());
  return {
    getIssuePrefix: (config: { issue_prefix?: string }) => config.issue_prefix,
    getProjectSync: (key: string) => projects[key] ?? null,
    listProjectsSync: () => Object.entries(projects).map(([key, config]) => ({ key, config })),
    resolveProjectFromIssueSync: (issueId: string) => {
      const entry = byPrefix(issueId.split('-')[0]!);
      return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
    },
  };
});

const { enqueueMerge, getCurrentMerge, markMergeProcessing, dequeueMerge } = await import('../../../../src/lib/overdeck/merge.js');
const { resetProcessingToQueued } = await import('../../../../src/lib/overdeck/merge-sync.js');
const {
  recoverMergeSlotReservations,
  releaseMergeSlots,
  reserveMergeSlots,
  resetMergeSlotWaitersForTests,
  spanningMergeSlotKeys,
  takeMergeSlotWaiters,
} = await import('../../../../src/lib/overdeck/merge-slots.js');
const { issueMembersPath } = await import('../../../../src/lib/workspace-manager/issue-members.js');

let odb: OverdeckTestDb;

beforeEach(() => {
  odb = setupOverdeckTestDb();
  resetMergeSlotWaitersForTests();
});
afterEach(() => { teardownOverdeckTestDb(odb); });

/** Write SVC-42's host membership record: home `service`, member `deploy`. */
function recordSvc42Members(): void {
  const path = issueMembersPath('SVC-42');
  mkdirSync(dirname(path), { recursive: true });
  const member = (key: string) => ({ key, repository: `github:acme/${key}`, defaultBranch: 'main', targetBranch: 'main', state: 'preparing' });
  writeFileSync(path, JSON.stringify({ version: 1, issue: 'SVC-42', home: 'service', members: [member('service'), member('deploy')] }));
}

function reservations(): Array<{ project_key: string; issue_id: string }> {
  return odb.raw().prepare('SELECT project_key, issue_id FROM merge_slot_reservations ORDER BY project_key').all() as Array<{ project_key: string; issue_id: string }>;
}

function queueRows(): Array<{ project_key: string; issue_id: string; status: string }> {
  return odb.raw().prepare('SELECT project_key, issue_id, status FROM merge_queue ORDER BY project_key, position').all() as Array<{ project_key: string; issue_id: string; status: string }>;
}

/** What `runMerge` does for a spanning issue: reserve, and when blocked queue once under home. */
function startSpanningMerge(issueId: string, home: string, slotKeys: string[]): string | null {
  const blockedBy = reserveMergeSlots(issueId, home, slotKeys).blockedBy;
  if (blockedBy) enqueueMerge(home, issueId);
  return blockedBy;
}

describe('merge slots for an issue that spans registered projects (PAN-6944)', () => {
  it('maps every member to the merge-queue key its own merges use, sorted; an ordinary issue has none', () => {
    recordSvc42Members();
    expect(spanningMergeSlotKeys('SVC-42', 'svc')).toEqual(['dep', 'svc']);
    expect(spanningMergeSlotKeys('SVC-7', 'svc')).toBeNull();
  });

  it('competing project waits for its slot', () => {
    recordSvc42Members();
    const slots = spanningMergeSlotKeys('SVC-42', 'svc')!;
    enqueueMerge('dep', 'DEP-3');
    markMergeProcessing('dep', 'DEP-3');

    // deploy is busy: SVC-42 holds no slot, not even its free home slot, and queues once under service.
    expect(startSpanningMerge('SVC-42', 'svc', slots)).toBe('DEP-3');
    expect(reservations()).toEqual([]);
    expect(getCurrentMerge('svc')).toBeNull();
    expect(queueRows()).toEqual([
      { project_key: 'dep', issue_id: 'DEP-3', status: 'processing' },
      { project_key: 'svc', issue_id: 'SVC-42', status: 'queued' },
    ]);
    // A second attempt while blocked still queues it only once.
    expect(startSpanningMerge('SVC-42', 'svc', slots)).toBe('DEP-3');
    expect(queueRows().filter((row) => row.issue_id === 'SVC-42')).toHaveLength(1);

    // DEP-3 exits: deploy's slot clears and the service queue it waited in is walked again.
    expect(dequeueMerge('dep', 'DEP-3')).toBeNull();
    expect(takeMergeSlotWaiters('dep')).toEqual(['svc']);
    expect(takeMergeSlotWaiters('dep')).toEqual([]);
    expect(dequeueMerge('svc')).toBe('SVC-42');

    // The retry takes both slots in one go and starts under its home.
    expect(startSpanningMerge('SVC-42', 'svc', slots)).toBeNull();
    expect(reservations()).toEqual([
      { project_key: 'dep', issue_id: 'SVC-42' },
      { project_key: 'svc', issue_id: 'SVC-42' },
    ]);
    expect(queueRows()).toEqual([{ project_key: 'svc', issue_id: 'SVC-42', status: 'processing' }]);
    // An ordinary deploy merge now sees deploy's slot taken.
    expect(getCurrentMerge('dep')).toBe('SVC-42');
  });

  it('a reservation held by another spanning issue blocks the slot too', () => {
    reserveMergeSlots('OPS-1', 'ops', ['dep', 'ops']);
    expect(reserveMergeSlots('SVC-42', 'svc', ['dep', 'svc']).blockedBy).toBe('OPS-1');
    expect(reservations().filter((row) => row.issue_id === 'SVC-42')).toEqual([]);
  });

  it('releases every slot together on exit', () => {
    expect(reserveMergeSlots('SVC-42', 'svc', ['dep', 'svc']).blockedBy).toBeNull();
    expect(releaseMergeSlots('svc-42')).toEqual(['dep', 'svc']);
    expect(reservations()).toEqual([]);
    expect(getCurrentMerge('dep')).toBeNull();
    // Releasing again (advanceQueue and finally both release) frees nothing more.
    expect(releaseMergeSlots('SVC-42')).toEqual([]);
  });

  it('recovery after a restart deletes an abandoned reservation and frees every slot', () => {
    expect(reserveMergeSlots('SVC-42', 'svc', ['dep', 'svc']).blockedBy).toBeNull();
    expect(reserveMergeSlots('OPS-1', 'ops', ['ops']).blockedBy).toBeNull();

    // A run that is still active keeps its slots.
    expect(recoverMergeSlotReservations((issueId) => issueId === 'SVC-42' || issueId === 'OPS-1')).toBe(0);
    expect(reservations()).toHaveLength(3);

    // Restart: processing rows return to queued and no merge run is active.
    resetProcessingToQueued();
    resetMergeSlotWaitersForTests();
    expect(recoverMergeSlotReservations(() => false)).toBe(3);
    expect(reservations()).toEqual([]);
    for (const key of ['dep', 'svc', 'ops']) expect(getCurrentMerge(key)).toBeNull();
    expect(reserveMergeSlots('DEP-9', 'dep', ['dep']).blockedBy).toBeNull();
  });

  it('an ordinary issue queues exactly as before and never touches the reservation table', () => {
    expect(spanningMergeSlotKeys('DEP-3', 'dep')).toBeNull();
    enqueueMerge('dep', 'DEP-3');
    markMergeProcessing('dep', 'DEP-3');
    expect(getCurrentMerge('dep')).toBe('DEP-3');
    expect(enqueueMerge('dep', 'DEP-4')).toBe(2);
    expect(getCurrentMerge('dep')).toBe('DEP-3');
    expect(dequeueMerge('dep', 'DEP-3')).toBe('DEP-4');
    expect(getCurrentMerge('dep')).toBeNull();
    expect(takeMergeSlotWaiters('dep')).toEqual([]);
    expect(reservations()).toEqual([]);
  });
});
