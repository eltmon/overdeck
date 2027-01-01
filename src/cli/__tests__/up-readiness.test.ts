import { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { reportDashboardStart, type StartingServer } from '../up-readiness.js';

const identity = { repoRoot: '/repo', mode: 'primary' as const };
const running: StartingServer = { pid: 7001, exitCode: null, signalCode: null };

let lines: string[] = [];

beforeEach(() => {
  lines = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => { lines.push(line); });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A health endpoint that answers as `running` from `answersAt` on. */
function stubHealth(answersAt: number): void {
  vi.stubGlobal('fetch', vi.fn(async () => {
    if (Date.now() < answersAt) throw new Error('connect ECONNREFUSED');
    return { ok: true, status: 200, json: async () => ({ ...identity, pid: running.pid }) };
  }));
}

function start(server: StartingServer, background = true): Promise<string | null> {
  return reportDashboardStart({
    traefikEnabled: false,
    traefikDomain: 'overdeck.localhost',
    dashboardPort: 3010,
    dashboardApiPort: 43991,
    expectedIdentity: identity,
    server,
    background,
  });
}

const output = (): string => lines.join('\n');

describe('reportDashboardStart', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(0);
  });

  it('a server that answers after 20 s', async () => {
    stubHealth(20_000);
    const result = start(running);

    await vi.advanceTimersByTimeAsync(21_000);

    await expect(result).resolves.toBe('http://localhost:3010');
    expect(lines.filter((line) => line.includes('Still starting'))).toHaveLength(1);
    expect(output()).toContain('✓ Dashboard started in background and passed /api/health after 20 s');
    expect(output()).not.toContain('⚠');
  });

  it('a server that answers after 20 s, in the foreground', async () => {
    stubHealth(20_000);
    const result = start(running, false);

    await vi.advanceTimersByTimeAsync(21_000);

    await expect(result).resolves.toBe('http://localhost:3010');
    expect(output()).toContain('✓ Dashboard is ready after 20 s');
    expect(output()).toContain('Press Ctrl+C to stop');
  });

  it('a server that answers at once', async () => {
    stubHealth(0);

    await expect(start(running)).resolves.toBe('http://localhost:3010');

    expect(output()).toContain('✓ Dashboard started in background and passed /api/health');
    expect(output()).not.toContain('Still starting');
    expect(output()).not.toContain('/api/health after');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a server that ends at once', async () => {
    stubHealth(Number.POSITIVE_INFINITY);
    const server = { pid: 7001, exitCode: null as number | null, signalCode: null };
    const result = start(server, false);
    server.exitCode = 1;

    await vi.advanceTimersByTimeAsync(250);

    await expect(result).resolves.toBeNull();
    expect(output()).toContain('Overdeck stopped while it was starting (exit code 1)');
    expect(output()).toContain('pan doctor');
    expect(output()).toContain('dashboard.log');
    expect(output()).not.toContain('Frontend:');
    expect(output()).not.toContain('Press Ctrl+C');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a server that never answers', async () => {
    stubHealth(Number.POSITIVE_INFINITY);
    const result = start(running);

    await vi.advanceTimersByTimeAsync(89_000);
    expect(output()).not.toContain('⚠');
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(result).resolves.toBeNull();
    expect(output()).toContain('Overdeck did not answer within 90 seconds. It is still starting.');
    expect(output()).toContain('then open http://localhost:43991.');
    expect(output()).not.toContain('pan restart');
    expect(output()).not.toContain('pan down');
  });
});

describe('reportDashboardStart with a real process', () => {
  it('a real process that ends', async () => {
    stubHealth(Number.POSITIVE_INFINITY);
    const child = spawn(process.execPath, ['-e', 'process.exit(3)'], { stdio: 'ignore' });
    child.unref();

    await expect(start(child)).resolves.toBeNull();

    expect(output()).toContain('exit code 3');
  });
});
