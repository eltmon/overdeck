/** PAN-7253: a read through the helper gives what `execFile` gives, and is never lost with the helper. Real processes. */
import { execFile } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../tests/helpers/eventually.js';
import { execFileOnce, execFileRead, HELPER_START_CHANNEL, SpawnHelperLostError, spawnHelperPid, startSpawnHelper, stopSpawnHelper, type ReadOptions } from '../client.js';

const direct = promisify(execFile);
let dir: string;
let direct_starts: number;
const countStart = (): void => { direct_starts += 1; };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-7253-'));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  startSpawnHelper();
  direct_starts = 0;
  subscribe('child_process', countStart);
});
afterEach(() => {
  unsubscribe('child_process', countStart);
  stopSpawnHelper();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** Everything a caller can see of the outcome. */
async function outcome(run: () => Promise<{ stdout: unknown; stderr: unknown }>): Promise<unknown> {
  try {
    const { stdout, stderr } = await run();
    return { stdout, stderr };
  } catch (error) {
    const seen = error as Error & Record<string, unknown>;
    return { type: seen.constructor.name, name: seen.name, message: seen.message, ...seen };
  }
}
const sh = (script: string): [string, string[]] => ['sh', ['-c', script]];

describe.each([['execFileRead', execFileRead], ['execFileOnce', execFileOnce]])('%s', (_function, execFileRead) => {
  it.each<[string, [string, string[]], ReadOptions]>([
    ['both outputs', sh('printf "ä\\n"; printf warning >&2'), {}],
    ['no output', ['true', []], {}],
    ['exit code 1 with output', sh('echo partial; echo reason >&2; exit 1'), {}],
    ['exit code 128', sh('exit 128'), {}],
    ['a program that does not exist', ['no-such-program', ['a', 'b']], {}],
    ['a folder that does not exist', ['true', []], { cwd: '/no/such/folder' }],
    ['a program that ends itself by a signal', sh('kill -TERM $$'), {}],
    ['the time limit', ['sleep', ['30']], { timeout: 100 }],
    ['the time limit with SIGKILL', ['sleep', ['30']], { timeout: 100, killSignal: 'SIGKILL' }],
    ['too much output', sh('head -c 5000 /dev/zero | tr "\\0" x'), { maxBuffer: 1_000 }],
    ['an environment of its own', sh('echo "$A|$HOME"'), { env: { A: 'x y', PATH: process.env.PATH } }],
    ['a folder of its own', ['pwd', []], { cwd: '/' }],
    ['a large output', sh('head -c 3000000 /dev/zero | tr "\\0" x'), { maxBuffer: 4_000_000 }],
  ])('gives what execFile gives: %s', async (_name, [file, args], options) => {
    const expected = await outcome(() => direct(file, args, { ...options, encoding: 'utf8' }));
    direct_starts = 0;
    expect(await outcome(() => execFileRead(file, args, options))).toEqual(expected);
    expect(direct_starts).toBe(0);
  });

  it.each<[string, [string, string[]], string]>([
    ['a program that reads it all', ['cat', []], 'ä line\n'.repeat(120_000)],
    ['empty', ['cat', []], ''],
    ['a program that ends before it read anything', ['true', []], 'x'.repeat(1_000_000)],
    ['a program that fails before it read anything', sh('exit 3'), 'x'.repeat(1_000_000)],
    ['a program that does not exist', ['no-such-program', []], 'x'],
  ])('passes input on, with a helper and without: %s', async (_name, [file, args], input) => {
    const viaHelper = await outcome(() => execFileRead(file, args, { input, maxBuffer: 4_000_000 }));
    expect(direct_starts).toBe(0);
    const pid = spawnHelperPid();
    expect(pid).not.toBeNull();
    if (file === 'cat') expect(viaHelper).toEqual({ stdout: input, stderr: '' });
    expect((await execFileRead('echo', ['still here'])).stdout).toBe('still here\n');
    expect(spawnHelperPid()).toBe(pid);

    stopSpawnHelper();
    expect(await outcome(() => execFileRead(file, args, { input, maxBuffer: 4_000_000 }))).toEqual(viaHelper);
    expect(direct_starts).toBe(1);
  });

  it('keeps many answers apart', async () => {
    const answers = await Promise.all(Array.from({ length: 40 }, (_, i) => execFileRead('sh', ['-c', `sleep 0.0${i % 5}; echo ${i}`])));
    expect(answers.map(({ stdout }) => stdout)).toEqual(Array.from({ length: 40 }, (_, i) => `${i}\n`));
  });

  it("passes the server's environment as it is now", async () => {
    vi.stubEnv('PAN_7253_LATE', 'set after the helper started');
    expect((await execFileRead('sh', ['-c', 'echo "$PAN_7253_LATE"'])).stdout).toBe('set after the helper started\n');
  });

  it('kills a program that ignores its time limit', async () => {
    await expect(execFileRead('sh', ['-c', 'trap "" TERM; while :; do sleep 0.05; done'], { timeout: 50, killAfterMs: 300 }))
      .rejects.toMatchObject({ signal: 'SIGKILL' });
  });

  it('kills only the program when one without killAfterMs ignores its time limit', async () => {
    const pid = spawnHelperPid();
    await expect(execFileRead('sh', ['-c', 'trap "" TERM; while :; do sleep 0.05; done'], { timeout: 50 })).rejects.toMatchObject({ signal: 'SIGKILL' });
    expect(spawnHelperPid()).toBe(pid);
  });

  it('starts a program itself for an option the helper does not take', async () => {
    await execFileRead('true', [], { windowsHide: true });
    expect(direct_starts).toBe(1);
  });

  it('publishes each start with the caller on the stack', async () => {
    const seen: Array<{ file: string; stack: string }> = [];
    const listener = (message: unknown): void => { seen.push({ file: (message as { file: string }).file, stack: new Error().stack ?? '' }); };
    subscribe(HELPER_START_CHANNEL, listener);
    try {
      await (async function namedCaller() { await execFileRead('true', []); })();
    } finally {
      unsubscribe(HELPER_START_CHANNEL, listener);
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]!.file).toBe('true');
    expect(seen[0]!.stack).toContain('namedCaller');
  });
});

describe('the helper process', () => {
  it('is replaced when it dies, and what it was running is asked again', async () => {
    const first = spawnHelperPid()!;
    const answer = execFileRead('sh', ['-c', `echo run >> "$0"; sleep 0.2; echo done`, join(dir, 'runs')]);
    await eventually(() => expect(existsSync(join(dir, 'runs'))).toBe(true));
    process.kill(first, 'SIGKILL');
    expect((await answer).stdout).toBe('done\n');
    expect(spawnHelperPid()).toBeNull();
    expect((await execFileRead('echo', ['meanwhile'])).stdout).toBe('meanwhile\n');
    await eventually(() => expect(spawnHelperPid()).not.toBeNull());
    direct_starts = 0;
    expect((await execFileRead('echo', ['again'])).stdout).toBe('again\n');
    expect(direct_starts).toBe(0);
  });

  it('never starts a program of execFileOnce twice', async () => {
    const runs = join(dir, 'runs');
    const answer = execFileOnce('sh', ['-c', 'echo run >> "$0"; sleep 0.2; echo done', runs]);
    await eventually(() => expect(existsSync(runs)).toBe(true));
    process.kill(spawnHelperPid()!, 'SIGKILL');
    await expect(answer).rejects.toBeInstanceOf(SpawnHelperLostError);
    // Until there is a new helper, the next one starts directly.
    direct_starts = 0;
    expect((await execFileOnce('echo', ['next'])).stdout).toBe('next\n');
    expect([direct_starts, readFileSync(runs, 'utf8')]).toEqual([1, 'run\n']);
  });

  it('is given up when it does not answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      process.kill(spawnHelperPid()!, 'SIGSTOP');
      const answer = execFileRead('echo', ['asked again'], { timeout: 1_000 });
      await vi.advanceTimersByTimeAsync(8_000);
      expect((await answer).stdout).toBe('asked again\n');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends its programs and itself when the server goes away', async () => {
    const file = join(dir, 'pid');
    const pid = spawnHelperPid()!;
    const answer = execFileRead('sh', ['-c', 'echo $$ > "$0"; exec sleep 30', file]).catch(() => undefined);
    await eventually(() => expect(readFileSync(file, 'utf8')).toMatch(/^\d+\n$/));
    const alive = (id: number): boolean => { try { process.kill(id, 0); return true; } catch { return false; } };
    const running = Number(readFileSync(file, 'utf8'));
    writeFileSync(file, '');
    stopSpawnHelper();
    await eventually(() => expect([alive(pid), alive(running)]).toEqual([false, false]));
    // The read itself was asked again directly; end that one too.
    await eventually(() => expect(readFileSync(file, 'utf8')).toMatch(/^\d+\n$/));
    process.kill(Number(readFileSync(file, 'utf8')), 'SIGKILL');
    await answer;
  });

  it('is not there unless started: the read is a plain execFile', async () => {
    stopSpawnHelper();
    direct_starts = 0;
    expect((await execFileRead('echo', ['x'])).stdout).toBe('x\n');
    expect(direct_starts).toBe(1);
  });
});
