import { Effect } from 'effect';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const admissionMocks = vi.hoisted(() => ({
  release: vi.fn(async () => undefined),
  recordPeak: vi.fn(async (_bytes: number) => undefined),
  acquire: vi.fn(async (_request: Record<string, unknown>, _deps?: { onWaiting?: (reason: unknown) => void }) => ({
    admittedAt: '2026-07-19T00:00:00.000Z',
    recordPeak: admissionMocks.recordPeak,
    release: async () => admissionMocks.release(),
  })),
}));

vi.mock('../../../../src/lib/cloister/quality-gate-admission.js', () => ({
  acquireQualityGateAdmission: admissionMocks.acquire,
}));

// PAN-5248: host gates sample their tree; a fixed 1 GiB peak keeps runs deterministic.
vi.mock('../../../../src/lib/system-health/process-tree-rss.js', () => ({
  startPeakRssSampler: vi.fn(() => ({ stop: async () => 1024 ** 3 })),
}));

vi.mock('../../../../src/lib/projects/launch-env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/projects/launch-env.js')>();
  return { ...actual, projectLaunchEnv: vi.fn(actual.projectLaunchEnv) };
});

// PAN-5809: container gates ask the readiness door; tests decide its answer.
const readinessMocks = vi.hoisted(() => ({
  ensure: vi.fn(async (_name: string, _workspacePath: string): Promise<{ ready: true } | { ready: false; reason: string }> => ({ ready: true })),
}));
vi.mock('../../../../src/lib/cloister/container-gate-readiness.js', () => ({
  ensureGateContainerRunning: readinessMocks.ensure,
}));

import { autoRevertMerge, runQualityGates } from '../../../../src/lib/cloister/validation.js';
import { projectLaunchEnv } from '../../../../src/lib/projects/launch-env.js';
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

describe('validation', () => {
  let testDir: string;

  beforeEach(() => {
    // Create a unique temp directory for each test
    testDir = join(tmpdir(), `overdeck-validation-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    // Clean up temp directory
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe('runQualityGates', () => {
    it('does not queue an install gate when the caller just installed the dependencies (PAN-6115)', async () => {
      const queued = async (options: { dependenciesInstalled?: boolean }) => {
        admissionMocks.acquire.mockClear();
        const phases: string[] = [];
        const results = await runQualityGates(
          { install: { command: 'true' }, typecheck: { command: 'true' } },
          testDir,
          'pre_push',
          { ...options, onAdmissionPhase: ({ phase, gateName }) => phases.push(`${gateName}:${phase}`) },
        );
        expect(results.map(({ name, passed }) => [name, passed])).toEqual([['install', true], ['typecheck', true]]);
        return { gates: admissionMocks.acquire.mock.calls.map(([request]) => request.gateName), phases };
      };

      expect(await queued({ dependenciesInstalled: true })).toEqual({
        gates: ['typecheck'],
        phases: ['install:running', 'typecheck:queued', 'typecheck:running'],
      });
      expect((await queued({ dependenciesInstalled: false })).gates).toEqual(['install', 'typecheck']);
      expect((await queued({})).gates).toEqual(['install', 'typecheck']);
    });

    it('preserves the complete failed gate output', async () => {
      const scriptPath = join(testDir, 'failing-gate.sh');
      writeFileSync(
        scriptPath,
        `#!/bin/bash
for i in {1..500}; do echo "leading stdout $i"; done
echo "FAIL src/example.test.ts > reports the actual assertion"
echo "AssertionError: expected true to be false"
for i in {1..500}; do echo "trailing stdout $i"; done
for i in {1..500}; do echo "hint: noisy git advice $i" >&2; done
echo "final stderr diagnostic" >&2
exit 1
`,
        { mode: 0o755 },
      );

      const [result] = await runQualityGates({
        test: { command: scriptPath },
      }, testDir);

      expect(result.passed).toBe(false);
      expect(result.output).toContain('leading stdout 1');
      expect(result.output).toContain('FAIL src/example.test.ts > reports the actual assertion');
      expect(result.output).toContain('AssertionError: expected true to be false');
      expect(result.output).toContain('trailing stdout 500');
      expect(result.output).toContain('hint: noisy git advice 1');
      expect(result.output).toContain('final stderr diagnostic');
      expect(result.output).not.toContain('chars elided');
    });

    it('keeps passing gate output clipped to the existing preview budgets', async () => {
      const scriptPath = join(testDir, 'passing-gate.sh');
      writeFileSync(
        scriptPath,
        `#!/bin/bash
echo "pass output starts here"
for i in {1..500}; do echo "stdout filler $i"; done
for i in {1..500}; do echo "warning: noisy tooling chatter $i" >&2; done
echo "pass stderr diagnostic" >&2
`,
        { mode: 0o755 },
      );

      const [result] = await runQualityGates({
        test: { command: scriptPath },
      }, testDir);

      expect(result.passed).toBe(true);
      expect(result.output).toContain('pass output starts here');
      expect(result.output).toContain('pass stderr diagnostic');
      expect(result.output).not.toContain('warning: noisy tooling chatter');
      expect(result.output).toContain('chars elided');
    });
  });

  describe('runQualityGates plain install gate (PAN-8058)', () => {
    const git = async (args: string) => (await execAsync(`git ${args}`, { cwd: testDir })).stdout;
    const status = () => git('status --porcelain --untracked-files=all');
    const commitAll = async () => {
      await git('add -A');
      await git('-c user.name=Test -c user.email=test@test.com -c commit.gpgsign=false commit -q -m seed');
    };
    const manifest = (version: string) => writeFileSync(join(testDir, 'package.json'), JSON.stringify({ name: 'fixture', version, private: true }));

    beforeEach(async () => {
      const env = { npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' };
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      manifest('1.0.0');
      writeFileSync(join(testDir, '.gitignore'), 'node_modules/\n');
      await git('init -q -b main');
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const runInstallGate = async (command: string) => {
      const log: string[] = [];
      const [result] = await runQualityGates({ install: { command } }, testDir, 'pre_push', { onLog: (line) => log.push(line) });
      expect(result!.passed).toBe(true);
      return log.join('\n');
    };

    it('writes no lock file in a project without one', async () => {
      await commitAll();

      const log = await runInstallGate('npm install');

      expect(await status()).toBe('');
      expect(log).toContain('npm install --no-package-lock');
    }, 60_000);

    it('still runs npm install with a committed lock file', async () => {
      await execAsync('npm install', { cwd: testDir });
      await commitAll();
      manifest('1.0.1');

      await runInstallGate('npm install');

      // Only a plain install carries the new version into the lock file.
      expect(await status()).toContain(' M package-lock.json');
    }, 60_000);

    it('runs npm install as written below a committed root lock file (gate path)', async () => {
      const web = join(testDir, 'packages', 'web');
      mkdirSync(web, { recursive: true });
      const webManifest = (version: string) => writeFileSync(join(web, 'package.json'), JSON.stringify({ name: 'web', version, private: true }));
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', private: true, workspaces: ['packages/*'] }));
      webManifest('1.0.0');
      await execAsync('npm install', { cwd: testDir });
      await commitAll();
      webManifest('1.0.1');
      const log: string[] = [];

      const [result] = await runQualityGates(
        { install: { command: 'npm install', path: 'packages/web' } }, testDir, 'pre_push', { onLog: (line) => log.push(line) },
      );

      expect(result!.passed).toBe(true);
      expect(log.join('\n')).not.toContain('runs:');
      // Only a plain install carries the new version into the root lock file.
      expect(await status()).toContain(' M package-lock.json');
      expect(existsSync(join(web, 'package-lock.json'))).toBe(false);
    }, 60_000);

    it('runs a command that does more than a plain install as written', async () => {
      await commitAll();

      await runInstallGate('npm install && true');

      expect(await status()).toBe('?? package-lock.json\n');
    }, 60_000);

    it('chooses the command after the admission wait, directly before it runs', async () => {
      await commitAll();
      admissionMocks.acquire.mockImplementationOnce(async () => {
        writeFileSync(join(testDir, 'package-lock.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', lockfileVersion: 3, packages: {} }));
        return { admittedAt: '2026-07-19T00:00:00.000Z', recordPeak: admissionMocks.recordPeak, release: async () => admissionMocks.release() };
      });

      const log = await runInstallGate('npm install');

      expect(log).not.toContain('--no-package-lock');
    }, 60_000);
  });

  describe('runQualityGates container gates (PAN-5809)', () => {
    it('reports a workspace container that could not be started as infra-unavailable, with the reason', async () => {
      const reason = 'workspace container myn-ws-api-1 is not running: docker compose start for myn-ws failed: boom';
      readinessMocks.ensure.mockResolvedValueOnce({ ready: false, reason });

      const results = await runQualityGates({
        'api-build': { command: './mvnw compile', container: true, container_name: '{{COMPOSE_PROJECT}}-api-1' },
        later: { command: 'true' },
      }, testDir, 'pre_push', { placeholders: { COMPOSE_PROJECT: 'myn-ws' } as never });

      expect(readinessMocks.ensure).toHaveBeenCalledExactlyOnceWith('myn-ws-api-1', testDir);
      expect(results).toEqual([expect.objectContaining({
        name: 'api-build', passed: false, infraUnavailable: true, error: reason, output: reason,
      })]);
    });
  });

  describe('runQualityGates shouldStop (PAN-4531)', () => {
    it('a run decided after the first gate never asks for CPU admission again', async () => {
      admissionMocks.acquire.mockClear();
      let decided = false;
      const results = await runQualityGates({
        typecheck: { command: 'true' },
        lint: { command: 'true' },
      }, testDir, 'pre_push', {
        onGateResult: () => { decided = true; },
        shouldStop: async () => decided,
      });

      expect(results.map((r) => r.name)).toEqual(['typecheck']);
      expect(admissionMocks.acquire).toHaveBeenCalledTimes(1);
      expect(admissionMocks.release).toHaveBeenCalled();
    });

    it('a run decided while the gate waited for admission releases the slot without running the command', async () => {
      admissionMocks.acquire.mockClear();
      admissionMocks.release.mockClear();
      let checks = 0;
      const results = await runQualityGates({
        lint: { command: 'false' },
      }, testDir, 'pre_push', {
        // false at the top of the gate, true once admitted
        shouldStop: async () => ++checks > 1,
      });

      expect(results).toEqual([]);
      expect(admissionMocks.acquire).toHaveBeenCalledTimes(1);
      expect(admissionMocks.release).toHaveBeenCalledTimes(1);
    });

    it('a run decided between retries does not queue the next attempt', async () => {
      admissionMocks.acquire.mockClear();
      let checks = 0;
      const results = await runQualityGates({
        test: { command: 'false', retry: 2 },
      }, testDir, 'pre_push', {
        // top of the gate, after admission, then before the first retry
        shouldStop: async () => ++checks > 2,
      });

      expect(results).toEqual([]);
      expect(admissionMocks.acquire).toHaveBeenCalledTimes(1);
    });
  });

  describe('runQualityGates memory footprint (PAN-5248)', () => {
    it('keys the footprint by the raw gate command and records the peak', async () => {
      admissionMocks.acquire.mockClear();
      admissionMocks.recordPeak.mockClear();
      const [result] = await runQualityGates({
        test: { command: 'true {{CHANGED_BASE}}' },
      }, testDir, 'pre_push', { placeholders: { CHANGED_BASE: 'origin/main' } as never });

      expect(result.passed).toBe(true);
      const [request] = admissionMocks.acquire.mock.calls[0]!;
      expect(request.footprintKey).toBe('gate:test:true {{CHANGED_BASE}}');
      expect(request.fullReservation).toBeUndefined();
      expect(admissionMocks.recordPeak).toHaveBeenCalledWith(1024 ** 3);
    });

    it('logs a memory wait reported by admission', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const onLog = vi.fn();
      admissionMocks.acquire.mockImplementationOnce(async (_request, deps) => {
        deps?.onWaiting?.({ kind: 'cpu', sample: {} });
        deps?.onWaiting?.({
          kind: 'memory', memAvailableBytes: 13 * 1024 ** 3, reservationsBytes: 0, footprintBytes: 2.5 * 1024 ** 3, softReserveBytes: 12 * 1024 ** 3,
        });
        return { admittedAt: '2026-07-19T00:00:00.000Z', recordPeak: admissionMocks.recordPeak, release: async () => admissionMocks.release() };
      });
      try {
        await runQualityGates({ lint: { command: 'true' } }, testDir, 'pre_push', { onLog });
        const lines = log.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith('[quality-gate] Waiting for memory:'));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('available 13.0 GiB, reserved 0.0 GiB, needs 2.5 GiB, soft reserve 12.0 GiB');
        expect(onLog).toHaveBeenCalledWith('Waiting for memory before lint…');
      } finally {
        log.mockRestore();
      }
    });
  });

  describe('runQualityGates project secrets (PAN-5061)', () => {
    const probeGate = { probe: { command: 'echo "probe=[$PAN5061_PROBE]"' } };

    it('gives a host gate the project value', async () => {
      const [result] = await runQualityGates(probeGate, testDir, 'pre_push', { projectEnv: { PAN5061_PROBE: 'alpha' } });
      expect(result.passed).toBe(true);
      expect(result.output).toContain('probe=[alpha]');
    });

    it('lets gate.env override the project value', async () => {
      const [result] = await runQualityGates(
        { probe: { ...probeGate.probe, env: { PAN5061_PROBE: 'from-gate' } } },
        testDir,
        'pre_push',
        { projectEnv: { PAN5061_PROBE: 'alpha' } },
      );
      expect(result.output).toContain('probe=[from-gate]');
    });

    it('puts the workspace .env over project secrets, and gate.env over both (PAN-5062 merge)', async () => {
      const gate = { probe: { command: 'echo "probe=[$PAN5061_PROBE] ws=[$PAN5061_WS]"' } };
      const [both] = await runQualityGates(gate, testDir, 'pre_push', {
        projectEnv: { PAN5061_PROBE: 'project', PAN5061_WS: 'project' },
        workspaceEnv: { PAN5061_WS: 'workspace' },
      });
      expect(both.output).toContain('probe=[project] ws=[workspace]');

      const [gateWins] = await runQualityGates(
        { probe: { ...gate.probe, env: { PAN5061_WS: 'gate' } } },
        testDir,
        'pre_push',
        { projectEnv: { PAN5061_WS: 'project' }, workspaceEnv: { PAN5061_WS: 'workspace' } },
      );
      expect(gateWins.output).toContain('ws=[gate]');
    });

    it('leaves the key absent with an empty projectEnv', async () => {
      const [result] = await runQualityGates(probeGate, testDir, 'pre_push', { projectEnv: {} });
      expect(result.output).toContain('probe=[]');
    });

    it('resolves project secrets once from projectPath for host command gates', async () => {
      vi.mocked(projectLaunchEnv).mockClear();
      await runQualityGates({ a: { command: 'true' }, b: { command: 'true' } }, testDir, 'pre_push', { issueId: 'NOPE-1' });
      expect(projectLaunchEnv).toHaveBeenCalledTimes(1);
      expect(projectLaunchEnv).toHaveBeenCalledWith({ issueId: 'NOPE-1', cwd: testDir });
    });

    it('never resolves project secrets for a remote run or a run with no command gate', async () => {
      vi.mocked(projectLaunchEnv).mockClear();
      await runQualityGates({}, testDir, 'pre_push', { isRemote: true, vmName: 'vm-1' });
      await runQualityGates({}, testDir, 'pre_push', { issueId: 'NOPE-1' });
      expect(projectLaunchEnv).not.toHaveBeenCalled();
    });
  });

  describe('autoRevertMerge', () => {
    it('should revert last commit when successful', async () => {
      // Initialize git repo with a real merge so ORIG_HEAD is set
      await execAsync('git init', { cwd: testDir });
      await execAsync('git config user.name "Test"', { cwd: testDir });
      await execAsync('git config user.email "test@test.com"', { cwd: testDir });

      // Create initial commit on main
      writeFileSync(join(testDir, 'file1.txt'), 'initial content');
      await execAsync('git add .', { cwd: testDir });
      await execAsync('git commit -m "Initial commit"', { cwd: testDir });

      const { stdout: commit1 } = await execAsync('git rev-parse HEAD', { cwd: testDir });
      const beforeCommit = commit1.trim();

      // Create a feature branch with a commit
      await execAsync('git checkout -b feature-test', { cwd: testDir });
      writeFileSync(join(testDir, 'file2.txt'), 'merged content');
      await execAsync('git add .', { cwd: testDir });
      await execAsync('git commit -m "Feature commit"', { cwd: testDir });

      // Merge feature branch back to main (sets ORIG_HEAD)
      await execAsync('git checkout -', { cwd: testDir });
      await execAsync('git merge feature-test --no-ff -m "Merge feature-test"', { cwd: testDir });

      // Verify we advanced past the initial commit
      const { stdout: commit2 } = await execAsync('git rev-parse HEAD', { cwd: testDir });
      const afterCommit = commit2.trim();
      expect(afterCommit).not.toBe(beforeCommit);

      // Revert using ORIG_HEAD
      await expect(Effect.runPromise(autoRevertMerge(testDir))).resolves.toBeUndefined();

      // Verify HEAD is back to first commit
      const { stdout: commit3 } = await execAsync('git rev-parse HEAD', { cwd: testDir });
      const revertedCommit = commit3.trim();
      expect(revertedCommit).toBe(beforeCommit);

      // Verify file2.txt is gone
      expect(existsSync(join(testDir, 'file2.txt'))).toBe(false);
    });

    it('should fail when git command fails', async () => {
      // Non-git directory
      await expect(Effect.runPromise(autoRevertMerge(testDir))).rejects.toMatchObject({
        _tag: 'GitError',
      });
    });
  });
});
