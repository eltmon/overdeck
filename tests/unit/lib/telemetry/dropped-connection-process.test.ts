/** PAN-7249: the exception handlers in a real process: a dropped connection is survived, broken stdio is not. */
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const fixture = join(import.meta.dirname, '../../../fixtures/dropped-connection-child.ts');

async function runChild(mode: 'stdout' | 'stderr' | 'direct' | 'child' | 'reset'): Promise<{ code: number | null; log: string; stderr: string }> {
  const home = await mkdtemp(join(tmpdir(), 'pan-7249-child-'));
  const logPath = join(home, 'dashboard.log');
  let stderr = '';
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', fixture, mode, logPath], {
        env: { ...process.env, OVERDECK_HOME: home, OVERDECK_TELEMETRY: '0' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      child.once('error', reject);
      child.once('close', resolve);
      child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      child.once('message', () => {
        const readers = mode === 'reset' || mode === 'child' ? [] : [child.stdout!, child.stderr!];
        child.stdout!.resume();
        child.stderr!.resume();
        void Promise.all(readers.map((reader) => new Promise<void>((done) => { reader.once('close', () => done()); reader.destroy(); })))
          .then(() => child.send('go'));
      });
    });
    return { code, log: await readFile(logPath, 'utf8'), stderr };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

describe('the exception handlers in a real process (PAN-7249)', () => {
  it('goes on after a dropped connection that nothing handled, and logs it', async () => {
    const { code, log } = await runChild('reset');
    expect(code).toBe(0);
    expect(log.match(/\[connection-net\]/g)).toHaveLength(1);
    expect(log).toContain('ECONNRESET');
  }, 20_000);

  it.each(['stdout', 'stderr', 'direct'] as const)('ends with code 1 when the readers of its output are gone (%s), without a flood in the log', async (mode) => {
    const { code, log } = await runChild(mode);
    expect(code).toBe(1);
    expect(log).not.toContain('[connection-net]');
    expect(log.length).toBeLessThan(5_000);
  }, 20_000);

  it('ends with code 1 when a write to a child process fails, as before', async () => {
    const { code, log, stderr } = await runChild('child');
    expect(code).toBe(1);
    expect(stderr).toContain('write EPIPE');
    expect(stderr).not.toContain('[connection-net]');
    expect(log).not.toContain('[connection-net]');
  }, 20_000);
});
