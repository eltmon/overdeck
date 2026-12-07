import { describe, expect, it, vi } from 'vitest';

import { BROWSER_INTERCEPT_BODY_MAX_BYTES } from '@overdeck/contracts';

import { endIntercept, intercept, interceptRuleCount } from '../agent-intercept.js';
import { agentCaller, observeHarness, operatorCaller } from './agent-observe-fakes.js';

// PAN-6043 WI-5: per-tab intercept rules through page.route, never route.continue().

type Handler = (route: unknown, request: unknown) => Promise<void>;

function harness(options: { profileId?: string; viewers?: number } = {}) {
  const routes: Array<{ pattern: string; handler: Handler }> = [];
  const route = vi.fn(async (pattern: string, handler: Handler) => void routes.push({ pattern, handler }));
  const unroute = vi.fn(async (pattern: string, handler: Handler) => {
    routes.splice(routes.findIndex((entry) => entry.pattern === pattern && entry.handler === handler), 1);
  });
  const h = observeHarness({ ...options, page: { route, unroute } });
  return { ...h, routes, route, unroute };
}

const fakeRoute = () => ({
  fallback: vi.fn(async () => undefined),
  continue: vi.fn(async () => undefined),
  abort: vi.fn(async () => undefined),
  fulfill: vi.fn(async () => undefined),
});
const fakeRequest = (url = 'https://x.test/api') => ({ url: () => url, method: () => 'GET', headers: () => ({ accept: '*/*' }) });

describe('intercept', () => {
  it('a continue rule falls back (with merged headers) and never continues', async () => {
    const h = harness();
    await intercept(h.rt, agentCaller(), { action: 'enable', patterns: ['**/api'] });
    await intercept(h.rt, agentCaller(), { action: 'enable', patterns: ['**/hdr'], rule: { headers: { 'X-Test': '1' } } });
    const plain = fakeRoute();
    await h.routes[0]!.handler(plain, fakeRequest());
    expect(plain.fallback).toHaveBeenCalledWith();
    const withHeaders = fakeRoute();
    await h.routes[1]!.handler(withHeaders, fakeRequest());
    expect(withHeaders.fallback).toHaveBeenCalledWith({ headers: { accept: '*/*', 'X-Test': '1' } });
    expect(plain.continue).not.toHaveBeenCalled();
    expect(withHeaders.continue).not.toHaveBeenCalled();
    expect(h.tab.control.agentId).toBe('agent-pan-1');
  });

  it('defaults to one **/* rule', async () => {
    const h = harness();
    const answer = await intercept(h.rt, agentCaller(), { action: 'enable' });
    expect(answer.rules).toEqual([{ id: 'r1', pattern: '**/*', action: 'continue' }]);
  });

  it('refuses a denied header with bad_request and adds no route', async () => {
    const h = harness();
    await expect(intercept(h.rt, agentCaller(), { action: 'enable', rule: { headers: { host: 'overdeck.localhost' } } })).rejects.toMatchObject({
      code: 'bad_request',
      message: 'Overdeck does not let agents set the host header.',
    });
    expect(h.route).not.toHaveBeenCalled();
  });

  it('refuses a body over 1 MiB', async () => {
    const h = harness();
    const body = 'x'.repeat(BROWSER_INTERCEPT_BODY_MAX_BYTES + 1);
    await expect(intercept(h.rt, agentCaller(), { action: 'enable', rule: { action: 'fulfill', body } })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('aborts with "failed" and fulfills with status, type and body', async () => {
    const h = harness();
    await intercept(h.rt, agentCaller(), { action: 'enable', patterns: ['**/a'], rule: { action: 'abort' } });
    await intercept(h.rt, agentCaller(), { action: 'enable', patterns: ['**/f'], rule: { action: 'fulfill', status: 418, contentType: 'text/plain', body: 'teapot' } });
    const aborted = fakeRoute();
    await h.routes[0]!.handler(aborted, fakeRequest());
    expect(aborted.abort).toHaveBeenCalledWith('failed');
    const fulfilled = fakeRoute();
    await h.routes[1]!.handler(fulfilled, fakeRequest());
    expect(fulfilled.fulfill).toHaveBeenCalledWith({ status: 418, contentType: 'text/plain', body: 'teapot' });
  });

  it('refuses a 21st rule with browser_intercept_limit', async () => {
    const h = harness();
    await intercept(h.rt, agentCaller(), { action: 'enable', patterns: Array.from({ length: 20 }, (_, i) => `**/${i}`) });
    expect(interceptRuleCount(h.tab)).toBe(20);
    await expect(intercept(h.rt, agentCaller(), { action: 'enable', patterns: ['**/21'] })).rejects.toMatchObject({ code: 'browser_intercept_limit' });
  });

  it('disables one rule then the rest, and lists rules and hits as untrusted', async () => {
    const h = harness();
    await intercept(h.rt, agentCaller(), { action: 'enable', patterns: ['**/one', '**/two'], rule: { action: 'fulfill', body: 'hi' } });
    await h.routes[0]!.handler(fakeRoute(), fakeRequest('data:text/html,secret'));
    const listed = await intercept(h.rt, agentCaller(), { action: 'list' });
    expect(listed).toMatchObject({ untrusted: true, rules: [{ id: 'r1', bodyBytes: 2 }, { id: 'r2' }] });
    expect(listed.hits).toEqual([{ ruleId: 'r1', url: 'data:text/html,…', method: 'GET', action: 'fulfill', timestamp: expect.any(String) }]);
    expect(JSON.stringify(listed)).not.toContain('"body"');

    await intercept(h.rt, agentCaller(), { action: 'disable', ruleId: 'r1' });
    expect(h.unroute).toHaveBeenCalledTimes(1);
    expect(h.unroute).toHaveBeenLastCalledWith('**/one', expect.any(Function));
    const rest = await intercept(h.rt, agentCaller(), { action: 'disable' });
    expect(h.unroute).toHaveBeenLastCalledWith('**/two', expect.any(Function));
    expect(rest.rules).toEqual([]);
  });

  it('disables while a person controls the tab, and refuses another agent removing a rule', async () => {
    const h = harness({ viewers: 1 });
    await intercept(h.rt, agentCaller(), { action: 'enable' });
    h.sessions.release(agentCaller(), 'tab-1');
    await h.tab.control.take('viewer-1');
    await expect(intercept(h.rt, agentCaller('agent-other'), { action: 'disable', ruleId: 'r1' })).rejects.toMatchObject({ code: 'browser_agent_mismatch' });
    await expect(intercept(h.rt, agentCaller(), { action: 'disable', ruleId: 'r1' })).resolves.toMatchObject({ rules: [] });
  });

  it('refuses an agent on a tab of another profile', async () => {
    const h = harness({ profileId: 'default', viewers: 1 });
    await expect(intercept(h.rt, agentCaller(), { action: 'enable', rule: { action: 'fulfill', body: 'x' } })).rejects.toMatchObject({
      code: 'browser_profile_data_denied',
    });
    expect(h.route).not.toHaveBeenCalled();
  });

  it('endIntercept removes every agent rule and keeps the operator rules', async () => {
    const h = harness();
    await intercept(h.rt, agentCaller(), { action: 'enable', patterns: ['**/agent'] });
    await intercept(h.rt, operatorCaller, { tabId: 'tab-1', action: 'enable', patterns: ['**/operator'] });
    await endIntercept(h.tab);
    expect(h.routes.map((entry) => entry.pattern)).toEqual(['**/operator']);
    expect(interceptRuleCount(h.tab)).toBe(1);
  });
});
