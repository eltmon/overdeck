import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiskBreakdownEntry, DiskBreakdownSnapshot } from '@overdeck/contracts';

import {
  executeResourceActions,
  previewResourceActions,
  resetResourceActionTokensForTests,
  type ActionDoorDeps,
  type ResourceActionExecuteResponse,
} from '../../../../src/dashboard/server/routes/resources/action-door.js';
import {
  DISK_ACTION_HANDLERS,
  resetDiskActionDepsForTests,
  setDiskActionDepsForTests,
} from '../../../../src/dashboard/server/routes/resources/disk-actions.js';
import type { HeldResources } from '../../../../src/dashboard/server/routes/resources/held-by-issue.js';

/**
 * PAN-5846 WI-7..9: the disk reclaim handlers through the resource action
 * door. Every command, deletion and resample is injected; nothing real runs.
 */

const NOW = '2026-12-03T12:00:00.000Z';

function entry(overrides: Partial<DiskBreakdownEntry> & Pick<DiskBreakdownEntry, 'id' | 'kind'>): DiskBreakdownEntry {
  return {
    label: overrides.id,
    path: null,
    bytes: 1e9,
    newestChange: null,
    measuredAt: NOW,
    stale: false,
    protected: false,
    protectedReason: null,
    actionId: null,
    issueId: null,
    closedIssue: false,
    reclaimBytes: null,
    count: null,
    nodeModulesBytes: null,
    venvBytes: null,
    ...overrides,
  };
}

const anonymousVolumes = entry({
  id: 'docker:volumes-anonymous', kind: 'docker', label: 'Docker anonymous volumes', bytes: 1.9e9,
  actionId: 'reclaim-docker-volumes', reclaimBytes: 1.9e9, count: 3,
});

let breakdown: DiskBreakdownSnapshot | null;
let execFile: ReturnType<typeof vi.fn>;
let resample: ReturnType<typeof vi.fn>;
let held: HeldResources | null;
let slotHolders: ReadonlySet<string> | null;

function snapshot(entries: DiskBreakdownEntry[], dockerOk = true): DiskBreakdownSnapshot {
  return {
    filesystem: { path: '/home/u/.overdeck', mount: '/', totalBytes: 832e9, usedBytes: 770e9, freeBytes: 20e9, usedPercent: 97, measuredAt: NOW },
    entries,
    measuredBytes: entries.reduce((sum, item) => sum + item.bytes, 0),
    reclaimableBytes: 0,
    collectors: {
      filesystem: { ok: true, error: null, lastReadAt: NOW },
      docker: { ok: dockerOk, error: dockerOk ? null : 'down', lastReadAt: NOW },
    },
    updatedAt: NOW,
  };
}

function doorDeps(): ActionDoorDeps {
  let counter = 0;
  return {
    held: () => held,
    livePanes: async () => [],
    mergeSlotHolders: () => slotHolders,
    workspaceFor: (issueId) => `/ws/${issueId.toLowerCase()}`,
    readJournal: () => [],
    now: () => Date.now(),
    newToken: () => `tok-${++counter}`,
  };
}

function preview(items: unknown[]) {
  return previewResourceActions({ items }, DISK_ACTION_HANDLERS, doorDeps());
}

function execute(confirmToken: string): Promise<ResourceActionExecuteResponse> {
  return Effect.runPromise(executeResourceActions({ confirmToken }, DISK_ACTION_HANDLERS, doorDeps()) as Effect.Effect<ResourceActionExecuteResponse>);
}

function tokenOf(result: ReturnType<typeof preview>): string {
  if (result.status !== 200 || !result.body.confirmToken) throw new Error(`no token: ${JSON.stringify(result.body)}`);
  return result.body.confirmToken;
}

beforeEach(() => {
  breakdown = snapshot([anonymousVolumes]);
  execFile = vi.fn(async () => ({ stdout: 'Total reclaimed space: 1.9GB\n', stderr: '' }));
  resample = vi.fn();
  held = { issues: [], conversations: [], finished: [], unmanagedPanes: [], liveAgentCount: 0 };
  slotHolders = new Set();
  setDiskActionDepsForTests({ breakdown: () => breakdown, execFile, resample });
});

afterEach(() => {
  resetDiskActionDepsForTests();
  resetResourceActionTokensForTests();
});

describe('Docker prunes (WI-7)', () => {
  it('previews the anonymous volume prune with its freed bytes and command', () => {
    const result = preview([{ action: 'reclaim-docker-volumes' }]);
    expect(result.status).toBe(200);
    if (result.status !== 200) return;
    expect(result.body).toMatchObject({
      title: 'Prune anonymous Docker volumes',
      confirmLabel: 'Prune anonymous volumes',
      diskBytesFreed: 1.9e9,
      items: [{ targetId: 'docker:volumes-anonymous', paneId: null, label: 'Docker anonymous volumes (3 volumes)', refusal: null, diskBytes: 1.9e9 }],
    });
    expect(result.body.whatHappens).toEqual(['Runs: docker volume prune -f', 'Frees about 1.9 GB on /', 'Volumes attached to a container are kept']);
    expect(result.body.confirmToken).not.toBeNull();
  });

  it('runs docker volume prune -f at execute and resamples the entry', async () => {
    const token = tokenOf(preview([{ action: 'reclaim-docker-volumes' }]));
    const result = await execute(token);
    expect(result).toMatchObject({ status: 200, body: { ok: true, items: [{ targetId: 'docker:volumes-anonymous', outcome: 'done' }] } });
    expect(execFile).toHaveBeenCalledWith('docker', ['volume', 'prune', '-f'], { timeout: 300_000 });
    expect(resample).toHaveBeenCalledWith(['docker:volumes-anonymous']);
  });

  it('uses the image and build cache prune commands', async () => {
    breakdown = snapshot([
      entry({ id: 'docker:images-unused', kind: 'docker', actionId: 'reclaim-docker-images', reclaimBytes: 5e9, count: 2 }),
      entry({ id: 'docker:build-cache', kind: 'docker', actionId: 'reclaim-docker-build-cache', reclaimBytes: 2e9, count: 9 }),
    ]);
    await execute(tokenOf(preview([{ action: 'reclaim-docker-images' }])));
    await execute(tokenOf(preview([{ action: 'reclaim-docker-build-cache' }])));
    expect(execFile.mock.calls.map((call) => [call[0], call[1]])).toEqual([
      ['docker', ['image', 'prune', '-a', '-f']],
      ['docker', ['builder', 'prune', '-a', '-f']],
    ]);
  });

  it('refuses a stale Docker entry at preview with no token', () => {
    breakdown = snapshot([{ ...anonymousVolumes, stale: true, actionId: null, reclaimBytes: null }], false);
    const result = preview([{ action: 'reclaim-docker-volumes' }]);
    expect(result.status === 200 && result.body.items[0]?.refusal).toBe('Refused: Docker cannot be read now, so nothing is pruned');
    expect(result.status === 200 && result.body.confirmToken).toBeNull();
    expect(result.status === 200 && result.body.diskBytesFreed).toBe(0);
  });

  it('reports gone, without running docker, when the entry vanished before execute', async () => {
    const token = tokenOf(preview([{ action: 'reclaim-docker-volumes' }]));
    breakdown = snapshot([]);
    const result = await execute(token);
    expect(result).toMatchObject({ body: { ok: false, items: [{ outcome: 'gone' }] } });
    expect(execFile).not.toHaveBeenCalled();
  });

  it('refuses at execute when Docker became unreadable after preview', async () => {
    const token = tokenOf(preview([{ action: 'reclaim-docker-volumes' }]));
    breakdown = snapshot([{ ...anonymousVolumes, stale: true, actionId: null }], false);
    const result = await execute(token);
    expect(result).toMatchObject({ body: { items: [{ outcome: 'refused', error: 'Refused: Docker cannot be read now, so nothing is pruned' }] } });
    expect(execFile).not.toHaveBeenCalled();
  });

  it('reports a docker failure with the first stderr line', async () => {
    execFile.mockRejectedValueOnce(Object.assign(new Error('Command failed'), { stderr: '\nError response from daemon: a prune operation is already running\nmore\n' }));
    const result = await execute(tokenOf(preview([{ action: 'reclaim-docker-volumes' }])));
    expect(result).toMatchObject({ body: { ok: false, items: [{ outcome: 'failed', error: 'Error response from daemon: a prune operation is already running' }] } });
    expect(resample).not.toHaveBeenCalled();
  });

  it('returns 404 when the breakdown does not show the entry', () => {
    breakdown = null;
    expect(preview([{ action: 'reclaim-docker-images' }])).toMatchObject({ status: 404, body: { error: 'docker:images-unused is not shown on the Resources page' } });
  });
});
