import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FILL_TICKET_TTL_MS, REAUTH_GRACE_MS, REAUTH_LOCK_MS, createReauth, type ReauthDeps } from '../reauth.js';
import type { ProcessResult, RunProcess } from '../run-process.js';

// PAN-6046 (PRD WI-7, D-9, CP-10.3): every verifier run is injected; no test spawns the real
// unix_chkpwd, osascript or PowerShell. Delays run on fake timers. Passwords are built at runtime.

const PASSWORD = ['correct', 'horse'].join('-');

interface Spawn {
  readonly command: string;
  readonly args: readonly string[];
  readonly stdin: string;
}

function harness(
  overrides: Partial<ReauthDeps> = {},
  answer: (spawn: Spawn) => ProcessResult = () => ({ code: 0, stdout: '' }),
) {
  const spawns: Spawn[] = [];
  const run: RunProcess = async (command, args, stdin) => {
    const spawn = { command, args, stdin: stdin.toString('utf8') };
    spawns.push(spawn);
    return answer(spawn);
  };
  const reauth = createReauth({
    platform: 'linux',
    username: () => 'ada',
    exists: async (path) => path === '/usr/sbin/unix_chkpwd',
    run,
    now: () => Date.now(),
    readProcStatus: async () => 'Name:\tnode\nNoNewPrivs:\t0\n',
    ...overrides,
  });
  return { reauth, spawns };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Linux unix_chkpwd verifier', () => {
  it('maps exit 0 to ok, 7 to wrong and anything else to failed', async () => {
    const codes = [0, 7, 9];
    let call = 0;
    const { reauth, spawns } = harness({}, () => ({ code: codes[call++]!, stdout: '' }));
    const input = { password: PASSWORD, credentialKey: 'root', purpose: 'reveal' as const };
    expect(await reauth.verify(input)).toEqual({ ok: true });
    expect(await reauth.verify(input)).toEqual({ ok: false, reason: 'wrong' });
    expect(await reauth.verify(input)).toEqual({ ok: false, reason: 'failed' });
    expect(spawns[0]).toEqual({ command: '/usr/sbin/unix_chkpwd', args: ['ada', 'nonull'], stdin: `${PASSWORD}\0` });
  });

  it('does not count a verifier failure toward the lock', async () => {
    const { reauth, spawns } = harness({}, () => ({ code: 9, stdout: '' }));
    for (let i = 0; i < 8; i += 1) {
      expect(await reauth.verify({ password: PASSWORD, credentialKey: 'root', purpose: 'reveal' })).toEqual({
        ok: false,
        reason: 'failed',
      });
    }
    expect(spawns).toHaveLength(8);
  });

  it('locks for 60 s after five wrong passwords within 5 minutes, without spawning', async () => {
    const { reauth, spawns } = harness({}, () => ({ code: 7, stdout: '' }));
    const input = { password: PASSWORD, credentialKey: 'root', purpose: 'reveal' as const };
    for (let i = 0; i < 5; i += 1) {
      expect(await reauth.verify(input)).toEqual({ ok: false, reason: 'wrong' });
      await vi.advanceTimersByTimeAsync(10_000);
    }
    const before = spawns.length;
    const locked = await reauth.verify(input);
    expect(locked).toMatchObject({ ok: false, reason: 'locked' });
    expect(spawns).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(REAUTH_LOCK_MS);
    expect(await reauth.verify(input)).toEqual({ ok: false, reason: 'wrong' });
    expect(spawns).toHaveLength(before + 1);
  });

  it('counts parallel wrong passwords one at a time, so a burst spawns the verifier only five times', async () => {
    const { reauth, spawns } = harness({}, () => ({ code: 7, stdout: '' }));
    const input = { password: PASSWORD, credentialKey: 'root', purpose: 'reveal' as const };
    const answers = await Promise.all(Array.from({ length: 50 }, () => reauth.verify(input)));
    expect(spawns).toHaveLength(5);
    expect(answers.filter((answer) => answer.ok === false && answer.reason === 'wrong')).toHaveLength(5);
    expect(answers.filter((answer) => answer.ok === false && answer.reason === 'locked')).toHaveLength(45);
  });

  it('answers retryAfterSeconds 60 right after the fifth wrong password', async () => {
    const { reauth } = harness({}, () => ({ code: 7, stdout: '' }));
    const input = { password: PASSWORD, credentialKey: 'root', purpose: 'reveal' as const };
    for (let i = 0; i < 5; i += 1) await reauth.verify(input);
    expect(await reauth.verify(input)).toEqual({ ok: false, reason: 'locked', retryAfterSeconds: 60 });
  });

  it('forgets wrong passwords older than 5 minutes', async () => {
    const { reauth } = harness({}, () => ({ code: 7, stdout: '' }));
    const input = { password: PASSWORD, credentialKey: 'root', purpose: 'reveal' as const };
    for (let i = 0; i < 4; i += 1) await reauth.verify(input);
    await vi.advanceTimersByTimeAsync(300_001);
    expect(await reauth.verify(input)).toEqual({ ok: false, reason: 'wrong' });
    expect(await reauth.verify(input)).toEqual({ ok: false, reason: 'wrong' });
  });

  it('answers wrong for an empty password without spawning', async () => {
    const { reauth, spawns } = harness();
    expect(await reauth.verify({ password: '', credentialKey: 'root', purpose: 'reveal' })).toEqual({
      ok: false,
      reason: 'wrong',
    });
    expect(spawns).toEqual([]);
  });
});

describe('grace and fill tickets', () => {
  it('keeps grace for 5 minutes for the same credential only', async () => {
    const { reauth } = harness();
    expect(reauth.hasGrace('root')).toBe(false);
    await reauth.verify({ password: PASSWORD, credentialKey: 'root', purpose: 'reveal' });
    expect(reauth.hasGrace('root')).toBe(true);
    expect(reauth.hasGrace('device:d1')).toBe(false);
    await vi.advanceTimersByTimeAsync(REAUTH_GRACE_MS - 1);
    expect(reauth.hasGrace('root')).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(reauth.hasGrace('root')).toBe(false);
  });

  it('sets grace from a fill success too', async () => {
    const { reauth } = harness();
    await reauth.verify({ password: PASSWORD, credentialKey: 'device:d1', purpose: 'fill', tabId: 't1' });
    expect(reauth.hasGrace('device:d1')).toBe(true);
  });

  it('returns a single-use fill ticket bound to its tab', async () => {
    const { reauth } = harness();
    const result = await reauth.verify({ password: PASSWORD, credentialKey: 'root', purpose: 'fill', tabId: 't1' });
    const ticket = result.ok ? result.fillTicket : undefined;
    expect(ticket).toMatch(/^[0-9a-f-]{36}$/);
    expect(reauth.takeFillTicket(ticket, 't1')).toBe(true);
    expect(reauth.takeFillTicket(ticket, 't1')).toBe(false);

    const other = await reauth.verify({ password: PASSWORD, credentialKey: 'root', purpose: 'fill', tabId: 't1' });
    expect(reauth.takeFillTicket(other.ok ? other.fillTicket : undefined, 't2')).toBe(false);
    expect(reauth.takeFillTicket(undefined, 't1')).toBe(false);
  });

  it('expires a fill ticket after 60 s and gives none for a reveal', async () => {
    const { reauth } = harness();
    const result = await reauth.verify({ password: PASSWORD, credentialKey: 'root', purpose: 'fill', tabId: 't1' });
    await vi.advanceTimersByTimeAsync(FILL_TICKET_TTL_MS);
    expect(reauth.takeFillTicket(result.ok ? result.fillTicket : undefined, 't1')).toBe(false);
    expect(await reauth.verify({ password: PASSWORD, credentialKey: 'root', purpose: 'reveal' })).toEqual({ ok: true });
  });
});

describe('method and other platforms', () => {
  it('is unavailable with no verifier binary, or on Linux under NoNewPrivs: 1', async () => {
    expect(await harness({ exists: async () => false }).reauth.method()).toBe('unavailable');
    expect(await harness({ readProcStatus: async () => 'NoNewPrivs:\t1\n' }).reauth.method()).toBe('unavailable');
    expect(await harness().reauth.method()).toBe('system-password');
    expect(await harness({ platform: 'aix' }).reauth.method()).toBe('unavailable');
    const { reauth } = harness({ exists: async () => false });
    expect(await reauth.verify({ password: PASSWORD, credentialKey: 'root', purpose: 'reveal' })).toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('finds unix_chkpwd at the NixOS wrapper path', async () => {
    const { reauth, spawns } = harness({ exists: async (path) => path === '/run/wrappers/bin/unix_chkpwd' });
    await reauth.verify({ password: PASSWORD, credentialKey: 'root', purpose: 'reveal' });
    expect(spawns[0]?.command).toBe('/run/wrappers/bin/unix_chkpwd');
  });

  it('macOS sends the OpenDirectory script on stdin and reads ok or no', async () => {
    const answers = ['ok\n', 'no\n', 'garbage'];
    let call = 0;
    const { reauth, spawns } = harness(
      { platform: 'darwin', exists: async (path) => path === '/usr/bin/osascript' },
      () => ({ code: 0, stdout: answers[call++]! }),
    );
    const input = { password: PASSWORD, credentialKey: 'root', purpose: 'reveal' as const };
    expect(await reauth.verify(input)).toEqual({ ok: true });
    expect(await reauth.verify(input)).toEqual({ ok: false, reason: 'wrong' });
    expect(await reauth.verify(input)).toEqual({ ok: false, reason: 'failed' });
    expect(spawns[0]!.args).toEqual(['-l', 'JavaScript', '-']);
    expect(spawns[0]!.stdin).toContain('verifyPasswordError');
  });

  it('Windows sends the password base64 on stdin and reads ok or no', async () => {
    const { reauth, spawns } = harness(
      { platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, exists: async () => true },
      () => ({ code: 0, stdout: 'ok' }),
    );
    expect(await reauth.verify({ password: PASSWORD, credentialKey: 'root', purpose: 'reveal' })).toEqual({ ok: true });
    expect(spawns[0]!.command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(spawns[0]!.stdin).toBe(Buffer.from(PASSWORD).toString('base64'));
  });

  it('never puts the password in any spawned argument', async () => {
    for (const overrides of [
      {},
      { platform: 'darwin' as const, exists: async () => true },
      { platform: 'win32' as const, env: { SystemRoot: 'C:\\Windows' }, exists: async () => true },
    ]) {
      const { reauth, spawns } = harness(overrides);
      await reauth.verify({ password: PASSWORD, credentialKey: 'root', purpose: 'reveal' });
      expect(spawns).toHaveLength(1);
      for (const spawn of spawns) {
        expect(spawn.args.some((arg) => arg.includes(PASSWORD))).toBe(false);
        expect(spawn.args.some((arg) => arg.includes(Buffer.from(PASSWORD).toString('base64')))).toBe(false);
      }
    }
  });
});
