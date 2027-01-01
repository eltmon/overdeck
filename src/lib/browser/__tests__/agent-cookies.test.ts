import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { ownVendorForTest } from '../../fleet/__tests__/own-vendor.js';

import { cookies } from '../agent-cookies.js';
import { agentCaller, observeHarness, operatorCaller } from './agent-observe-fakes.js';

// PAN-6043 WI-8: browser_cookies on the tab's profile.

const cookie = (name: string, domain = 'a.test', path = '/') => ({
  name,
  value: `${name}-value`,
  domain,
  path,
  expires: -1,
  httpOnly: false,
  secure: true,
  sameSite: 'Lax' as const,
});

function harness(options: { url?: string; profileId?: string; viewers?: number; jar?: ReturnType<typeof cookie>[] } = {}) {
  const context = {
    cookies: vi.fn(async () => options.jar ?? []),
    addCookies: vi.fn(async () => undefined),
    clearCookies: vi.fn(async () => undefined),
  };
  const h = observeHarness({ ...options, page: { url: () => options.url ?? 'https://a.test/x', context: () => context } });
  return { ...h, context };
}

describe('cookies', () => {
  it('get reads the page URL, filters by name and marks the answer untrusted, without claiming', async () => {
    const h = harness({ jar: [cookie('sid'), cookie('theme')] });
    const answer = await cookies(h.rt, agentCaller(), { action: 'get', name: 'sid' });
    expect(h.context.cookies).toHaveBeenCalledWith('https://a.test/x');
    expect(answer).toEqual({ cookies: [cookie('sid')], untrusted: true });
    expect(h.tab.control.agentId).toBeNull();
  });

  it('set refuses an about:blank page without url or domain, and otherwise uses the page URL and claims', async () => {
    const blank = harness({ url: 'about:blank' });
    await expect(cookies(blank.rt, agentCaller(), { action: 'set', name: 'a', value: '1' })).rejects.toMatchObject({ code: 'bad_request' });
    expect(blank.context.addCookies).not.toHaveBeenCalled();

    const h = harness();
    await cookies(h.rt, agentCaller(), { action: 'set', name: 'a', value: '1', sameSite: 'Strict' });
    expect(h.context.addCookies).toHaveBeenCalledWith([{ name: 'a', value: '1', url: 'https://a.test/x', sameSite: 'Strict' }]);
    expect(h.tab.control.agentId).toBe('agent-pan-1');
    await cookies(h.rt, agentCaller(), { action: 'set', name: 'b', value: '2', domain: '.a.test' });
    expect(h.context.addCookies).toHaveBeenLastCalledWith([{ name: 'b', value: '2', domain: '.a.test', path: '/' }]);
  });

  it('delete clears each matching cookie and reports the count', async () => {
    const h = harness({ jar: [cookie('sid', 'a.test', '/'), cookie('sid', '.a.test', '/app'), cookie('other')] });
    const answer = await cookies(h.rt, agentCaller(), { action: 'delete', name: 'sid' });
    expect(h.context.clearCookies).toHaveBeenCalledTimes(2);
    expect(h.context.clearCookies).toHaveBeenCalledWith({ name: 'sid', domain: 'a.test', path: '/' });
    expect(h.context.clearCookies).toHaveBeenCalledWith({ name: 'sid', domain: '.a.test', path: '/app' });
    expect(answer).toEqual({ deleted: 2, untrusted: true });
  });

  it('refuses an agent on a tab of another profile', async () => {
    const h = harness({ profileId: 'default', viewers: 1 });
    await expect(cookies(h.rt, agentCaller(), { action: 'get' })).rejects.toMatchObject({ code: 'browser_profile_data_denied' });
    expect(h.context.cookies).not.toHaveBeenCalled();
  });
});

describe('cookies of a vendor whose write access has one owner (PAN-8213)', () => {
  let odb: ReturnType<typeof setupOverdeckTestDb>;
  beforeEach(() => {
    odb = setupOverdeckTestDb();
    ownVendorForTest();
  });
  afterEach(() => teardownOverdeckTestDb(odb));

  it.each([
    { action: 'get', url: 'https://github.com/' },
    { action: 'get', url: 'https://api.github.com/user' },
    { action: 'set', name: 'sid', value: '1', domain: '.github.com' },
    { action: 'set', name: 'sid', value: '1', domain: 'GitHub.com' },
    { action: 'set', name: 'sid', value: '1', url: 'https://github.com/' },
    { action: 'delete', name: 'sid', url: 'https://github.com/' },
    { action: 'delete', name: 'sid', domain: 'github.com' },
  ] as const)('refuses an agent on a tab of another site: %o', async (input) => {
    const h = harness({ jar: [cookie('sid', '.github.com')] });
    await expect(cookies(h.rt, agentCaller(), input)).rejects.toMatchObject({ code: 'browser_vendor_owned', detail: { vendor: 'github' } });
    for (const call of [h.context.cookies, h.context.addCookies, h.context.clearCookies]) expect(call).not.toHaveBeenCalled();
  });

  it('leaves out a cookie of the vendor wherever it comes from, and keeps everything for the operator', async () => {
    const h = harness({ jar: [cookie('sid', '.github.com'), cookie('sid', 'a.test')] });
    expect((await cookies(h.rt, agentCaller(), { action: 'get' })).cookies).toEqual([cookie('sid', 'a.test')]);
    expect(await cookies(h.rt, agentCaller(), { action: 'delete', name: 'sid' })).toMatchObject({ deleted: 1 });
    expect(h.context.clearCookies.mock.calls).toEqual([[{ name: 'sid', domain: 'a.test', path: '/' }]]);
    expect((await cookies(h.rt, operatorCaller, { tabId: 'tab-1', action: 'get', url: 'https://github.com/' })).cookies).toHaveLength(2);
  });
});
