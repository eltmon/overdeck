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
  type DiskActionDeps,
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
let rm: ReturnType<typeof vi.fn>;
let realpaths: Record<string, string>;
let symlinks: Set<string>;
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
  rm = vi.fn(async () => undefined);
  realpaths = {};
  symlinks = new Set();
  held = { issues: [], conversations: [], finished: [], unmanagedPanes: [], liveAgentCount: 0 };
  slotHolders = new Set();
  setDiskActionDepsForTests(baseDeps());
});

/** The fakes every describe shares. */
function baseDeps(): Partial<DiskActionDeps> {
  return {
    breakdown: () => breakdown,
    execFile,
    resample,
    rm,
    realpath: async (path) => realpaths[path] ?? path,
    lstat: async (path) => ({ isDirectory: () => !symlinks.has(path), isSymbolicLink: () => symlinks.has(path) }),
    protectedRoots: async () => [
      { path: '/home/u/.claude/projects', reason: 'Conversation history. Overdeck never deletes it.' },
      { path: '/home/u/Projects/overdeck/.pan', reason: 'Plans, specs and backlog state in the project repo.' },
    ],
  };
}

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

describe('remove-kept-volume (PAN-7308)', () => {
  const NAME = 'shop-feature-abc-1_pgdata';
  const kept = (over: Partial<DiskBreakdownEntry> = {}) => entry({
    id: `docker:volume-kept:${NAME}`, kind: 'docker', label: `Postgres data · ${NAME}`, issueId: 'ABC-1', bytes: 90e6, reclaimBytes: 90e6,
    actionId: 'remove-kept-volume', keptUntil: '2026-12-31T12:00:00.000Z', ...over,
  });
  let forget: ReturnType<typeof vi.fn>;
  /** The mounts of one container, and whether the volume is there. */
  function docker(mounts: string[], exists = true): void {
    execFile.mockImplementation(async (_file: string, args: readonly string[]) => ({
      stderr: '',
      stdout: args[0] === 'ps' ? 'c1\n'
        : args[0] === 'inspect' ? JSON.stringify([{ Config: { Image: 'postgres:16', Labels: { 'com.docker.compose.project': 'shop' } }, Mounts: mounts.map((Name) => ({ Type: 'volume', Name, Destination: '/x' })) }])
          : args[1] === 'ls' && exists ? `${NAME}\tshop-feature-abc-1\tpgdata\n` : '',
    }));
  }
  const removals = () => execFile.mock.calls.filter(([, args]) => args[1] === 'rm').map(([, args]) => args.join(' '));
  const ask = (target = `docker:volume-kept:${NAME}`) => preview([{ action: 'remove-kept-volume', target }]);

  beforeEach(() => {
    breakdown = snapshot([kept(), anonymousVolumes]);
    forget = vi.fn(async () => undefined);
    setDiskActionDepsForTests({ ...baseDeps(), keptVolumeRemoved: forget as unknown as DiskActionDeps['keptVolumeRemoved'] });
    docker([]);
  });

  it('says what goes for good, then removes the volume and its date; a volume name works as target', async () => {
    const result = ask(NAME);
    expect(result.status === 200 && result.body.whatHappens).toEqual([`Runs: docker volume rm ${NAME}`, expect.stringMatching(/^Frees about 90/), 'The data in it is gone for good']);
    expect((await execute(tokenOf(result))).body).toMatchObject({ items: [{ outcome: 'done' }] });
    expect(removals()).toEqual([`volume rm ${NAME}`]);
    expect(forget).toHaveBeenCalledWith(NAME, 'somebody chose "Remove now"');
  });

  it.each([
    ['a container uses it again', () => docker([NAME]), { outcome: 'refused', error: 'Refused: a container of shop uses it' }],
    ['Docker does not answer', () => execFile.mockRejectedValue(new Error('down')), { outcome: 'refused' }],
    ['it is gone already', () => docker([], false), { outcome: 'gone' }],
  ])('removes nothing when %s', async (_name, change, expected) => {
    const token = tokenOf(ask());
    change();
    expect((await execute(token)).body).toMatchObject({ items: [expected] });
    expect(removals()).toEqual([]);
    expect(forget).not.toHaveBeenCalled();
  });

  it('knows only the volumes that were kept', () => {
    expect(ask('docker:volumes-anonymous').status).toBe(404);
    expect(ask('shop-main_pgdata').status).toBe(404);
  });
});

describe('reclaim-venv (WI-8)', () => {
  const WORKTREE = '/home/u/Projects/overdeck/workspaces/feature-pan-1';
  const VENV = `${WORKTREE}/.venv`;

  function venvEntry(overrides: Partial<DiskBreakdownEntry> = {}): DiskBreakdownEntry {
    return entry({
      id: `venv:${VENV}`, kind: 'venv', label: 'PAN-1 .venv', path: VENV, bytes: 1.2e9,
      issueId: 'PAN-1', closedIssue: true, actionId: 'reclaim-venv', reclaimBytes: 1.1e9, ...overrides,
    });
  }

  function withVenv(overrides: Partial<DiskBreakdownEntry> = {}): DiskBreakdownSnapshot {
    return snapshot([
      entry({ id: `workspace:${WORKTREE}`, kind: 'workspace', path: WORKTREE, issueId: 'PAN-1', closedIssue: true, venvBytes: 1.2e9 }),
      venvEntry(overrides),
    ]);
  }

  function liveAgentOf(issueId: string): HeldResources {
    return {
      issues: [{
        issueId, title: null, finishedCount: 0, finishedMemoryBytes: 0, paneCount: 1, stack: null, flyMachine: null,
        workspacePath: WORKTREE, remoteAgents: [], memoryBytes: 0, usdPerHour: null,
        liveAgents: [{
          paneId: 'p1', agentId: 'agent-pan-1', issueId, role: 'work', state: 'idle', model: 'm', harness: 'claude-code',
          workspace: null, lastActivity: null, memoryBytes: 1, conversation: null,
        }],
      }],
      conversations: [], finished: [], unmanagedPanes: [], liveAgentCount: 1,
    };
  }

  function refusalOf(result: ReturnType<typeof preview>): string | null | undefined {
    return result.status === 200 ? result.body.items[0]?.refusal : undefined;
  }

  // PAN-6438 FR-14: closed-state freshness and the authoritative issue read.
  let closedFresh = true;
  const isIssueFinished = vi.fn(async (_issueId: string) => true);

  beforeEach(() => {
    breakdown = withVenv();
    closedFresh = true;
    isIssueFinished.mockReset();
    isIssueFinished.mockResolvedValue(true);
    setDiskActionDepsForTests({ ...baseDeps(), closedStateFresh: () => closedFresh, isIssueFinished });
  });

  it('execute refuses and never calls rm when the issue reopened after the breakdown marked it closed', async () => {
    const token = tokenOf(preview([{ action: 'reclaim-venv', target: 'PAN-1' }]));
    isIssueFinished.mockResolvedValue(false);

    const result = await execute(token);

    expect(isIssueFinished).toHaveBeenCalledWith('PAN-1');
    expect(result).toMatchObject({
      body: { ok: false, items: [{ outcome: 'refused', error: 'Refused: PAN-1 is not merged or closed; its .venv may still be in use' }] },
    });
    expect(rm).not.toHaveBeenCalled();
  });

  it('preview refuses a .venv target while closed-issue answers are stale', () => {
    closedFresh = false;

    const result = preview([{ action: 'reclaim-venv', target: 'PAN-1' }]);

    expect(refusalOf(result)).toBe("Refused: PAN-1's closed state is being re-read; try again in a minute");
    expect(result.status === 200 && result.body.confirmToken).toBeNull();
  });

  it('refuses an open issue, a live agent, and a protected entry at preview, with no token', () => {
    breakdown = withVenv({ closedIssue: false, actionId: null });
    const open = preview([{ action: 'reclaim-venv', target: 'PAN-1' }]);
    expect(refusalOf(open)).toBe('Refused: PAN-1 is not merged or closed; its .venv may still be in use');
    expect(open.status === 200 && open.body.confirmToken).toBeNull();

    breakdown = withVenv();
    held = liveAgentOf('PAN-1');
    expect(refusalOf(preview([{ action: 'reclaim-venv', target: 'PAN-1' }]))).toBe('Refused: PAN-1 has a live agent that may be using this .venv');

    held = { issues: [], conversations: [], finished: [], unmanagedPanes: [], liveAgentCount: 0 };
    breakdown = withVenv({ protected: true, protectedReason: 'Plans, specs and backlog state in the project repo.', actionId: null });
    expect(refusalOf(preview([{ action: 'reclaim-venv', target: `venv:${VENV}` }])))
      .toBe(`Refused: ${VENV} is protected (Plans, specs and backlog state in the project repo.)`);
  });

  it('refuses a .venv whose directory is not a listed workspace', () => {
    breakdown = snapshot([venvEntry()]);
    expect(refusalOf(preview([{ action: 'reclaim-venv', target: 'PAN-1' }]))).toBe(`Refused: ${VENV} is not a workspace .venv`);
  });

  it('lets the door refuse an issue that holds a merge slot', () => {
    slotHolders = new Set(['PAN-1']);
    const result = preview([{ action: 'reclaim-venv', target: 'PAN-1' }]);
    expect(refusalOf(result)).toBe('Refused: a merge run is in progress for PAN-1 (#5834)');
    expect(result.status === 200 && result.body.confirmToken).toBeNull();
  });

  it('refuses at execute, without deleting, when the real path now lies inside a protected root', async () => {
    const token = tokenOf(preview([{ action: 'reclaim-venv', target: 'PAN-1' }]));
    realpaths[VENV] = '/home/u/.claude/projects/-moved/.venv';
    realpaths[WORKTREE] = '/home/u/.claude/projects/-moved';
    const result = await execute(token);
    expect(result).toMatchObject({ body: { ok: false, items: [{ outcome: 'refused', error: `Refused: ${VENV} is protected (Conversation history. Overdeck never deletes it.)` }] } });
    expect(rm).not.toHaveBeenCalled();
  });

  it('refuses at execute, without deleting, when the .venv is a symlink', async () => {
    const token = tokenOf(preview([{ action: 'reclaim-venv', target: 'PAN-1' }]));
    symlinks.add(VENV);
    realpaths[VENV] = '/srv/shared-venv';
    const result = await execute(token);
    expect(result).toMatchObject({ body: { items: [{ outcome: 'refused', error: `Refused: ${VENV} is not a workspace .venv` }] } });
    expect(rm).not.toHaveBeenCalled();
  });

  it('refuses at execute when a live agent started after preview', async () => {
    const token = tokenOf(preview([{ action: 'reclaim-venv', target: 'PAN-1' }]));
    held = liveAgentOf('PAN-1');
    const result = await execute(token);
    expect(result).toMatchObject({ body: { items: [{ outcome: 'refused', error: 'Refused: PAN-1 has a live agent that may be using this .venv' }] } });
    expect(rm).not.toHaveBeenCalled();
  });

  it('resolves by issue id, deletes through rm, and resamples the venv and its workspace', async () => {
    const result = preview([{ action: 'reclaim-venv', target: 'pan-1' }]);
    expect(result).toMatchObject({
      status: 200,
      body: {
        title: "Delete PAN-1's .venv",
        diskBytesFreed: 1.1e9,
        items: [{ targetId: `venv:${VENV}`, label: 'PAN-1 .venv  (~/Projects/overdeck/workspaces/feature-pan-1/.venv)', refusal: null }],
      },
    });
    expect(result.status === 200 && result.body.whatHappens).toEqual([
      `Deletes ${VENV}`, 'Frees about 1.1 GB on /', 'The next run that needs it recreates the .venv',
    ]);
    const executed = await execute(tokenOf(result));
    expect(executed).toMatchObject({ body: { ok: true, items: [{ outcome: 'done' }] } });
    expect(rm).toHaveBeenCalledWith(VENV, { recursive: true, force: false });
    expect(resample).toHaveBeenCalledWith([`venv:${VENV}`, `workspace:${WORKTREE}`]);
  });

  it('reports a permission failure from rm', async () => {
    rm.mockRejectedValueOnce(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));
    const result = await execute(tokenOf(preview([{ action: 'reclaim-venv', target: `venv:${VENV}` }])));
    expect(result).toMatchObject({
      body: { ok: false, items: [{ outcome: 'failed', error: 'Permission denied: some files belong to another user (a container created them)' }] },
    });
    expect(resample).not.toHaveBeenCalled();
  });

  it('reports gone when the .venv vanished before execute', async () => {
    const token = tokenOf(preview([{ action: 'reclaim-venv', target: VENV }]));
    setDiskActionDepsForTests({
      breakdown: () => breakdown, execFile, resample, rm,
      realpath: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
      protectedRoots: async () => [],
      closedStateFresh: () => closedFresh,
      isIssueFinished,
    });
    const result = await execute(token);
    expect(result).toMatchObject({ body: { items: [{ outcome: 'gone' }] } });
    expect(rm).not.toHaveBeenCalled();
  });
});

describe('package-manager cache cleans (WI-9)', () => {
  const caches = [
    entry({ id: 'cache:npm', kind: 'cache', label: 'npm cache', path: '/home/u/.npm/_cacache', bytes: 3e9, actionId: 'reclaim-cache-npm', reclaimBytes: 2.5e9 }),
    entry({ id: 'cache:bun', kind: 'cache', label: 'bun cache', path: '/home/u/.bun/install/cache', bytes: 5e9, actionId: 'reclaim-cache-bun', reclaimBytes: 0.4e9 }),
    entry({ id: 'cache:uv', kind: 'cache', label: 'uv cache', path: '/home/u/.cache/uv', bytes: 2e9, actionId: 'reclaim-cache-uv', reclaimBytes: 1e9 }),
  ];

  beforeEach(() => {
    breakdown = snapshot(caches);
  });

  it.each([
    ['reclaim-cache-npm', 'cache:npm', 'npm', ['cache', 'clean', '--force']],
    ['reclaim-cache-bun', 'cache:bun', 'bun', ['pm', 'cache', 'rm']],
    ['reclaim-cache-uv', 'cache:uv', 'uv', ['cache', 'clean']],
  ] as const)('%s runs the tool\'s own clean and resamples %s', async (action, entryId, tool, args) => {
    const result = await execute(tokenOf(preview([{ action }])));
    expect(result).toMatchObject({ body: { ok: true, items: [{ targetId: entryId, outcome: 'done' }] } });
    expect(execFile).toHaveBeenCalledWith(tool, args, { timeout: 600_000 });
    expect(resample).toHaveBeenCalledWith([entryId]);
  });

  it('frees only the unshared bytes and says what happens', () => {
    const result = preview([{ action: 'reclaim-cache-bun' }]);
    expect(result).toMatchObject({ status: 200, body: { title: 'Clean the bun cache', confirmLabel: 'Clean bun cache', diskBytesFreed: 0.4e9 } });
    expect(result.status === 200 && result.body.whatHappens).toEqual([
      'Runs: bun pm cache rm',
      'Frees about 400 MB (~/.bun/install/cache)',
      'Packages download again the next time they are needed',
      'An install running right now may fail and need a retry',
    ]);
  });

  it('refuses a cache whose tool is not on PATH, with no token', () => {
    breakdown = snapshot([{ ...caches[2]!, actionId: null, reclaimBytes: null }]);
    const result = preview([{ action: 'reclaim-cache-uv' }]);
    expect(result.status === 200 && result.body.items[0]?.refusal).toBe("Refused: uv is not on this dashboard's PATH");
    expect(result.status === 200 && result.body.confirmToken).toBeNull();
  });

  it('reports gone when the cache entry vanished, and a failed clean with stderr', async () => {
    const token = tokenOf(preview([{ action: 'reclaim-cache-npm' }]));
    breakdown = snapshot([]);
    expect(await execute(token)).toMatchObject({ body: { items: [{ outcome: 'gone' }] } });

    breakdown = snapshot(caches);
    execFile.mockRejectedValueOnce(Object.assign(new Error('Command failed'), { stderr: 'npm ERR! EBUSY\n' }));
    expect(await execute(tokenOf(preview([{ action: 'reclaim-cache-npm' }])))).toMatchObject({ body: { items: [{ outcome: 'failed', error: 'npm ERR! EBUSY' }] } });
  });
});

