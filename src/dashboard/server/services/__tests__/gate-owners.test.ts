import { Effect } from 'effect';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { readAccount, ghLogin } = vi.hoisted(() => ({ readAccount: vi.fn(), ghLogin: vi.fn() }));
vi.mock('../../../../lib/account/store.js', () => ({ readAccount }));
vi.mock('../../../../lib/github-quota/gh-login.js', () => ({ ghLogin }));

import { githubOwner, jiraOwner, lastKnownOwnerId, OWNER_KEPT_MS, rallyOwner, resetGateOwnersForTests } from '../gate-owners.js';

const UNREAD = { id: null, name: null };

beforeEach(() => {
  vi.useFakeTimers();
  readAccount.mockReset().mockResolvedValue(null);
  ghLogin.mockReset().mockResolvedValue({ login: 'ed', id: 7 });
});
afterEach(() => {
  resetGateOwnersForTests();
  vi.useRealTimers();
});

it('reads the GitHub id of the signed-in account', async () => {
  readAccount.mockResolvedValue({ githubId: 5, githubLogin: 'ed-main' });
  expect(await githubOwner()).toEqual({ id: '5', name: 'ed-main' });
  expect(ghLogin).not.toHaveBeenCalled();
});

it('falls back to gh when no account is signed in', async () => {
  expect(await githubOwner()).toEqual({ id: '7', name: 'ed' });
  readAccount.mockResolvedValue({ githubId: null, githubLogin: null });
  expect(await githubOwner()).toEqual({ id: '7', name: 'ed' });
});

it('gives null when GitHub, Jira or Rally does not answer, and asks again next time', async () => {
  ghLogin.mockRejectedValueOnce(new Error('GitHub is paused')).mockResolvedValueOnce(null);
  expect([await githubOwner(), await githubOwner(), await githubOwner()]).toEqual([UNREAD, UNREAD, { id: '7', name: 'ed' }]);
  readAccount.mockRejectedValueOnce(new Error('unreadable'));
  expect(await githubOwner()).toEqual(UNREAD);

  const jira = vi.fn().mockReturnValueOnce(Effect.fail(new Error('offline'))).mockReturnValue(Effect.succeed({ id: 'acc-1', name: 'Ed' }));
  const site = { currentUser: jira } as never;
  expect(await jiraOwner('acme', site)).toEqual(UNREAD);
  expect(lastKnownOwnerId('jira:acme')).toBeNull();
  expect(await jiraOwner('acme', site)).toEqual({ id: 'acc-1', name: 'Ed' });
  expect(lastKnownOwnerId('jira:acme')).toBe('acc-1');
  expect(lastKnownOwnerId('jira:other')).toBeNull();

  const currentUser = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(null).mockResolvedValue('501');
  expect([await rallyOwner({ currentUser }), await rallyOwner({ currentUser }), await rallyOwner({ currentUser })]).toEqual([UNREAD, UNREAD, { id: '501', name: null }]);
});

it('keeps an id for one hour, and says the last one also after that', async () => {
  const currentUser = vi.fn().mockResolvedValueOnce('501').mockRejectedValue(new Error('offline'));
  await rallyOwner({ currentUser });
  vi.advanceTimersByTime(OWNER_KEPT_MS - 1);
  expect((await rallyOwner({ currentUser })).id).toBe('501');
  expect(currentUser).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  expect(await rallyOwner({ currentUser })).toEqual(UNREAD);
  expect(lastKnownOwnerId('rally')).toBe('501');
});
