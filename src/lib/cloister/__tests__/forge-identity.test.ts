/**
 * Opt-in strictness in `forge-identity` (PAN-6694 WI-2/WI-3, landed with
 * PAN-6710): `defaultOverdeckLogins({ requireComplete: true })` and
 * `withAuthorKinds(…, { strict: true })` report an identity outage instead of
 * an untrusted author. The defaults keep their fallbacks. No test runs `gh`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
vi.mock('../../github-app.js', () => ({ resolveAppBotLogin: vi.fn() }));

import { execFile } from 'node:child_process';
import { resolveAppBotLogin } from '../../github-app.js';

type ExecCallback = (error: Error | null, result?: { stdout: string; stderr: string }) => void;

const execFileMock = vi.mocked(execFile) as unknown as { mockImplementation: (fn: (...args: unknown[]) => void) => void };
const botLoginMock = vi.mocked(resolveAppBotLogin);

function userRead(ok: boolean): void {
  execFileMock.mockImplementation((...args: unknown[]) => {
    const cb = args[args.length - 1] as ExecCallback;
    const isToken = (args[1] as string[])[0] === 'auth';
    if (ok) cb(null, { stdout: isToken ? 'gho_test\n' : JSON.stringify({ login: 'eltmon', id: 1 }), stderr: '' });
    else cb(new Error('gh: not logged in'));
  });
}

// A complete answer is cached for the process, so each case loads a fresh module.
async function freshIdentity() {
  vi.resetModules();
  return import('../forge-identity.js');
}

let home: string;
beforeEach(() => {
  botLoginMock.mockReset();
  home = mkdtempSync(join(tmpdir(), 'forge-identity-'));
  vi.stubEnv('OVERDECK_HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('defaultOverdeckLogins', () => {
  it('returns the partial list when the App bot login cannot be read', async () => {
    userRead(true);
    botLoginMock.mockRejectedValue(new Error('slug unreadable'));
    const { defaultOverdeckLogins } = await freshIdentity();
    await expect(defaultOverdeckLogins()).resolves.toEqual(['eltmon']);
  });

  it('with requireComplete throws OverdeckLoginsIncompleteError naming the bot when the App bot login cannot be read', async () => {
    userRead(true);
    botLoginMock.mockRejectedValue(new Error('slug unreadable'));
    const { defaultOverdeckLogins, OverdeckLoginsIncompleteError } = await freshIdentity();
    const error = await defaultOverdeckLogins({ requireComplete: true }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(OverdeckLoginsIncompleteError);
    expect(error).toMatchObject({ missing: ['bot'], logins: ['eltmon'] });
  });

  it('with requireComplete names the user when gh api user fails', async () => {
    userRead(false);
    botLoginMock.mockResolvedValue('overdeck-agent[bot]');
    const { defaultOverdeckLogins, OverdeckLoginsIncompleteError } = await freshIdentity();
    const error = await defaultOverdeckLogins({ requireComplete: true }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(OverdeckLoginsIncompleteError);
    expect(error).toMatchObject({ missing: ['user'], logins: ['overdeck-agent[bot]'] });
  });

  it('with requireComplete returns both logins when both reads succeed', async () => {
    userRead(true);
    botLoginMock.mockResolvedValue('overdeck-agent[bot]');
    const { defaultOverdeckLogins } = await freshIdentity();
    await expect(defaultOverdeckLogins({ requireComplete: true })).resolves.toEqual(['eltmon', 'overdeck-agent[bot]']);
  });
});

describe('withAuthorKinds', () => {
  const items = [{ id: 'IC_1', author: { login: 'overdeck-agent' } }];
  const failing = vi.fn(async () => { throw new Error('graphql 502'); });

  beforeEach(() => { failing.mockClear(); });

  it('leaves authors untyped when the read fails', async () => {
    const { withAuthorKinds } = await import('../forge-identity.js');
    await expect(withAuthorKinds(items, () => true, failing)).resolves.toEqual(items);
  });

  it('with strict rethrows a failed read', async () => {
    const { withAuthorKinds } = await import('../forge-identity.js');
    await expect(withAuthorKinds(items, () => true, failing, { strict: true })).rejects.toThrow('graphql 502');
  });

  it('with strict makes no read when no item needs a kind', async () => {
    const { withAuthorKinds } = await import('../forge-identity.js');
    await expect(withAuthorKinds(items, () => false, failing, { strict: true })).resolves.toEqual(items);
    expect(failing).not.toHaveBeenCalled();
  });
});
