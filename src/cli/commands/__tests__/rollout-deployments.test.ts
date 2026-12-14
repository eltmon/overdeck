import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { ProjectConfig } from '../../../lib/projects.js';

const mocks = vi.hoisted(() => ({
  getProjectSync: vi.fn(),
  resolveProjectFromIssueSync: vi.fn(),
  releaseStatusForIssue: vi.fn(),
}));

vi.mock('../../../lib/projects.js', () => ({
  getProjectSync: mocks.getProjectSync,
  resolveProjectFromIssueSync: mocks.resolveProjectFromIssueSync,
}));
vi.mock('../../../dashboard/server/services/factory-release.js', () => ({
  releaseStatusForIssue: mocks.releaseStatusForIssue,
}));

import {
  placeReleaseHold,
  writeCheckRun,
  writeRegressionDraft,
  writeSnapshot,
  type DeploymentSnapshot,
} from '../../../lib/cloister/factory-release-store.js';
import { registerRolloutCommands } from '../rollout.js';
import {
  rolloutDeploymentsCommand,
  rolloutHoldsCommand,
  rolloutIssueCommand,
  rolloutRegressionCommand,
  rolloutShowCommand,
} from '../rollout-deployments.js';

const SHA = '1a2b3c4d5e6f'.padEnd(40, '0');

const WEB: ProjectConfig = {
  name: 'web',
  path: '/repo/web',
  github_repo: 'acme/web',
  verification: {
    release: { enabled: true, environments: { production: { checks: [{ id: 'health', url: 'https://app.example.com/healthz' }] } } },
  },
} as ProjectConfig;

function snapshot(deploymentId: number, overrides: Partial<DeploymentSnapshot> = {}): DeploymentSnapshot {
  return {
    version: 1,
    projectKey: 'web',
    repo: 'acme/web',
    deploymentId,
    environment: 'production',
    sha: SHA,
    ref: 'main',
    createdAt: '2026-12-14T10:00:00Z',
    statuses: [{ id: deploymentId * 10, state: 'success', createdAt: '2026-12-14T10:00:00Z', description: null, logUrl: null }],
    correlation: {
      baseBranch: 'main',
      onBase: true,
      previousSha: null,
      changes: [{ sha: SHA, subject: 'WEB-7: ship it (#70)', issueId: 'WEB-7', pr: 70 }],
      truncated: false,
    },
    effects: null,
    observedAt: '2026-12-14T10:00:00Z',
    ...overrides,
  };
}

type ConsoleSpy = MockInstance<(...args: unknown[]) => void>;
let home: string;
let savedHome: string | undefined;
let log: ConsoleSpy;
let error: ConsoleSpy;

beforeEach(async () => {
  savedHome = process.env.OVERDECK_HOME;
  home = await mkdtemp(join(tmpdir(), 'rollout-cli-'));
  process.env.OVERDECK_HOME = home;
  mocks.getProjectSync.mockImplementation((key: string) => (key === 'web' ? WEB : key === 'off' ? { name: 'off', path: '/repo/off' } : null));
  mocks.resolveProjectFromIssueSync.mockImplementation((id: string) => (id.startsWith('WEB-') ? { projectKey: 'web' } : null));
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  process.exitCode = undefined;
});

afterEach(async () => {
  log.mockRestore();
  error.mockRestore();
  process.exitCode = undefined;
  vi.clearAllMocks();
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  await rm(home, { recursive: true, force: true });
});

const printed = (spy: ConsoleSpy) => spy.mock.calls.map((call) => String(call[0]));

describe('registerRolloutCommands', () => {
  it('keeps status and retry and adds the deployment commands', () => {
    const program = new Command();
    registerRolloutCommands(program);
    const rollout = program.commands.find((c) => c.name() === 'rollout');
    expect(rollout?.commands.map((c) => c.name())).toEqual(
      expect.arrayContaining(['status', 'retry', 'deployments', 'show', 'issue', 'holds', 'regression']),
    );
  });
});

describe('pan rollout deployments', () => {
  it('lists the records newest first, as text and JSON', async () => {
    await writeSnapshot(snapshot(11));
    await writeSnapshot(snapshot(12, { statuses: [{ id: 120, state: 'failure', createdAt: 't', description: null, logUrl: null }] }));

    await rolloutDeploymentsCommand('web', { json: true });
    const json = JSON.parse(printed(log)[0]) as Array<{ deploymentId: number; state: string; reason: string }>;
    expect(json.map((r) => [r.deploymentId, r.state, r.reason])).toEqual([
      [12, 'failed', 'deployment-failed'],
      [11, 'deployed', 'checks-pending'],
    ]);

    log.mockClear();
    await rolloutDeploymentsCommand('web', {});
    expect(printed(log)).toEqual([
      '12  production  1a2b3c4d5e6f  failed  deployment-failed  1 changes',
      '11  production  1a2b3c4d5e6f  deployed  checks-pending  1 changes',
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('says the capability is off for a project without verification.release, and exits 0', async () => {
    await rolloutDeploymentsCommand('off', {});
    expect(printed(log)).toEqual(['Release verification is off for off (verification.release.enabled).']);
    expect(process.exitCode).toBeUndefined();
  });
});

describe('pan rollout show', () => {
  it('prints the snapshot, changes, check runs and draft path', async () => {
    await writeSnapshot(snapshot(12));
    await writeCheckRun({
      version: 1,
      checkRunId: '11111111-1111-4111-8111-111111111111',
      projectKey: 'web',
      deploymentId: 12,
      environment: 'production',
      sha: SHA,
      trigger: 'deployment',
      outcome: 'failed',
      reason: 'status-mismatch',
      results: [{ id: 'health', url: 'https://app.example.com/healthz', method: 'GET', outcome: 'fail', reason: 'status-mismatch', status: 500, revision: null, durationMs: 4, bodyExcerpt: '' }],
      startedAt: '2026-12-14T10:01:00Z',
      finishedAt: '2026-12-14T10:01:01Z',
    });
    await writeRegressionDraft('web', 12, { status: 'draft' });

    await rolloutShowCommand('web', '12', {});
    const out = printed(log).join('\n');
    expect(out).toContain('Deployment 12 of acme/web in production');
    expect(out).toContain('State: failed (status-mismatch)');
    expect(out).toContain('1a2b3c4  WEB-7: ship it (#70)');
    expect(out).toContain('health  GET https://app.example.com/healthz  fail (status-mismatch)  status 500');
    expect(out).toContain(`Regression draft: ${join(home, 'release', 'deployments', 'web', '12', 'regression-draft.json')}`);

    log.mockClear();
    await rolloutShowCommand('web', '12', { json: true });
    expect(JSON.parse(printed(log)[0])).toMatchObject({ state: 'failed', regressionDraft: true, checkRuns: [{ outcome: 'failed' }] });
  });

  it('exits 1 for a missing deployment or an invalid id', async () => {
    await rolloutShowCommand('web', '99', {});
    expect(printed(error)).toEqual(['No deployment 99 for web.']);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await rolloutShowCommand('web', '../1', {});
    expect(printed(error)[1]).toBe('Invalid deployment id: ../1');
    expect(process.exitCode).toBe(1);
  });
});

describe('pan rollout issue', () => {
  it('prints the release status per environment', async () => {
    mocks.releaseStatusForIssue.mockResolvedValue([{ environment: 'production', status: 'verified', reason: 'checks-passed', deploymentId: 12 }]);
    await rolloutIssueCommand('web-7', {});
    expect(mocks.releaseStatusForIssue).toHaveBeenCalledWith('WEB-7');
    expect(printed(log)).toEqual(['production  verified (checks-passed)  deployment 12']);

    log.mockClear();
    await rolloutIssueCommand('WEB-7', { json: true });
    expect(JSON.parse(printed(log)[0])).toEqual([{ environment: 'production', status: 'verified', reason: 'checks-passed', deploymentId: 12 }]);
  });

  it('exits 1 for an issue with no project', async () => {
    await rolloutIssueCommand('NOPE-1', {});
    expect(printed(error)).toEqual(['No project configured for NOPE-1.']);
    expect(process.exitCode).toBe(1);
  });
});

describe('pan rollout holds and regression', () => {
  it('prints No release holds. and exits 0 when there is none', async () => {
    await rolloutHoldsCommand({});
    expect(printed(log)).toEqual(['No release holds.']);
    expect(process.exitCode).toBeUndefined();
  });

  it('lists an active hold as text and JSON', async () => {
    const hold = { projectKey: 'web', environment: 'production', deploymentId: 12, sha: SHA, reason: 'deployment-failed', summary: 'Release failed in production at 1a2b3c4: deployment-failed', placedAt: '2026-12-14T10:02:00Z' };
    await placeReleaseHold(hold);
    await rolloutHoldsCommand({});
    expect(printed(log)).toEqual([
      'web  production  deployment 12 at 1a2b3c4  placed 2026-12-14T10:02:00Z  Release failed in production at 1a2b3c4: deployment-failed',
    ]);
    log.mockClear();
    await rolloutHoldsCommand({ json: true });
    expect(JSON.parse(printed(log)[0])).toEqual([hold]);
  });

  it('prints the draft, or exits 1 when there is none', async () => {
    await rolloutRegressionCommand('web', '12');
    expect(printed(error)).toEqual(['No regression draft for web deployment 12.']);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await writeRegressionDraft('web', 12, { status: 'draft', scenario: { id: 'release-production-health' } });
    await rolloutRegressionCommand('web', '12');
    expect(JSON.parse(printed(log)[0])).toEqual({ status: 'draft', scenario: { id: 'release-production-health' } });
    expect(process.exitCode).toBeUndefined();
  });
});
