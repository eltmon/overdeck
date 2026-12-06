/**
 * Tests for runQualityGates SSH support and DEFAULT_GATES (PAN-336)
 *
 * Covers the SSH remote workspace functionality ported from the deleted
 * verification-gate.ts into runQualityGates.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Hoist the exec mock so it is available inside vi.mock factory
const execMock = vi.hoisted(() =>
  vi.fn<[string, any?], Promise<{ stdout: string; stderr: string }>>()
    .mockResolvedValue({ stdout: '', stderr: '' })
);
const admissionMocks = vi.hoisted(() => ({
  release: vi.fn(async () => undefined),
  recordPeak: vi.fn(async (_bytes: number) => undefined),
  acquire: vi.fn(),
}));

vi.mock('../../src/lib/cloister/quality-gate-admission.js', () => ({
  acquireQualityGateAdmission: admissionMocks.acquire,
}));

// PAN-5248: a fake sampler so host gates "measure" a 1 GiB peak.
const samplerMocks = vi.hoisted(() => ({
  start: vi.fn((_pid: number) => ({ stop: vi.fn(async () => 1024 ** 3) })),
}));

vi.mock('../../src/lib/system-health/process-tree-rss.js', () => ({
  startPeakRssSampler: samplerMocks.start,
}));

vi.mock('child_process', () => {
  const kCustom = Symbol.for('nodejs.util.promisify.custom');

  function exec(cmd: string, optionsOrCb: any, maybeCallback?: any) {
    const callback = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCallback;
    execMock(cmd, typeof optionsOrCb === 'object' ? optionsOrCb : undefined)
      .then(({ stdout, stderr }) => callback(null, stdout, stderr))
      .catch((err: any) => callback(err, err.stdout || '', err.stderr || ''));
  }

  (exec as any)[kCustom] = (cmd: string, options?: any) => {
    const promise = execMock(cmd, options) as ReturnType<typeof execMock> & { child?: { pid: number } };
    promise.child = { pid: 12345 };
    return promise;
  };

  return { exec, execFile: vi.fn() };
});

// PAN-5809: container gates ask the readiness door (docker via execFile); here it reports running.
const readinessMocks = vi.hoisted(() => ({
  ensure: vi.fn(async (_name: string, _workspacePath: string) => ({ ready: true as const })),
}));
vi.mock('../../src/lib/cloister/container-gate-readiness.js', () => ({
  ensureGateContainerRunning: readinessMocks.ensure,
}));

import { runQualityGates, DEFAULT_GATES } from '../../src/lib/cloister/validation.js';

const workspacePath = '/tmp/test-workspace';

beforeEach(() => {
  admissionMocks.release.mockClear();
  admissionMocks.recordPeak.mockClear();
  samplerMocks.start.mockClear();
  admissionMocks.acquire.mockReset();
  admissionMocks.acquire.mockResolvedValue({
    admittedAt: '2026-07-19T00:00:00.000Z',
    recordPeak: admissionMocks.recordPeak,
    release: admissionMocks.release,
  });
});

describe('DEFAULT_GATES', () => {
  it('defines typecheck, lint, and change-scoped test gates', () => {
    expect(Object.keys(DEFAULT_GATES)).toEqual(['typecheck', 'lint', 'test']);
  });

  it('uses npm commands matching the verification gate defaults', () => {
    expect(DEFAULT_GATES.typecheck.command).toContain('npm run typecheck');
    expect(DEFAULT_GATES.lint.command).toContain('npm run lint');
    expect(DEFAULT_GATES.test.command).toContain('npx vitest run --changed {{CHANGED_BASE}}');
  });
});

describe('runQualityGates — SSH remote support', () => {
  beforeEach(() => {
    execMock.mockReset();
    execMock.mockResolvedValue({ stdout: '', stderr: '' });
  });

  it('uses SSH prefix for remote workspaces', async () => {
    const onAdmissionPhase = vi.fn();
    await runQualityGates(DEFAULT_GATES, workspacePath, 'pre_push', {
      isRemote: true,
      vmName: 'my-vm',
      onAdmissionPhase,
    });

    const calls = execMock.mock.calls.map(c => c[0] as string);
    expect(calls.every(cmd => cmd.startsWith('fly ssh console -a'))).toBe(true);
    expect(admissionMocks.acquire).not.toHaveBeenCalled();
    expect(onAdmissionPhase).toHaveBeenCalledWith(expect.objectContaining({ phase: 'running' }));
  });

  it('does not set cwd for remote workspaces', async () => {
    await runQualityGates(DEFAULT_GATES, workspacePath, 'pre_push', {
      isRemote: true,
      vmName: 'my-vm',
    });

    const calls = execMock.mock.calls;
    expect(calls.every(c => c[1]?.cwd === undefined)).toBe(true);
  });

  it('uses local cwd for non-remote workspaces', async () => {
    await runQualityGates(DEFAULT_GATES, workspacePath);

    const calls = execMock.mock.calls;
    expect(calls.every(c => !(c[0] as string).startsWith('ssh'))).toBe(true);
    expect(calls.every(c => c[1]?.cwd === workspacePath)).toBe(true);
    expect(admissionMocks.acquire).toHaveBeenCalledTimes(3);
    expect(admissionMocks.release).toHaveBeenCalledTimes(3);
  });

  it('throws when isRemote is true but vmName is missing', async () => {
    await expect(runQualityGates(DEFAULT_GATES, workspacePath, 'pre_push', { isRemote: true, vmName: undefined })).rejects.toThrow('Remote workspace requires vmName');
  });

  it('throws when vmName contains invalid characters', async () => {
    await expect(runQualityGates(DEFAULT_GATES, workspacePath, 'pre_push', { isRemote: true, vmName: 'vm; rm -rf /' })).rejects.toThrow('Invalid vmName for SSH');
  });

  it('throws when workspacePath contains unsafe characters for SSH', async () => {
    await expect(runQualityGates(DEFAULT_GATES, '/path/with spaces/workspace', 'pre_push', {
        isRemote: true,
        vmName: 'my-vm',
      })).rejects.toThrow('Workspace path contains unsafe characters');
  });

  it('throws when gate.path produces an unsafe cwd for SSH', async () => {
    const gatesWithBadPath = {
      lint: { command: 'pnpm lint', path: 'frontend;rm -rf /' },
    };
    await expect(runQualityGates(gatesWithBadPath, workspacePath, 'pre_push', {
        isRemote: true,
        vmName: 'my-vm',
      })).rejects.toThrow('unsafe characters for SSH');
  });

  it('throws when gate.command contains double quotes (SSH injection prevention)', async () => {
    const gatesWithQuotes = {
      lint: { command: 'echo "hello"' },
    };
    await expect(runQualityGates(gatesWithQuotes, workspacePath, 'pre_push', {
        isRemote: true,
        vmName: 'my-vm',
      })).rejects.toThrow('double quotes which are unsafe in SSH context');
  });

  it('includes gate path subdirectory in SSH command', async () => {
    const gatesWithPath = {
      lint: { command: 'pnpm lint', path: 'frontend' },
    };

    await runQualityGates(gatesWithPath, workspacePath, 'pre_push', {
      isRemote: true,
      vmName: 'my-vm',
    });

    const cmd = execMock.mock.calls[0][0] as string;
    expect(cmd).toContain(`cd ${workspacePath}/frontend &&`);
  });

  it('passes the per-gate command timeout to each execAsync call for SSH', async () => {
    await runQualityGates(DEFAULT_GATES, workspacePath, 'pre_push', {
      isRemote: true,
      vmName: 'my-vm',
    });

    // Must match the per-gate command timeout in validation.ts (PAN-1989: raised to 20m
    // so a near-total-rename changeset whose `vitest --changed` selects ~the whole suite
    // can finish instead of being killed mid-run).
    const PER_GATE_TIMEOUT_MS = 20 * 60 * 1000;
    for (const call of execMock.mock.calls) {
      expect(call[1]).toMatchObject({ timeout: PER_GATE_TIMEOUT_MS });
    }
  });

  it('does not leak dashboard runtime ports into local gate processes', async () => {
    const priorApiPort = process.env.API_PORT;
    const priorPort = process.env.PORT;
    const priorDashboardUrl = process.env.DASHBOARD_URL;
    process.env.API_PORT = '4512';
    process.env.PORT = '4512';
    process.env.DASHBOARD_URL = 'http://localhost:4512';

    try {
      await runQualityGates(DEFAULT_GATES, workspacePath);
    } finally {
      if (priorApiPort === undefined) delete process.env.API_PORT;
      else process.env.API_PORT = priorApiPort;
      if (priorPort === undefined) delete process.env.PORT;
      else process.env.PORT = priorPort;
      if (priorDashboardUrl === undefined) delete process.env.DASHBOARD_URL;
      else process.env.DASHBOARD_URL = priorDashboardUrl;
    }

    for (const call of execMock.mock.calls) {
      expect(call[1]?.env?.API_PORT).toBeUndefined();
      expect(call[1]?.env?.PORT).toBeUndefined();
      expect(call[1]?.env?.DASHBOARD_URL).toBeUndefined();
    }
  });

  it('does not leak the dashboard OVERDECK_* boot state into gate processes (PAN-3902)', async () => {
    vi.stubEnv('OVERDECK_NO_RESUME', '1');
    vi.stubEnv('OVERDECK_TERMINAL_BACKEND', 'herdr');
    vi.stubEnv('OVERDECK_VERIFICATION_WORKER', '1');
    vi.stubEnv('OVERDECK_HOME', '/home/operator/.overdeck');

    try {
      await runQualityGates({
        ...DEFAULT_GATES,
        custom: { command: 'npm run custom', env: { OVERDECK_TERMINAL_BACKEND: 'tmux' } },
      }, workspacePath);
    } finally {
      vi.unstubAllEnvs();
    }

    expect(execMock).toHaveBeenCalledTimes(4);
    for (const call of execMock.mock.calls) {
      const env = call[1]?.env ?? {};
      expect(env.OVERDECK_NO_RESUME).toBeUndefined();
      expect(env.OVERDECK_VERIFICATION_WORKER).toBeUndefined();
      // The host locator stays: a gate command that calls `pan` must find the same home.
      expect(env.OVERDECK_HOME).toBe('/home/operator/.overdeck');
      expect(env.OVERDECK_GATE_ADMITTED).toBe('1');
    }
    // A gate opts a key back in through gate.env; the others never see it.
    const backends = execMock.mock.calls.map(([, opts]) => opts?.env?.OVERDECK_TERMINAL_BACKEND);
    expect(backends).toEqual([undefined, undefined, undefined, 'tmux']);
  });
});

describe('runQualityGates — DEFAULT_GATES fallback behavior', () => {
  beforeEach(() => {
    execMock.mockReset();
    execMock.mockResolvedValue({ stdout: 'ok', stderr: '' });
  });

  it('runs all 3 default gates when all pass', async () => {
    const results = await runQualityGates(DEFAULT_GATES, workspacePath);

    expect(execMock).toHaveBeenCalledTimes(3);
    expect(results).toHaveLength(3);
    expect(results.every(r => r.passed)).toBe(true);
    expect(results.map(r => r.name)).toEqual(['typecheck', 'lint', 'test']);
  });

  it('stops at first failing gate (bail-on-failure)', async () => {
    const typecheckErr = Object.assign(new Error('Type error'), {
      stdout: 'error TS2345: Type mismatch',
      stderr: '',
    });
    execMock.mockRejectedValueOnce(typecheckErr);

    const results = await runQualityGates(DEFAULT_GATES, workspacePath);

    // Only typecheck ran — lint and test were not called
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(1);
    expect(results[0].name).toBe('typecheck');
    expect(results[0].passed).toBe(false);
  });
});

describe('runQualityGates — CPU admission lifecycle', () => {
  beforeEach(() => {
    execMock.mockReset();
    execMock.mockResolvedValue({ stdout: '', stderr: '' });
  });

  it('re-enters admission for each retry and releases every lease', async () => {
    const onAdmissionPhase = vi.fn();
    execMock
      .mockRejectedValueOnce(Object.assign(new Error('flaky'), { stdout: '', stderr: '' }))
      .mockResolvedValueOnce({ stdout: 'ok', stderr: '' });

    const results = await runQualityGates({
      test: { command: 'npm test', retry: 1 },
    }, workspacePath, 'pre_push', { issueId: 'PAN-1', onAdmissionPhase });

    expect(results[0]?.passed).toBe(true);
    expect(admissionMocks.acquire).toHaveBeenCalledTimes(2);
    expect(admissionMocks.release).toHaveBeenCalledTimes(2);
    expect(onAdmissionPhase.mock.calls.map(([state]) => state.phase))
      .toEqual(['queued', 'running', 'queued', 'running']);
  });

  it('gate env carries OVERDECK_GATE_ADMITTED while lease held', async () => {
    await runQualityGates({
      test: { command: 'npm test' },
    }, workspacePath);

    expect(execMock.mock.calls[0]?.[1]?.env?.OVERDECK_GATE_ADMITTED).toBe('1');
    expect(admissionMocks.release).toHaveBeenCalledOnce();
  });

  it('releases admission after a terminal gate failure', async () => {
    execMock.mockRejectedValueOnce(Object.assign(new Error('failed'), { stdout: '', stderr: '' }));

    const results = await runQualityGates({
      test: { command: 'npm test' },
    }, workspacePath);

    expect(results[0]?.passed).toBe(false);
    expect(admissionMocks.release).toHaveBeenCalledOnce();
  });

  it('releases admission when the gate command times out', async () => {
    execMock.mockRejectedValueOnce(Object.assign(new Error('timed out'), {
      code: 'ETIMEDOUT', stdout: '', stderr: '',
    }));

    const results = await runQualityGates({
      test: { command: 'npm test' },
    }, workspacePath);

    expect(results[0]?.passed).toBe(false);
    expect(admissionMocks.release).toHaveBeenCalledOnce();
  });

  it('bypasses admission for HTTP health gates', async () => {
    vi.useFakeTimers();
    execMock.mockResolvedValue({ stdout: '200', stderr: '' });
    const onAdmissionPhase = vi.fn();
    try {
      const resultPromise = runQualityGates({
        health: { type: 'http_health', phase: 'post_push', command: '', url: 'https://example.test', wait: 0.001 },
      }, workspacePath, 'post_push', { onAdmissionPhase });
      await vi.advanceTimersByTimeAsync(1);
      const results = await resultPromise;
      expect(results[0]?.passed).toBe(true);
      expect(admissionMocks.acquire).not.toHaveBeenCalled();
      expect(onAdmissionPhase).toHaveBeenCalledWith(expect.objectContaining({ phase: 'running' }));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('runQualityGates — PAN-666 changed-file scoping placeholders', () => {
  beforeEach(() => {
    execMock.mockReset();
    execMock.mockResolvedValue({ stdout: '', stderr: '' });
  });

  const placeholders = {
    FEATURE_NAME: 'pan-1',
    FEATURE_IDENT: 'pan_1',
    FEATURE_FOLDER: 'feature-pan-1',
    BRANCH_NAME: 'feature/pan-1',
    COMPOSE_PROJECT: 'overdeck-feature-pan-1',
    DOMAIN: 'localhost',
    PROJECT_NAME: 'overdeck',
    PROJECT_PATH: '/tmp/overdeck',
    PROJECTS_DIR: '/tmp',
    WORKSPACE_PATH: workspacePath,
    CHANGED_BASE: 'origin/main',
  };

  it('substitutes {{CHANGED_BASE}} into the gate command before running it', async () => {
    const gates = { test: { command: 'npx vitest run --changed {{CHANGED_BASE}}' } };
    await runQualityGates(gates, workspacePath, 'pre_push', { placeholders });

    const cmd = execMock.mock.calls[0][0] as string;
    expect(cmd).toContain('--changed origin/main');
    expect(cmd).not.toContain('{{CHANGED_BASE}}');
  });

  it('leaves an unset placeholder literal when no placeholders are provided', async () => {
    const gates = { test: { command: 'npx vitest run --changed {{CHANGED_BASE}}' } };
    await runQualityGates(gates, workspacePath);

    const cmd = execMock.mock.calls[0][0] as string;
    // Without a placeholders map there is nothing to substitute — the gate runs
    // verbatim (a project that opts into scoping must run under verification,
    // which always supplies CHANGED_BASE).
    expect(cmd).toContain('{{CHANGED_BASE}}');
  });
});

describe('runQualityGates — PAN-5062 gate.env placeholders', () => {
  beforeEach(() => {
    execMock.mockReset();
    execMock.mockResolvedValue({ stdout: '', stderr: '' });
  });

  const placeholders = {
    FEATURE_NAME: 'pan-1',
    FEATURE_IDENT: 'pan_1',
    FEATURE_FOLDER: 'feature-pan-1',
    BRANCH_NAME: 'feature/pan-1',
    COMPOSE_PROJECT: 'overdeck-feature-pan-1',
    DOMAIN: 'localhost',
    PROJECT_NAME: 'overdeck',
    PROJECT_PATH: '/tmp/overdeck',
    PROJECTS_DIR: '/tmp',
    WORKSPACE_PATH: workspacePath,
    CHANGED_BASE: 'origin/main',
  };

  it('substitutes {{FEATURE_IDENT}} into a host gate\'s env values', async () => {
    const gates = { dbt: { command: 'dbt build', env: { DBT_SCHEMA: 'dev_{{FEATURE_IDENT}}' } } };
    await runQualityGates(gates, workspacePath, 'pre_push', { placeholders });

    const call = execMock.mock.calls[0];
    expect(call[1]?.env?.DBT_SCHEMA).toBe('dev_pan_1');
  });

  it('substitutes {{FEATURE_IDENT}} into a container gate\'s -e flags', async () => {
    const gates = {
      dbt: {
        command: 'dbt build',
        container: true,
        container_name: 'proj-{{FEATURE_FOLDER}}-dbt',
        env: { DBT_SCHEMA: 'dev_{{FEATURE_IDENT}}' },
      },
    };
    await runQualityGates(gates, workspacePath, 'pre_push', { placeholders });

    expect(readinessMocks.ensure).toHaveBeenCalledWith('proj-feature-pan-1-dbt', workspacePath);
    const cmd = execMock.mock.calls[0][0] as string;
    expect(cmd).toContain('-e DBT_SCHEMA="dev_pan_1"');
    expect(cmd).not.toContain('{{');
  });

  it('leaves gate.env literal when no placeholders map is provided', async () => {
    const gates = { dbt: { command: 'dbt build', env: { DBT_SCHEMA: 'dev_{{FEATURE_IDENT}}' } } };
    await runQualityGates(gates, workspacePath);

    const call = execMock.mock.calls[0];
    expect(call[1]?.env?.DBT_SCHEMA).toBe('dev_{{FEATURE_IDENT}}');
  });
});

describe('runQualityGates — PAN-5062 workspaceEnv merge', () => {
  beforeEach(() => {
    execMock.mockReset();
    execMock.mockResolvedValue({ stdout: '', stderr: '' });
  });

  it('lets gate.env override a workspaceEnv key but keeps the rest on a host gate', async () => {
    const gates = { dbt: { command: 'dbt build', env: { DBT_SCHEMA: 'gate' } } };
    await runQualityGates(gates, workspacePath, 'pre_push', {
      workspaceEnv: { DBT_SCHEMA: 'ws', DBT_TARGET: 'dev' },
    });

    const env = execMock.mock.calls[0][1]?.env;
    expect(env?.DBT_SCHEMA).toBe('gate');
    expect(env?.DBT_TARGET).toBe('dev');
  });

  it('preserves a dashboard-runtime-named key set only by workspaceEnv instead of deleting it', async () => {
    const gates = { dbt: { command: 'dbt build' } };
    await runQualityGates(gates, workspacePath, 'pre_push', {
      workspaceEnv: { PORT: '4100' },
    });

    expect(execMock.mock.calls[0][1]?.env?.PORT).toBe('4100');
  });

  it('never passes workspaceEnv to a container gate\'s -e flags', async () => {
    const gates = {
      dbt: { command: 'dbt build', container: true, container_name: 'proj-feature-pan-1-dbt' },
    };
    await runQualityGates(gates, workspacePath, 'pre_push', {
      workspaceEnv: { DBT_TARGET: 'dev' },
    });

    const cmd = execMock.mock.calls[0][0] as string;
    expect(cmd).not.toContain('-e DBT_TARGET');
  });
});

describe('runQualityGates — memory footprint (PAN-5248)', () => {
  const GiB = 1024 ** 3;

  beforeEach(() => {
    execMock.mockReset();
    execMock.mockResolvedValue({ stdout: '', stderr: '' });
  });

  it('records a passing host gate\'s peak before releasing', async () => {
    const order: string[] = [];
    admissionMocks.recordPeak.mockImplementationOnce(async (bytes: number) => { order.push(`recordPeak:${bytes}`); });
    admissionMocks.release.mockImplementationOnce(async () => { order.push('release'); });

    const results = await runQualityGates({ test: { command: 'npm test' } }, workspacePath);

    expect(results[0]?.passed).toBe(true);
    expect(samplerMocks.start).toHaveBeenCalledWith(12345);
    expect(order).toEqual([`recordPeak:${GiB}`, 'release']);
  });

  it('records the peak of a gate that exited non-zero on its own', async () => {
    execMock.mockRejectedValueOnce(Object.assign(new Error('failed'), { code: 1, stdout: '', stderr: '' }));
    await runQualityGates({ test: { command: 'npm test' } }, workspacePath);
    expect(admissionMocks.recordPeak).toHaveBeenCalledWith(GiB);
  });

  it('records nothing for a killed gate', async () => {
    execMock.mockRejectedValueOnce(Object.assign(new Error('killed'), {
      killed: true, signal: 'SIGTERM', code: null, stdout: '', stderr: '',
    }));
    const results = await runQualityGates({ test: { command: 'npm test' } }, workspacePath);
    expect(results[0]?.passed).toBe(false);
    expect(admissionMocks.recordPeak).not.toHaveBeenCalled();
    expect(admissionMocks.release).toHaveBeenCalledOnce();
  });

  it('reserves a container gate fully and never samples it', async () => {
    await runQualityGates({
      dbt: { command: 'dbt build', container: true, container_name: 'proj-feature-pan-1-dbt' },
    }, workspacePath);

    expect(admissionMocks.acquire).toHaveBeenCalledWith(
      expect.objectContaining({ footprintKey: 'gate:dbt:dbt build', fullReservation: true }),
      expect.anything(),
    );
    expect(samplerMocks.start).not.toHaveBeenCalled();
    expect(admissionMocks.recordPeak).not.toHaveBeenCalled();
  });
});
