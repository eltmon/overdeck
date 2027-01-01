/**
 * PAN-7440: two lives of the timed services on one file. What ran in the first
 * life is not repeated because the second one starts; what is due runs once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { InstalledHarnessCli } from '../../../../lib/fleet/harness-versions.js';
import { flushKeptAnswers, KeptAnswers } from '../../../../lib/kept-answers.js';
import type { OperatorMemorySyncOutcome } from '../../../../lib/memory/facts/operator-sync.js';
import { resetDataModeForTests, setDataModeState } from '../../../../lib/network/data-mode.js';
import { VAULT_CONFIG_DEFAULTS } from '../../../../lib/vault/config.js';
import type { SyncReport } from '../../../../lib/vault/sync.js';
import { getHarnessAutoUpdateSnapshot, HARNESS_AUTO_UPDATE_BOOT_DELAY_MS, startHarnessAutoUpdateService, stopHarnessAutoUpdateService } from '../harness-auto-update-service.js';
import { keepStart, setKeptStarts } from '../kept-starts.js';
import { OPERATOR_MEMORY_SYNC_BOOT_DELAY_MS, startOperatorMemorySyncService, stopOperatorMemorySyncService } from '../operator-memory-sync-service.js';
import { createTeamMembership, TEAM_MEMBERSHIP_REFRESH_MS, type TeamMembershipDeps } from '../team-membership.js';
import { getVaultServiceSnapshot, startVaultService, stopVaultService, syncVaultNow, VAULT_BOOT_DELAY_MS } from '../vault-service.js';

const START = Date.UTC(2026, 11, 26, 12, 0);
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const BACKEND = 'https://someone:hunter2@git.example/vault.git';

const cli = (binary: string): InstalledHarnessCli => ({
  binary, label: binary, harnesses: [binary], version: '1.0.0', updatable: true, command: 'x', reason: null, binaryPath: `/p/bin/${binary}`,
  plan: { argv: ['/p/bin/npm', 'install', binary], display: `npm install ${binary}`, reason: null, npmPackage: binary },
});

describe('a restart within a minute (PAN-7440)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let path: string;
  /** Programs whose version was asked for, in order. */
  let checked: string[];
  /** Fails with this text, by program. */
  let failing: Record<string, string>;
  let enabled: boolean;
  let memorySync: ReturnType<typeof vi.fn<() => Promise<OperatorMemorySyncOutcome>>>;
  let vaultSync: ReturnType<typeof vi.fn<() => Promise<SyncReport>>>;
  let backend: string;
  let teamReads: number;
  let team: ReturnType<typeof createTeamMembership>;

  const report = (over: Partial<SyncReport> = {}): SyncReport => ({
    offline: false, settled: [], records: 7, skipped: 0, retired: 0, unreadable: 0, errors: [], refused: null,
    machines: [{ v: 1, type: 'machine', environmentId: 'other', label: 'laptop', updatedAt: '2026-12-26T11:00:00.000Z' }],
    ...over,
  });
  const synced = { status: 'synced', dir: '/m', committed: false, pulled: [], pushed: false, conflicts: [], heldBack: [] } satisfies OperatorMemorySyncOutcome;

  function startLife(): void {
    setKeptStarts(new KeptAnswers('starts', { path }));
    startHarnessAutoUpdateService({
      isEnabled: async () => enabled,
      detectClis: async () => [cli('claude'), cli('codex')],
      latestVersion: async (_npm, pkg) => {
        checked.push(pkg);
        if (failing[pkg]) throw new Error(failing[pkg]);
        return '1.0.0';
      },
      runUpdate: async () => ({ code: 0, output: '' }),
      readVersion: async () => '1.0.0',
      blockedModel: async () => null,
      log: () => {},
      emit: () => {},
    });
    startOperatorMemorySyncService({ deps: { isSynced: () => true, sync: memorySync } });
    startVaultService({
      readVaultConfig: async () => ({ ...VAULT_CONFIG_DEFAULTS, exclude: { paths: [], origins: [], sessions: [] }, syncIntervalSec: 300, backend }),
      openVaultContext: async () => ({ status: 'open', vault: { config: {} as never, keys: {} as never, store: {} as never, rotatedAt: null } }),
      syncOnce: vaultSync,
      createVaultSettlePoller: () => ({ start: () => undefined, stop: () => undefined, flush: async () => undefined }),
    });
    team = createTeamMembership({
      listMemberRecords: () => [{ id: 't', memberUserId: 'u', memberLogin: 'l', orgId: 'o' }],
      readTeamLinks: async () => ({}),
      readAccount: async () => ({ baseUrl: 'https://account.example', accessToken: 'x' }),
      getOrg: async () => { teamReads += 1; return { ok: false, kind: 'unreachable', detail: 'test' }; },
      revokeAccessToken: async () => undefined,
      closeDeviceConnections: () => 0,
      appendTeamAudit: async () => {},
      now: () => Date.now(),
    } satisfies TeamMembershipDeps);
    team.start();
  }

  async function endLife(): Promise<void> {
    stopHarnessAutoUpdateService();
    stopOperatorMemorySyncService();
    team.stop();
    await stopVaultService();
    await flushKeptAnswers();
  }

  /** Overdeck is off for `offMs`; what the first life did is forgotten here. */
  async function restart(offMs: number): Promise<void> {
    await endLife();
    await vi.advanceTimersByTimeAsync(offMs);
    checked = [];
    memorySync.mockClear();
    vaultSync.mockClear();
    teamReads = 0;
    startLife();
  }
  const requests = () => ({ updates: checked.length, memory: memorySync.mock.calls.length, vault: vaultSync.mock.calls.length });
  const NONE = { updates: 0, memory: 0, vault: 0 };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    home = mkdtempSync(join(tmpdir(), 'pan-restart-'));
    process.env.OVERDECK_HOME = home;
    path = join(home, 'kept-starts.json');
    checked = [];
    failing = {};
    enabled = true;
    backend = BACKEND;
    teamReads = 0;
    memorySync = vi.fn<() => Promise<OperatorMemorySyncOutcome>>(async () => synced);
    vaultSync = vi.fn<() => Promise<SyncReport>>(async () => report());
    startLife();
  });

  afterEach(async () => {
    await endLife();
    setKeptStarts(null);
    resetDataModeForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('sends nothing before the due times, shows the last results, and reads team membership as before', async () => {
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(requests()).toEqual({ updates: 2, memory: 1, vault: 1 });

    await restart(MINUTE); // 12:03; due: vault 12:05:05, memory 12:16, updates a day after 12:02
    await vi.advanceTimersByTimeAsync(0);
    expect(teamReads).toBe(1);
    await vi.advanceTimersByTimeAsync(TEAM_MEMBERSHIP_REFRESH_MS);
    expect(teamReads).toBe(2);
    expect(getHarnessAutoUpdateSnapshot()).toMatchObject({ lastRunAt: new Date(START + 2 * MINUTE).toISOString(), nextRunAt: new Date(START + 2 * MINUTE + 24 * HOUR).toISOString() });

    await vi.advanceTimersByTimeAsync(START + 5 * MINUTE + 5 * SECOND - 1 - Date.now());
    expect(requests()).toEqual(NONE);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests()).toEqual({ ...NONE, vault: 1 });
    await vi.advanceTimersByTimeAsync(START + 16 * MINUTE - 1 - Date.now());
    expect(requests()).toMatchObject({ updates: 0, memory: 0 });
    await vi.advanceTimersByTimeAsync(1);
    expect(requests()).toMatchObject({ updates: 0, memory: 1 });
    await vi.advanceTimersByTimeAsync(START + 2 * MINUTE + 24 * HOUR - 1 - Date.now());
    expect(checked).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(checked).toEqual(['claude', 'codex']);
  });

  it('runs what became due while Overdeck was off exactly once, after its boot delay', async () => {
    failing = { codex: 'EACCES: permission denied' }; // the daily pass covers the failed program too
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await restart(25 * HOUR);
    await vi.advanceTimersByTimeAsync(VAULT_BOOT_DELAY_MS - 1);
    expect(requests()).toEqual(NONE);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests()).toEqual({ ...NONE, vault: 1 });
    await vi.advanceTimersByTimeAsync(OPERATOR_MEMORY_SYNC_BOOT_DELAY_MS - VAULT_BOOT_DELAY_MS);
    expect(requests()).toEqual({ updates: 0, memory: 1, vault: 1 });
    await vi.advanceTimersByTimeAsync(HARNESS_AUTO_UPDATE_BOOT_DELAY_MS - OPERATOR_MEMORY_SYNC_BOOT_DELAY_MS + MINUTE);
    expect(requests()).toEqual({ updates: 2, memory: 1, vault: 1 });
  });

  it('shows a failed update at once, and checks only a program with a lasting failure', async () => {
    failing = { codex: 'EACCES: permission denied' };
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    const dueAt = getHarnessAutoUpdateSnapshot().nextRunAt;

    await restart(MINUTE);
    expect(getHarnessAutoUpdateSnapshot().failures).toMatchObject([{ binary: 'codex', cause: 'operator' }]);
    failing = {};
    await vi.advanceTimersByTimeAsync(HARNESS_AUTO_UPDATE_BOOT_DELAY_MS - 1);
    expect(checked).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(checked).toEqual(['codex']);
    expect(getHarnessAutoUpdateSnapshot()).toMatchObject({ failedUpdates: [], nextRunAt: dueAt });
  });

  it('a temporary failure waits for its own retry', async () => {
    failing = { codex: 'ETIMEDOUT' };
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    const retryAt = Date.parse(getHarnessAutoUpdateSnapshot().nextRunAt!);
    expect(retryAt).toBe(START + 2 * MINUTE + HOUR);

    await restart(MINUTE);
    expect(getHarnessAutoUpdateSnapshot().failedUpdates).toMatchObject([{ binary: 'codex', cause: 'temporary' }]);
    await vi.advanceTimersByTimeAsync(retryAt - 1 - Date.now());
    expect(checked).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(checked).toEqual(['codex']);
  });

  it.each([
    ['skipped by low-data mode', () => setDataModeState({ setting: 'low', low: true, reason: 'test' }), () => setDataModeState({ setting: 'normal', low: false, reason: null })],
    ['found updates off or ended offline', () => {
      enabled = false;
      memorySync.mockResolvedValue({ status: 'offline', dir: '/m', error: 'x', committed: false, heldBack: [] });
      vaultSync.mockResolvedValue(report({ offline: true }));
    }, () => {
      enabled = true;
      memorySync.mockResolvedValue(synced);
      vaultSync.mockResolvedValue(report());
    }],
  ])('a run that was %s does not count', async (_how, before, after) => {
    before();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(checked).toEqual([]);
    after();
    await restart(MINUTE);
    await vi.advanceTimersByTimeAsync(VAULT_BOOT_DELAY_MS);
    expect(requests()).toEqual({ ...NONE, vault: 1 });
    await vi.advanceTimersByTimeAsync(HARNESS_AUTO_UPDATE_BOOT_DELAY_MS - VAULT_BOOT_DELAY_MS);
    expect(requests()).toEqual({ updates: 2, memory: 1, vault: 1 });
  });

  it('updates switched off after a good pass are checked soon after they are on again', async () => {
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    enabled = false;
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    enabled = true;
    await restart(MINUTE);
    await vi.advanceTimersByTimeAsync(HARNESS_AUTO_UPDATE_BOOT_DELAY_MS);
    expect(checked).toEqual(['claude', 'codex']);
  });

  it('the vault shows the last sync before its next one, counts "Sync now", and writes no address', async () => {
    vaultSync.mockResolvedValue(report({ errors: [{ nativePath: '/a.jsonl', message: `cannot push to ${BACKEND}; https://u:secret@git.example/x refused` }] }));
    await syncVaultNow(); // at 12:00:00, before the boot cycle
    await restart(0);
    expect(await getVaultServiceSnapshot()).toMatchObject({ lastSync: { at: new Date(START).toISOString(), records: 7 }, machines: [{ label: 'laptop', isThisMachine: false }] });
    const file = readFileSync(path, 'utf-8');
    expect(file).toContain('cannot push to <vault>');
    expect(file).not.toMatch(/hunter2|secret|vault\.git/);

    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(vaultSync).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(vaultSync).toHaveBeenCalledTimes(1);

    backend = 'https://git.example/another.git';
    await restart(0);
    expect((await getVaultServiceSnapshot()).lastSync).toBeNull();
    await vi.advanceTimersByTimeAsync(VAULT_BOOT_DELAY_MS);
    expect(vaultSync).toHaveBeenCalledTimes(1);
  });

  it('a kept value of another shape counts as not kept', async () => {
    await endLife();
    setKeptStarts(new KeptAnswers('starts', { path }));
    keepStart('harness-update', '1', { lastRunAt: 'x', dailyDueAt: Date.now() + 24 * HOUR, nextRunAt: 'never', failedUpdates: [null] });
    await flushKeptAnswers();
    startLife();
    expect(getHarnessAutoUpdateSnapshot()).toMatchObject({ lastRunAt: null, failedUpdates: [] });
    await vi.advanceTimersByTimeAsync(HARNESS_AUTO_UPDATE_BOOT_DELAY_MS);
    expect(checked).toEqual(['claude', 'codex']);
  });
});
