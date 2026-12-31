/**
 * PAN-5950: an automatic rebuild keeps named volumes, only an explicit
 * `wipeVolumes` adds `-v`, and the teardown and `up` run inside the
 * workspace's stack lock. `node:child_process` is mocked, so no real docker
 * command runs; every call is captured.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ISSUE = 'TST-5950';
const PROJECT = 'tst-feature-tst-5950';
const COMPOSE = `name: ${PROJECT}\nservices: {}\n`;

const mocks = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: string[]; lockHeld: boolean }>,
  lockPath: '',
  composeFails: null as null | string,
  composeConfig: '',
  ensureDevcontainer: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { existsSync: exists } = await import('node:fs');
  return {
    ...actual,
    execFile: (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, out?: { stdout: string; stderr: string }) => void) => {
      mocks.calls.push({ cmd, args, lockHeld: mocks.lockPath !== '' && exists(mocks.lockPath) });
      if (cmd !== 'docker') {
        cb(new Error(`unexpected command in test: ${cmd} ${args.join(' ')}`));
        return;
      }
      if (args[0] === 'compose' && mocks.composeFails && args.includes(mocks.composeFails)) {
        cb(new Error(`docker compose ${mocks.composeFails} failed`));
        return;
      }
      cb(null, { stdout: args.includes('config') ? mocks.composeConfig : '', stderr: '' });
    },
  };
});

vi.mock('../../disk-floor.js', () => ({
  reserveDiskFloor: vi.fn(async () => ({ ok: true, reservation: { release: async () => {} } })),
}));
vi.mock('../disk-cost.js', () => ({
  estimateWorkspaceDiskCost: vi.fn(async () => ({ hostBytes: 1, stackBytes: 1, hostSource: 'measured', stackSource: 'measured' })),
  invalidateWorkspaceDiskCostMemo: vi.fn(),
}));
vi.mock('../../cloister/issue-closed.js', () => ({ isIssueClosed: vi.fn(async () => false) }));
vi.mock('../../cloister/pr-facts.js', () => ({ getPrFacts: vi.fn(async () => ({ merged: false })) }));
vi.mock('../../projects.js', () => ({
  resolveProjectFromIssueSync: vi.fn(() => ({ projectKey: 'tst', projectPath: projectRoot })),
  getProjectSync: vi.fn(() => ({
    name: 'tst',
    path: projectRoot,
    workspace: { workspaces_dir: 'workspaces', docker: { compose_template: 'infra/template' } },
  })),
}));
vi.mock('../../docker-stats.js', () => ({ recordDockerContainerLifecycleSnapshot: vi.fn() }));
vi.mock('../stack-health.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../stack-health.js')>();
  const { Effect: E } = await import('effect');
  return { ...actual, collectDockerContainerLifecycleSnapshot: vi.fn(() => E.succeed([])) };
});
vi.mock('../traefik-connect.js', () => ({ reconcileTraefikNetworks: vi.fn(async () => {}) }));
vi.mock('../rebuild-bind-mounts.js', () => ({ repairWorkspaceBindMounts: vi.fn(async () => {}) }));
vi.mock('../ensure-devcontainer.js', () => ({ ensureDevcontainer: mocks.ensureDevcontainer }));

import { rebuildWorkspaceStack } from '../rebuild-stack.js';
import { stackLockPath, withStackLock } from '../stack-restore.js';

let projectRoot = '';
let workspacePath = '';

function writeCompose(): void {
  const dir = join(workspacePath, '.devcontainer');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'docker-compose.devcontainer.yml'), COMPOSE);
}

const composeCall = (subcommand: string) =>
  mocks.calls.find((call) => call.args[0] === 'compose' && call.args.includes(subcommand));

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), 'pan-5950-rebuild-'));
  workspacePath = join(projectRoot, 'workspaces', 'feature-tst-5950');
  writeCompose();
  mocks.calls.length = 0;
  mocks.lockPath = stackLockPath(workspacePath);
  mocks.composeFails = null;
  mocks.composeConfig = JSON.stringify({ name: PROJECT, networks: { devnet: { name: `${PROJECT}_devnet`, ipam: {} } } });
  mocks.ensureDevcontainer.mockImplementation(() => {
    writeCompose();
    return { step: { success: true } };
  });
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(projectRoot, { recursive: true, force: true });
  mocks.lockPath = '';
});

describe('rebuildWorkspaceStack volumes and stack lock (PAN-5950)', () => {
  it('keeps named volumes on a rebuild that does not ask to wipe them', async () => {
    const result = await Effect.runPromise(rebuildWorkspaceStack(ISSUE));

    expect(result).toMatchObject({ success: true, composeProjectName: PROJECT });
    const down = composeCall('down');
    expect(down?.args).toEqual(['compose', '-f', expect.stringContaining('docker-compose.devcontainer.yml'), '-p', PROJECT, '--profile', 'ui', 'down', '--remove-orphans']);
    expect(mocks.calls.some((call) => call.args.includes('-v'))).toBe(false);
  });

  it('deletes named volumes only when wipeVolumes is set', async () => {
    const result = await Effect.runPromise(rebuildWorkspaceStack(ISSUE, { wipeVolumes: true }));

    expect(result.success).toBe(true);
    expect(composeCall('down')?.args).toEqual(['compose', '-f', expect.any(String), '-p', PROJECT, '--profile', 'ui', 'down', '-v', '--remove-orphans']);
  });

  it('brings the stack back up without the ui profile (PAN-6449 D4)', async () => {
    await Effect.runPromise(rebuildWorkspaceStack(ISSUE));

    const up = composeCall('up');
    expect(up?.args).not.toContain('--profile');
  });

  it("creates the stack's network with its own subnet between the teardown and up (PAN-8174)", async () => {
    const result = await Effect.runPromise(rebuildWorkspaceStack(ISSUE));

    expect(result.success).toBe(true);
    const create = mocks.calls.find((call) => call.args[1] === 'create' && call.args.includes(`${PROJECT}_devnet`));
    expect(create?.args).toEqual(expect.arrayContaining(['--subnet', expect.stringMatching(/\/26$/)]));
    const order = [composeCall('down'), composeCall('config'), create, composeCall('up')].map((call) => mocks.calls.indexOf(call!));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order[0]).toBeGreaterThanOrEqual(0);
  });

  it('still runs up when the subnet cannot be prepared (PAN-8174)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.composeFails = 'config';
    const result = await Effect.runPromise(rebuildWorkspaceStack(ISSUE));

    expect(result.success).toBe(true);
    expect(composeCall('config')).toBeDefined();
    expect(composeCall('up')).toBeDefined();
  });

  it('holds the workspace stack lock through teardown and up, and releases it after', async () => {
    const result = await Effect.runPromise(rebuildWorkspaceStack(ISSUE));

    expect(result.success).toBe(true);
    expect(composeCall('down')?.lockHeld).toBe(true);
    expect(composeCall('up')?.lockHeld).toBe(true);
    expect(existsSync(mocks.lockPath)).toBe(false);
  });

  it('releases the lock and reports the error when compose up fails', async () => {
    mocks.composeFails = 'up';
    const result = await Effect.runPromise(rebuildWorkspaceStack(ISSUE));

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('docker compose up failed') });
    expect(existsSync(mocks.lockPath)).toBe(false);
  });

  it('reports a rejected step inside the lock with its own message, not as a lock failure', async () => {
    const { reconcileTraefikNetworks } = await import('../traefik-connect.js');
    vi.mocked(reconcileTraefikNetworks).mockRejectedValueOnce(new Error('traefik unreachable'));
    const result = await Effect.runPromise(rebuildWorkspaceStack(ISSUE));

    expect(result).toMatchObject({ success: false, error: 'traefik unreachable' });
    expect(existsSync(mocks.lockPath)).toBe(false);
  });

  it('runs no docker command while another holder has the stack lock', async () => {
    // The lock's 250 ms retry is a setTimeout; fake it so the test never sleeps.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const holding = new Promise<void>((resolve) => { entered = resolve; });
    const holder = withStackLock(mocks.lockPath, async () => { entered(); await held; }, 5_000);
    await holding;

    const rebuild = Effect.runPromise(rebuildWorkspaceStack(ISSUE));
    // Wait until the rebuild is parked on the lock's retry timer; it must not have reached docker.
    for (let turn = 0; vi.getTimerCount() === 0; turn++) {
      if (turn > 10_000) throw new Error('the rebuild never waited on the stack lock');
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(mocks.calls).toEqual([]);

    release();
    await holder;
    await vi.advanceTimersByTimeAsync(300);
    vi.useRealTimers();
    const result = await rebuild;
    expect(result.success).toBe(true);
    expect(composeCall('down')?.lockHeld).toBe(true);
  });
});
