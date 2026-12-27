/** PAN-7439: the `gh` login is asked once a day, whatever restarts in between. */
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setGitHubBudgetDoor } from '../budget.js';
import { flushLedgerWrites } from '../ledger.js';
import { GH_LOGIN_TTL_MS, ghLogin, ghLoginFile, resetGhLoginForTests } from '../gh-login.js';

let home: string;
let token: string | null;
const exec = vi.fn(async () => ({ stdout: JSON.stringify({ login: 'octo', id: 7, email: 'octo@example.com' }) }));
const ask = () => ghLogin({ caller: 'ui', exec, userToken: async () => token });
/** What a restart leaves: the file. */
const restart = () => resetGhLoginForTests();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  home = mkdtempSync(join(tmpdir(), 'gh-login-'));
  vi.stubEnv('OVERDECK_HOME', home);
  exec.mockClear();
  resetGhLoginForTests();
  token = 'gho_secret_one';
});
afterEach(async () => {
  await flushLedgerWrites();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('ghLogin', () => {
  it('asks once for callers at the same time, and nothing after a restart within 24 hours', async () => {
    expect(await Promise.all([ask(), ask()])).toEqual([{ login: 'octo', id: 7 }, { login: 'octo', id: 7 }]);
    restart();
    vi.setSystemTime(Date.now() + GH_LOGIN_TTL_MS - 1);
    expect(await ask()).toEqual({ login: 'octo', id: 7 });
    expect(exec).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 1);
    await ask();
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('in the first 10 minutes of the server the last known one is good, for a week, but not for another token (PAN-7657)', async () => {
    await ask();
    vi.setSystemTime(Date.now() + 2 * GH_LOGIN_TTL_MS);
    const uptime = vi.spyOn(process, 'uptime').mockReturnValue(9 * 60);
    // A command has no budget, and is always young.
    restart();
    setGitHubBudgetDoor({ enforced: false, enter: () => null, settle: () => undefined });
    try {
      await ask();
      expect(exec).toHaveBeenCalledTimes(1);
      token = 'gho_secret_two';
      await ask();
      expect(exec).toHaveBeenCalledTimes(2);
      vi.setSystemTime(Date.now() + 9 * GH_LOGIN_TTL_MS);
      await ask();
      expect(exec).toHaveBeenCalledTimes(3);
      vi.setSystemTime(Date.now() + 2 * GH_LOGIN_TTL_MS);
      uptime.mockReturnValue(10 * 60);
      await ask();
      expect(exec).toHaveBeenCalledTimes(4);
      vi.setSystemTime(Date.now() + 2 * GH_LOGIN_TTL_MS);
      uptime.mockReturnValue(60);
      setGitHubBudgetDoor(null);
      await ask();
      expect(exec).toHaveBeenCalledTimes(5);
    } finally {
      setGitHubBudgetDoor(null);
      uptime.mockRestore();
    }
  });

  it('a new token asks again, and the file holds no token and nothing but the login', async () => {
    await ask();
    token = 'gho_secret_two';
    await ask();
    expect(exec).toHaveBeenCalledTimes(2);
    const text = readFileSync(ghLoginFile(), 'utf-8');
    expect(Object.keys(JSON.parse(text) as object).sort()).toEqual(['at', 'id', 'key', 'login']);
    expect(text).not.toContain('secret');
    expect(statSync(ghLoginFile()).mode & 0o777).toBe(0o600);
  });

  it('keeps nothing without a login or without an answer', async () => {
    token = null;
    expect(await ask()).toBeNull();
    expect(exec).not.toHaveBeenCalled();
    token = 'gho_secret_one';
    exec.mockRejectedValueOnce(Object.assign(new Error('gh failed'), { stderr: 'error connecting to api.github.com' }));
    await expect(ask()).rejects.toThrow('gh failed');
    expect(await ask()).toEqual({ login: 'octo', id: 7 });
  });
});
