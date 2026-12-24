/** PAN-7249: the exception handlers in a real process: a dropped connection is survived, broken stdio is not. */
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const fixture = join(import.meta.dirname, '../../../fixtures/dropped-connection-child.ts');

async function runChild(mode: 'stdout' | 'stderr' | 'direct' | 'child' | 'bug' | 'reset'): Promise<{ code: number | null; log: string; stderr: string; crash: Record<string, unknown> | null }> {
  const home = await mkdtemp(join(tmpdir(), 'pan-7249-child-'));
  const logPath = join(home, 'logs', 'dashboard.log');
  let stderr = '';
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', fixture, mode], {
        env: { ...process.env, OVERDECK_HOME: home, OVERDECK_TELEMETRY: '0' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      child.once('error', reject);
      child.once('close', resolve);
      child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      child.once('message', () => {
        const readers = mode === 'reset' || mode === 'child' || mode === 'bug' ? [] : [child.stdout!, child.stderr!];
        child.stdout!.resume();
        child.stderr!.resume();
        void Promise.all(readers.map((reader) => new Promise<void>((done) => { reader.once('close', () => done()); reader.destroy(); })))
          .then(() => child.send('go'));
      });
    });
    const crash = await readFile(join(home, 'last-crash.json'), 'utf8').then((text) => JSON.parse(text) as Record<string, unknown>, () => null);
    return { code, log: await readFile(logPath, 'utf8'), stderr, crash };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

describe('the exception handlers in a real process (PAN-7249)', () => {
  it('goes on after a dropped connection that nothing handled, and logs it', async () => {
    const { code, log, crash } = await runChild('reset');
    expect(code).toBe(0);
    expect(crash).toBeNull();
    expect(log.match(/\[connection-net\]/g)).toHaveLength(1);
    expect(log).toContain('ECONNRESET');
  }, 20_000);

  it.each(['stdout', 'stderr', 'direct'] as const)('ends with code 1 when the readers of its output are gone (%s), without a flood in the log', async (mode) => {
    const { code, log, crash } = await runChild(mode);
    expect(code).toBe(1);
    expect(log).toContain('write EPIPE');
    expect(crash).toBeNull(); // the reader left; the dashboard did not crash
    expect(log).not.toContain('[connection-net]');
    expect(log.length).toBeLessThan(5_000);
  }, 20_000);

  it('ends with code 1 on any other error, with time, version, cause and stack in the log and the crash record', async () => {
    const { code, log, crash } = await runChild('bug');
    expect(code).toBe(1);
    expect(log).toMatch(/\[crash\] \d{4}-\d\d-\d\dT\S+Z uncaught_exception ended Overdeck \d+\.\d+\.\d+/);
    expect(log.match(/TypeError: x is not a function/g)).toHaveLength(1);
    expect(log).toContain('dropped-connection-child.ts');
    expect(crash).toMatchObject({ cause: 'uncaught_exception', message: 'TypeError: x is not a function', version: expect.stringMatching(/^\d+\./), detail: expect.stringContaining('dropped-connection-child.ts') });
  }, 20_000);

  it('ends with code 1 when a write to a child process fails, as before', async () => {
    const { code, log, stderr, crash } = await runChild('child');
    expect(code).toBe(1);
    expect(crash).toMatchObject({ message: 'Error: write EPIPE' });
    expect(stderr).toContain('write EPIPE');
    expect(stderr).not.toContain('[connection-net]');
    expect(log).not.toContain('[connection-net]');
  }, 20_000);
});
