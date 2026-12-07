import { describe, expect, it } from 'vitest';

import { GEOLOCATION_PERMISSION_MESSAGE, emulate, endEnvironment, environmentOf } from '../agent-environment.js';
import { applyAppearance } from '../site-display.js';
import { agentCaller, observeHarness } from './agent-observe-fakes.js';

// PAN-6043 WI-6: browser_emulate sends per-tab CDP overrides and routes media through applyAppearance.

function harness(options: { profileId?: string; viewers?: number; permission?: string } = {}) {
  const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const cdp = {
    send: async (method: string, params?: Record<string, unknown>) => {
      sent.push({ method, ...(params === undefined ? {} : { params }) });
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
      if (method === 'Runtime.evaluate') return { result: { value: options.permission ?? 'granted' } };
      return {};
    },
  };
  const h = observeHarness({ ...options, tab: { cdp } });
  const methods = () => sent.filter((call) => !['Page.getFrameTree', 'Page.createIsolatedWorld', 'Runtime.evaluate'].includes(call.method));
  return { ...h, sent, methods };
}

describe('emulate', () => {
  it('sends offline to the tab session, and reset turns it off', async () => {
    const h = harness();
    const answer = await emulate(h.rt, agentCaller(), { offline: true });
    expect(h.sent).toContainEqual({
      method: 'Network.emulateNetworkConditions',
      params: { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
    });
    expect(answer.environment.offline).toBe(true);
    expect(h.tab.control.agentId).toBe('agent-pan-1');
    await emulate(h.rt, agentCaller(), { reset: true });
    expect(h.sent.filter((call) => call.method === 'Network.emulateNetworkConditions').at(-1)!.params).toMatchObject({ offline: false });
    expect(environmentOf(h.tab).offline).toBe(false);
  });

  it('refuses a denied header with 400 and sends nothing', async () => {
    const h = harness();
    await expect(emulate(h.rt, agentCaller(), { headers: { Host: 'a' } })).rejects.toMatchObject({ code: 'bad_request' });
    expect(h.sent).toEqual([]);
  });

  it('sets extra headers and reports their names only', async () => {
    const h = harness();
    const answer = await emulate(h.rt, agentCaller(), { headers: { 'X-Test': 'secret-value' } });
    expect(h.sent).toContainEqual({ method: 'Network.setExtraHTTPHeaders', params: { headers: { 'X-Test': 'secret-value' } } });
    expect(answer.environment.headers).toEqual(['X-Test']);
    expect(JSON.stringify(answer)).not.toContain('secret-value');
  });

  it('overrides geolocation and reports a prompt permission with the D-7 message', async () => {
    const h = harness({ permission: 'prompt' });
    const answer = await emulate(h.rt, agentCaller(), { geolocation: { latitude: 52.5, longitude: 13.4 } });
    expect(h.sent).toContainEqual({ method: 'Emulation.setGeolocationOverride', params: { latitude: 52.5, longitude: 13.4, accuracy: 100 } });
    expect(answer).toMatchObject({ geolocationPermission: 'prompt', message: GEOLOCATION_PERMISSION_MESSAGE });
    const granted = harness({ permission: 'granted' });
    const ok = await emulate(granted.rt, agentCaller(), { geolocation: { latitude: 1, longitude: 2, accuracy: 5 } });
    expect(ok.geolocationPermission).toBe('granted');
    expect(ok.message).toBeUndefined();
  });

  it('puts the agent media and the appearance on one setEmulatedMedia call', async () => {
    const h = harness();
    await emulate(h.rt, agentCaller(), { media: { reducedMotion: 'reduce' } });
    await applyAppearance(h.tab, 'dark');
    const calls = h.sent.filter((call) => call.method === 'Emulation.setEmulatedMedia');
    expect(calls.at(-1)!.params).toEqual({
      media: '',
      features: [
        { name: 'prefers-color-scheme', value: 'dark' },
        { name: 'prefers-reduced-motion', value: 'reduce' },
      ],
    });
  });

  it('refuses a colorScheme field', async () => {
    const h = harness();
    await expect(emulate(h.rt, agentCaller(), { media: { colorScheme: 'dark' } })).rejects.toMatchObject({
      code: 'bad_request',
      message: 'Use browser_set_appearance for the color scheme.',
    });
    expect(h.sent).toEqual([]);
  });

  it('refuses an agent on a tab of another profile', async () => {
    const h = harness({ profileId: 'default', viewers: 1 });
    await expect(emulate(h.rt, agentCaller(), { offline: true })).rejects.toMatchObject({ code: 'browser_profile_data_denied' });
    expect(h.sent).toEqual([]);
  });

  it('resets while a person controls the tab, and refuses another agent', async () => {
    const h = harness({ viewers: 1 });
    await emulate(h.rt, agentCaller(), { offline: true });
    h.sessions.release(agentCaller(), 'tab-1');
    await h.tab.control.take('viewer-1');
    await expect(emulate(h.rt, agentCaller('agent-other'), { reset: true })).rejects.toMatchObject({ code: 'browser_agent_mismatch' });
    await expect(emulate(h.rt, agentCaller(), { reset: true })).resolves.toMatchObject({ environment: { offline: false } });
  });
});

describe('endEnvironment', () => {
  it('turns offline off, clears headers and location, and re-applies the appearance without agent media', async () => {
    const h = harness();
    await applyAppearance(h.tab, 'light');
    await emulate(h.rt, agentCaller(), { offline: true, headers: { 'X-Test': '1' }, geolocation: { latitude: 1, longitude: 2 }, media: { contrast: 'more' } });
    h.sent.length = 0;
    await endEnvironment(h.tab);
    expect(h.methods()).toEqual([
      { method: 'Network.emulateNetworkConditions', params: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 } },
      { method: 'Network.setExtraHTTPHeaders', params: { headers: {} } },
      { method: 'Emulation.clearGeolocationOverride' },
      { method: 'Emulation.setEmulatedMedia', params: { media: '', features: [{ name: 'prefers-color-scheme', value: 'light' }] } },
    ]);
    expect(environmentOf(h.tab)).toMatchObject({ offline: false, headers: [], geolocation: null, media: null });
  });

  it('sends nothing for a tab the agent never changed', async () => {
    const h = harness();
    await endEnvironment(h.tab);
    expect(h.sent).toEqual([]);
  });
});
