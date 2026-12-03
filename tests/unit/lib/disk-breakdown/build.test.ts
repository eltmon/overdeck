import { describe, expect, it } from 'vitest';

import {
  buildDiskBreakdown,
  PROTECTED_REASONS,
  type DiskBreakdownBuildInput,
  type MeasuredSource,
} from '../../../../src/lib/disk-breakdown/build.js';

/** PAN-5846 WI-2: the pure disk breakdown builder — protection, keep rules, reclaim bytes, ranking. */

const NOW = '2026-12-03T12:00:00.000Z';
const GB = 1e9;

function source(overrides: Partial<MeasuredSource> & Pick<MeasuredSource, 'id' | 'kind'>): MeasuredSource {
  return {
    label: overrides.id,
    path: null,
    bytes: 1 * GB,
    newestChange: null,
    measuredAt: NOW,
    stale: false,
    ...overrides,
  };
}

function input(sources: MeasuredSource[], overrides: Partial<DiskBreakdownBuildInput> = {}): DiskBreakdownBuildInput {
  return {
    filesystem: null,
    sources,
    protectedRoots: [
      { realPath: '/home/u/.claude/projects', reason: PROTECTED_REASONS.conversations },
      { realPath: '/home/u/.cache/restic', reason: PROTECTED_REASONS.resticCache },
    ],
    closedIssueIds: new Set(['PAN-1']),
    toolsAvailable: { npm: true, bun: true, uv: true },
    collectors: {
      filesystem: { ok: true, error: null, lastReadAt: NOW },
      docker: { ok: true, error: null, lastReadAt: NOW },
    },
    dockerServerMajor: 29,
    now: NOW,
    ...overrides,
  };
}

function entryOf(snapshot: ReturnType<typeof buildDiskBreakdown>, id: string) {
  const entry = snapshot.entries.find((candidate) => candidate.id === id);
  if (!entry) throw new Error(`no entry ${id}`);
  return entry;
}

const dockerVolumes = source({ id: 'docker:volumes-anonymous', kind: 'docker', bytes: 43 * GB, count: 12, candidateAction: 'reclaim-docker-volumes' });
const dockerImages = source({ id: 'docker:images-unused', kind: 'docker', bytes: 9 * GB, count: 4, candidateAction: 'reclaim-docker-images' });
const bunCache = source({ id: 'cache:bun', kind: 'cache', path: '/home/u/.bun/install/cache', bytes: 5 * GB, unsharedBytes: 0.4 * GB, candidateAction: 'reclaim-cache-bun' });

describe('buildDiskBreakdown', () => {
  it('ranks a protected root first when it is largest, with its reason and no action', () => {
    const claude = source({ id: 'protected:claude-projects', kind: 'protected', path: '/home/u/.claude/projects', bytes: 200 * GB });
    const snapshot = buildDiskBreakdown(input([dockerVolumes, claude]));
    expect(snapshot.entries[0]).toMatchObject({
      id: 'protected:claude-projects',
      protected: true,
      protectedReason: 'Conversation history. Overdeck never deletes it.',
      actionId: null,
      reclaimBytes: null,
    });
  });

  it('gives no action to a cache source inside a protected root, and marks it protected', () => {
    const inside = source({ id: 'cache:npm', kind: 'cache', path: '/home/u/.cache/restic/npm', unsharedBytes: GB, candidateAction: 'reclaim-cache-npm' });
    const entry = entryOf(buildDiskBreakdown(input([inside])), 'cache:npm');
    expect(entry).toMatchObject({ actionId: null, protected: true, protectedReason: PROTECTED_REASONS.resticCache });
  });

  it('does not treat a sibling path with a shared prefix as inside a protected root', () => {
    const sibling = source({ id: 'cache:uv', kind: 'cache', path: '/home/u/.cache/restic-old', unsharedBytes: GB, candidateAction: 'reclaim-cache-uv' });
    expect(entryOf(buildDiskBreakdown(input([sibling])), 'cache:uv')).toMatchObject({ protected: false, actionId: 'reclaim-cache-uv' });
  });

  it('emits a venv: entry for a worktree with a 1.2 GB .venv, offered only for a closed issue, and counts the worktree once', () => {
    const closed = source({
      id: 'workspace:/p/workspaces/feature-pan-1', kind: 'workspace', path: '/p/workspaces/feature-pan-1', bytes: 3 * GB,
      issueId: 'PAN-1', nodeModulesBytes: 1 * GB, venvBytes: 1.2 * GB, venvUnsharedBytes: 1.1 * GB,
    });
    const open = source({
      id: 'workspace:/p/workspaces/feature-pan-2', kind: 'workspace', path: '/p/workspaces/feature-pan-2', bytes: 2 * GB,
      issueId: 'PAN-2', venvBytes: 1.2 * GB, venvUnsharedBytes: 1.1 * GB,
    });
    const snapshot = buildDiskBreakdown(input([closed, open]));

    expect(entryOf(snapshot, 'venv:/p/workspaces/feature-pan-1/.venv')).toMatchObject({
      kind: 'venv',
      label: 'PAN-1 .venv',
      path: '/p/workspaces/feature-pan-1/.venv',
      bytes: 1.2 * GB,
      closedIssue: true,
      actionId: 'reclaim-venv',
      reclaimBytes: 1.1 * GB,
    });
    expect(entryOf(snapshot, 'venv:/p/workspaces/feature-pan-2/.venv')).toMatchObject({ closedIssue: false, actionId: null, reclaimBytes: null });
    expect(entryOf(snapshot, 'workspace:/p/workspaces/feature-pan-1')).toMatchObject({ nodeModulesBytes: 1 * GB, venvBytes: 1.2 * GB, actionId: null });
    // The venv entries are inside their worktrees: measured once.
    expect(snapshot.measuredBytes).toBe(5 * GB);
    expect(snapshot.reclaimableBytes).toBe(1.1 * GB);
  });

  it('emits no venv: entry under 100 MB, and labels by directory name without an issue', () => {
    const small = source({ id: 'workspace:/p/a', kind: 'workspace', path: '/p/a', venvBytes: 99e6 });
    const hoff = source({ id: 'workspace:/home/u/Projects/hoff-x', kind: 'workspace', path: '/home/u/Projects/hoff-x', venvBytes: 200e6 });
    const snapshot = buildDiskBreakdown(input([small, hoff]));
    expect(snapshot.entries.some((entry) => entry.id === 'venv:/p/a/.venv')).toBe(false);
    expect(entryOf(snapshot, 'venv:/home/u/Projects/hoff-x/.venv').label).toBe('hoff-x .venv');
  });

  it('frees only unshared bytes for a bun cache, and offers nothing before they are measured', () => {
    const measured = buildDiskBreakdown(input([bunCache]));
    expect(entryOf(measured, 'cache:bun')).toMatchObject({ bytes: 5 * GB, reclaimBytes: 0.4 * GB, actionId: 'reclaim-cache-bun' });
    expect(measured.reclaimableBytes).toBe(0.4 * GB);

    const unmeasured = buildDiskBreakdown(input([{ ...bunCache, unsharedBytes: null }]));
    expect(entryOf(unmeasured, 'cache:bun')).toMatchObject({ actionId: null, reclaimBytes: null });
    expect(unmeasured.reclaimableBytes).toBe(0);
  });

  it('frees the Docker entry bytes and carries its count', () => {
    const snapshot = buildDiskBreakdown(input([dockerVolumes, dockerImages]));
    expect(entryOf(snapshot, 'docker:volumes-anonymous')).toMatchObject({ actionId: 'reclaim-docker-volumes', reclaimBytes: 43 * GB, count: 12 });
    expect(snapshot.reclaimableBytes).toBe(52 * GB);
  });

  it('drops Docker actions when the Docker collector fails, the entry is stale, or it is empty', () => {
    const failing = buildDiskBreakdown(input([dockerVolumes, dockerImages], {
      collectors: {
        filesystem: { ok: true, error: null, lastReadAt: NOW },
        docker: { ok: false, error: 'Cannot connect to the Docker daemon', lastReadAt: NOW },
      },
    }));
    expect(failing.entries.map((entry) => entry.actionId)).toEqual([null, null]);

    const stale = buildDiskBreakdown(input([{ ...dockerImages, stale: true }]));
    expect(entryOf(stale, 'docker:images-unused').actionId).toBeNull();

    const empty = buildDiskBreakdown(input([{ ...dockerImages, bytes: 0 }]));
    expect(entryOf(empty, 'docker:images-unused').actionId).toBeNull();
  });

  it('offers volume prune only on Docker 23 or later', () => {
    expect(entryOf(buildDiskBreakdown(input([dockerVolumes], { dockerServerMajor: 20 })), 'docker:volumes-anonymous').actionId).toBeNull();
    expect(entryOf(buildDiskBreakdown(input([dockerVolumes], { dockerServerMajor: null })), 'docker:volumes-anonymous').actionId).toBeNull();
    expect(entryOf(buildDiskBreakdown(input([dockerVolumes, dockerImages], { dockerServerMajor: 20 })), 'docker:images-unused').actionId)
      .toBe('reclaim-docker-images');
  });

  it('drops a cache action when its tool is not on PATH', () => {
    const snapshot = buildDiskBreakdown(input([bunCache], { toolsAvailable: { npm: true, bun: false, uv: true } }));
    expect(entryOf(snapshot, 'cache:bun').actionId).toBeNull();
  });

  it('sorts entries largest first and passes the filesystem and collectors through', () => {
    const filesystem = { path: '/home/u/.overdeck', mount: '/', totalBytes: 832 * GB, usedBytes: 770 * GB, freeBytes: 20 * GB, usedPercent: 97, measuredAt: NOW };
    const snapshot = buildDiskBreakdown(input([dockerImages, bunCache, dockerVolumes], { filesystem }));
    expect(snapshot.entries.map((entry) => entry.id)).toEqual(['docker:volumes-anonymous', 'docker:images-unused', 'cache:bun']);
    expect(snapshot.filesystem).toEqual(filesystem);
    expect(snapshot.updatedAt).toBe(NOW);
    expect(snapshot.measuredBytes).toBe(57 * GB);
  });
});
