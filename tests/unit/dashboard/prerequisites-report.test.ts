/**
 * Unit tests for buildPrerequisitesReport (PAN-4282 item C, D4/D5/D6).
 * Every dependency is injected so the test never shells out to `gh`, reads
 * Claude credentials, or touches the live health sampler.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  buildPrerequisitesReport,
  invalidatePrerequisiteCatalog,
  PREREQUISITE_CATALOG_TTL_MS,
  type PrerequisitesReportDeps,
} from '../../../src/dashboard/server/routes/misc/prerequisites-report.js';
import type { PrerequisitesReport } from '../../../src/lib/system-prerequisites.js';
import type { InstallTargets } from '../../../src/lib/overdeck/start-account.js';
import { createSetupInstaller, SETUP_INSTALL_TARGETS, type SetupInstallerDeps } from '../../../src/lib/setup-installer.js';
import type { CodingAgentsReport } from '../../../src/lib/coding-agent-readiness.js';

const GIB = 2 ** 30;

function catalogReport(tmuxFound = true): PrerequisitesReport {
  return {
    platform: 'linux',
    allRequiredFound: true,
    checks: [
      { id: 'tmux', name: 'tmux', required: false, purpose: 'p', install: { linux: '', mac: '', win: '' }, found: tmuxFound, version: tmuxFound ? '3.3' : null },
      { id: 'git', name: 'git', required: true, purpose: 'p', install: { linux: '', mac: '', win: '' }, found: true, version: '2.40' },
    ],
  };
}

const CODING_AGENTS: CodingAgentsReport = {
  state: 'ready',
  defaultModel: 'claude-sonnet-5-5',
  defaultHarness: 'claude-code',
  signInHarness: null,
  agents: [],
};

const INSTALL_TARGETS = Object.fromEntries(SETUP_INSTALL_TARGETS.map((target) => [target, { block: null }])) as InstallTargets;

function makeDeps(overrides: Partial<PrerequisitesReportDeps> = {}): PrerequisitesReportDeps {
  return {
    checkPrerequisites: vi.fn().mockResolvedValue(catalogReport()),
    checkClaudeLogin: vi.fn().mockResolvedValue({ ok: true, detail: 'Signed in (max)' }),
    checkGhLogin: vi.fn().mockResolvedValue({ installed: true, ok: true }),
    checkHostBackend: vi.fn().mockResolvedValue({ name: 'herdr', available: true, reason: null }),
    getHealth: vi.fn().mockResolvedValue({
      freshness: { status: 'fresh', observedAt: new Date().toISOString() },
      summary: { availableMemoryBytes: 8 * GIB },
      admission: { availableMemoryBytes: 8 * GIB },
      thresholds: { memoryAvailableWarningBytes: 4 * GIB },
    } as any),
    checkIsolation: vi.fn().mockResolvedValue(null),
    checkCodingAgents: vi.fn().mockResolvedValue(CODING_AGENTS),
    installTargets: vi.fn().mockReturnValue(INSTALL_TARGETS),
    readChosenAccount: vi.fn().mockReturnValue(null),
    defaultModelSet: vi.fn().mockReturnValue(true),
    ...overrides,
  };
}

describe('buildPrerequisitesReport', () => {
  it('reports memory as not low when well above the warning threshold', async () => {
    const deps = makeDeps();
    const report = await buildPrerequisitesReport({ refresh: false }, deps);
    expect(report.memory).toEqual({ availableGb: 8, warnGb: 4, low: false });
  });

  it('reports memory as low at 3 GiB against a 4 GiB warning threshold', async () => {
    const deps = makeDeps({
      getHealth: vi.fn().mockResolvedValue({
        freshness: { status: 'fresh', observedAt: new Date().toISOString() },
        summary: { availableMemoryBytes: 3 * GIB },
        admission: { availableMemoryBytes: 3 * GIB },
        thresholds: { memoryAvailableWarningBytes: 4 * GIB },
      } as any),
    });
    const report = await buildPrerequisitesReport({ refresh: false }, deps);
    expect(report.memory).toEqual({ availableGb: 3, warnGb: 4, low: true });
  });

  it('is null, not low, when available memory is unknown (PAN-7076)', async () => {
    const deps = makeDeps({
      getHealth: vi.fn().mockResolvedValue({
        freshness: { status: 'fresh', observedAt: new Date().toISOString() },
        summary: { availableMemoryBytes: 0 },
        admission: { availableMemoryBytes: null },
        thresholds: { memoryAvailableWarningBytes: 4 * GIB },
      } as any),
    });
    expect((await buildPrerequisitesReport({ refresh: false }, deps)).memory).toBeNull();
  });

  it('is null while the health sampler is still measuring', async () => {
    const deps = makeDeps({
      getHealth: vi.fn().mockResolvedValue({
        freshness: { status: 'measuring', observedAt: new Date().toISOString() },
        summary: { availableMemoryBytes: 8 * GIB },
        admission: { availableMemoryBytes: 8 * GIB },
        thresholds: { memoryAvailableWarningBytes: 4 * GIB },
      } as any),
    });
    const report = await buildPrerequisitesReport({ refresh: false }, deps);
    expect(report.memory).toBeNull();
  });

  it('is null and leaves the rest of the report intact when the health getter throws', async () => {
    const deps = makeDeps({ getHealth: vi.fn().mockRejectedValue(new Error('sampler down')) });
    const report = await buildPrerequisitesReport({ refresh: false }, deps);
    expect(report.memory).toBeNull();
    expect(report.auth.claude.ok).toBe(true);
    expect(report.backend.name).toBe('herdr');
    expect(report.checks).toHaveLength(2);
  });

  it('passes force:true to every first-run check when refresh is true, force:false otherwise', async () => {
    const deps = makeDeps();
    await buildPrerequisitesReport({ refresh: true }, deps);
    expect(deps.checkClaudeLogin).toHaveBeenCalledWith({ force: true });
    expect(deps.checkGhLogin).toHaveBeenCalledWith({ force: true });
    expect(deps.checkHostBackend).toHaveBeenCalledWith({ force: true, tmuxFound: true });

    await buildPrerequisitesReport({ refresh: false }, deps);
    expect(deps.checkClaudeLogin).toHaveBeenCalledWith({ force: false });
    expect(deps.checkGhLogin).toHaveBeenCalledWith({ force: false });
    expect(deps.checkHostBackend).toHaveBeenCalledWith({ force: false, tmuxFound: true });
  });

  it('copies auth and backend straight from the injected deps', async () => {
    const deps = makeDeps({
      checkClaudeLogin: vi.fn().mockResolvedValue({ ok: false, detail: 'Not signed in' }),
      checkGhLogin: vi.fn().mockResolvedValue({ installed: false, ok: false }),
      checkHostBackend: vi.fn().mockResolvedValue({ name: 'tmux', available: false, reason: 'tmux is not installed.' }),
    });
    const report = await buildPrerequisitesReport({ refresh: false }, deps);
    expect(report.auth).toEqual({
      claude: { ok: false, detail: 'Not signed in' },
      gh: { installed: false, ok: false },
    });
    expect(report.backend).toEqual({ name: 'tmux', available: false, reason: 'tmux is not installed.' });
  });

  it('passes the tmux check found flag through as tmuxFound', async () => {
    const deps = makeDeps({ checkPrerequisites: vi.fn().mockResolvedValue(catalogReport(false)) });
    await buildPrerequisitesReport({ refresh: false }, deps);
    expect(deps.checkHostBackend).toHaveBeenCalledWith({ force: false, tmuxFound: false });
  });

  it('passes the agent-isolation prerequisites through, so the dashboard can show the bubblewrap step (PAN-6073)', async () => {
    const isolation = {
      inUse: true,
      ready: false,
      bubblewrap: { found: false, command: 'sudo apt-get update && sudo apt-get install -y bubblewrap' },
      socat: { ready: true, command: null },
    };
    const report = await buildPrerequisitesReport({ refresh: false }, makeDeps({ checkIsolation: vi.fn().mockResolvedValue(isolation) }));
    expect(report.isolation).toEqual(isolation);
  });

  it('reports no isolation section when its check fails, without failing the report (PAN-6073)', async () => {
    const report = await buildPrerequisitesReport({ refresh: false }, makeDeps({ checkIsolation: vi.fn().mockRejectedValue(new Error('boom')) }));
    expect(report.isolation).toBeNull();
    expect(report.backend.available).toBe(true);
  });

  it('checks coding agents against the catalog report and returns the result as codingAgents (PAN-6202)', async () => {
    const catalog = catalogReport();
    const deps = makeDeps({ checkPrerequisites: vi.fn().mockResolvedValue(catalog) });
    const report = await buildPrerequisitesReport({ refresh: true }, deps);
    expect(deps.checkCodingAgents).toHaveBeenCalledWith({ force: true, checks: catalog.checks });
    expect(report.codingAgents).toBe(CODING_AGENTS);
    expect(report.auth.claude).toEqual({ ok: true, detail: 'Signed in (max)' });
  });

  it('reports codingAgents as null when its check fails, without failing the report (PAN-6202)', async () => {
    const report = await buildPrerequisitesReport(
      { refresh: false },
      makeDeps({ checkCodingAgents: vi.fn().mockRejectedValue(new Error('config broken')) }),
    );
    expect(report.codingAgents).toBeNull();
    expect(report.auth.claude).toEqual({ ok: true, detail: 'Signed in (max)' });
    expect(report.backend.available).toBe(true);
  });

  it('names the account that a first message goes to (PAN-8316)', async () => {
    const asks = await buildPrerequisitesReport({ refresh: false }, makeDeps());
    expect(asks.startAccount).toEqual({ account: null, signedIn: false, asks: true, offered: ['claude', 'chatgpt', 'google'] });

    const chosen = await buildPrerequisitesReport({ refresh: false }, makeDeps({ readChosenAccount: () => 'claude' }));
    expect(chosen.startAccount).toEqual({ account: 'claude', signedIn: false, asks: false, offered: ['claude', 'chatgpt', 'google'] });
  });

  it('reports startAccount as null when its check fails, without failing the report (PAN-8316)', async () => {
    for (const broken of [
      { installTargets: vi.fn(() => { throw new Error('no installer'); }) },
      { readChosenAccount: vi.fn(() => { throw new Error('database closed'); }) },
      { checkCodingAgents: vi.fn().mockRejectedValue(new Error('config broken')) },
    ]) {
      const report = await buildPrerequisitesReport({ refresh: false }, makeDeps(broken));
      expect(report.startAccount).toBeNull();
      expect(report.backend.available).toBe(true);
      expect(report.checks).toHaveLength(2);
    }
  });
});

// PAN-6151: the host-tool catalog is cached for five minutes, single-flight.
describe('the prerequisite catalog cache', () => {
  it('reuses the catalog until refresh is requested (ac1)', async () => {
    const deps = makeDeps();

    await buildPrerequisitesReport({ refresh: false }, deps);
    await buildPrerequisitesReport({ refresh: false }, deps);
    expect(deps.checkPrerequisites).toHaveBeenCalledTimes(1);

    await buildPrerequisitesReport({ refresh: true }, deps);
    expect(deps.checkPrerequisites).toHaveBeenCalledTimes(2);

    await buildPrerequisitesReport({ refresh: false }, deps);
    expect(deps.checkPrerequisites).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight check and re-reads at the TTL (ac2)', async () => {
    let clock = 1_000;
    const deps = makeDeps({ now: () => clock });

    await Promise.all([
      buildPrerequisitesReport({ refresh: false }, deps),
      buildPrerequisitesReport({ refresh: false }, deps),
    ]);
    expect(deps.checkPrerequisites).toHaveBeenCalledTimes(1);

    clock += PREREQUISITE_CATALOG_TTL_MS - 1;
    await buildPrerequisitesReport({ refresh: false }, deps);
    expect(deps.checkPrerequisites).toHaveBeenCalledTimes(1);

    clock += 1;
    await buildPrerequisitesReport({ refresh: false }, deps);
    expect(deps.checkPrerequisites).toHaveBeenCalledTimes(2);
  });

  it('never caches a failed check (ac3)', async () => {
    const checkPrerequisites = vi.fn()
      .mockRejectedValueOnce(new Error('probe failed'))
      .mockResolvedValue(catalogReport());
    const deps = makeDeps({ checkPrerequisites });

    await expect(buildPrerequisitesReport({ refresh: false }, deps)).rejects.toThrow('probe failed');
    const report = await buildPrerequisitesReport({ refresh: false }, deps);

    expect(checkPrerequisites).toHaveBeenCalledTimes(2);
    expect(report.checks).toHaveLength(2);
  });

  it('a failed forced refresh keeps the last good report (PAN-6174)', async () => {
    let clock = 0;
    const checkPrerequisites = vi.fn()
      .mockResolvedValueOnce(catalogReport())
      .mockRejectedValueOnce(new Error('probe failed'));
    const deps = makeDeps({ checkPrerequisites, now: () => clock });

    const good = await buildPrerequisitesReport({ refresh: false }, deps);
    expect(good.checks).toHaveLength(2);

    await expect(buildPrerequisitesReport({ refresh: true }, deps)).rejects.toThrow('probe failed');

    clock = 1_000;
    const report = await buildPrerequisitesReport({ refresh: false }, deps);
    expect(checkPrerequisites).toHaveBeenCalledTimes(2);
    expect(report).toEqual(good);
  });
});

describe('invalidatePrerequisiteCatalog (PAN-6557)', () => {
  it('makes the next report run the catalog check again', async () => {
    const checkPrerequisites = vi.fn().mockResolvedValueOnce(catalogReport(false)).mockResolvedValueOnce(catalogReport(true));
    const deps = makeDeps({ checkPrerequisites });
    const tmuxFound = async () =>
      (await buildPrerequisitesReport({ refresh: false }, deps)).checks.find((check) => check.id === 'tmux')?.found;

    expect(await tmuxFound()).toBe(false);
    expect(await tmuxFound()).toBe(false);
    expect(checkPrerequisites).toHaveBeenCalledTimes(1);

    invalidatePrerequisiteCatalog(checkPrerequisites);
    expect(await tmuxFound()).toBe(true);
    expect(checkPrerequisites).toHaveBeenCalledTimes(2);
  });

  it('three reports after a slow install of a setup installer run the check once (PAN-8521)', async () => {
    const deps = makeDeps();
    let finish = () => {};
    const run = { tools: () => new Promise<void>((resolve) => { finish = resolve; }) } as unknown as SetupInstallerDeps['run'];
    const installer = createSetupInstaller({
      platform: 'linux',
      run,
      missing: async () => null,
      isLowData: () => false,
      onSettled: () => invalidatePrerequisiteCatalog(deps.checkPrerequisites),
      now: Date.now,
      warn: () => undefined,
    });
    installer.start('tools', 'boot');
    const settled = installer.settled('tools');
    for (let i = 0; i < 20; i++) await Promise.resolve();
    finish();
    await settled;

    for (let i = 0; i < 3; i++) await buildPrerequisitesReport({ refresh: false }, deps);
    expect(deps.checkPrerequisites).toHaveBeenCalledTimes(1);
  });
});
