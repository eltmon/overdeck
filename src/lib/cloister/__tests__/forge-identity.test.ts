/**
 * `defaultOverdeckLogins` resolves the authenticated `gh` user and the GitHub
 * App's bot login; a read missing either is not cached, and with
 * `requireComplete: true` it throws `OverdeckLoginsIncompleteError` naming
 * what is missing instead of silently returning a partial list (PAN-6694).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withAuthorKinds } from '../forge-identity.js';

const childProcess = vi.hoisted(() => ({
  execFile: vi.fn(),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: childProcess.execFile };
});

const githubApp = vi.hoisted(() => ({
  resolveAppBotLogin: vi.fn(),
}));
vi.mock('../../github-app.js', () => githubApp);

// NOTE: the module promisifies the mocked `execFile`, and a bare vi.fn() has
// no custom-promisify hook, so the promisified mock resolves with the single
// callback value — pass a `{ stdout }` object to match the destructuring.
type ExecFileCallback = (err: Error | null, out?: unknown) => void;
function mockGhUser(login: string | null): void {
  childProcess.execFile.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
    if (login === null) cb(new Error('gh: not authenticated'));
    else cb(null, { stdout: `${login}\n` });
  });
}

beforeEach(() => {
  vi.resetModules();
  childProcess.execFile.mockReset();
  githubApp.resolveAppBotLogin.mockReset();
});

describe('defaultOverdeckLogins', () => {
  it('resolves the gh user alone when no options are given and the App bot read fails', async () => {
    mockGhUser('eltmon');
    githubApp.resolveAppBotLogin.mockRejectedValue(new Error('App not configured'));
    const { defaultOverdeckLogins } = await import('../forge-identity.js');
    await expect(defaultOverdeckLogins()).resolves.toEqual(['eltmon']);
  });

  it('rejects with missing ["bot"] when requireComplete is set and the App bot read fails', async () => {
    mockGhUser('eltmon');
    githubApp.resolveAppBotLogin.mockRejectedValue(new Error('App not configured'));
    const { defaultOverdeckLogins, OverdeckLoginsIncompleteError } = await import('../forge-identity.js');
    await expect(defaultOverdeckLogins({ requireComplete: true })).rejects.toMatchObject({
      constructor: OverdeckLoginsIncompleteError,
      logins: ['eltmon'],
      missing: ['bot'],
    });
  });

  it('rejects with missing ["user"] when requireComplete is set and the gh user read fails', async () => {
    mockGhUser(null);
    githubApp.resolveAppBotLogin.mockResolvedValue('overdeck-agent[bot]');
    const { defaultOverdeckLogins, OverdeckLoginsIncompleteError } = await import('../forge-identity.js');
    await expect(defaultOverdeckLogins({ requireComplete: true })).rejects.toMatchObject({
      constructor: OverdeckLoginsIncompleteError,
      logins: ['overdeck-agent[bot]'],
      missing: ['user'],
    });
  });

  it('resolves both identities when requireComplete is set and both reads succeed', async () => {
    mockGhUser('eltmon');
    githubApp.resolveAppBotLogin.mockResolvedValue('overdeck-agent[bot]');
    const { defaultOverdeckLogins } = await import('../forge-identity.js');
    await expect(defaultOverdeckLogins({ requireComplete: true })).resolves.toEqual(['eltmon', 'overdeck-agent[bot]']);
  });
});

describe('withAuthorKinds', () => {
  const item = { id: 'node1', author: { login: 'someone' } };

  it('resolves the input items unchanged when readAuthorKinds rejects and strict is not set', async () => {
    const readAuthorKinds = vi.fn().mockRejectedValue(new Error('graphql 502'));
    await expect(withAuthorKinds([item], () => true, readAuthorKinds)).resolves.toEqual([item]);
  });

  it('rejects with the read failure when strict is set', async () => {
    const readAuthorKinds = vi.fn().mockRejectedValue(new Error('graphql 502'));
    await expect(withAuthorKinds([item], () => true, readAuthorKinds, { strict: true })).rejects.toThrow('graphql 502');
  });

  it('resolves the items without calling readAuthorKinds when strict is set but nothing needs typing', async () => {
    const readAuthorKinds = vi.fn();
    await expect(withAuthorKinds([item], () => false, readAuthorKinds, { strict: true })).resolves.toEqual([item]);
    expect(readAuthorKinds).not.toHaveBeenCalled();
  });
});
