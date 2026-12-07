import { describe, expect, it } from 'vitest';

import { NO_STORAGE_ORIGIN, storageScript, webStorage } from '../agent-web-storage.js';
import { agentCaller, observeHarness } from './agent-observe-fakes.js';

// PAN-6043 WI-9: browser_storage runs JSON-literal scripts in the chrome world.

/** A tab whose chrome-world evaluate runs the script against a fake storage and origin. */
function harness(options: { origin?: string; local?: Record<string, string>; profileId?: string; viewers?: number } = {}) {
  const local = new Map(Object.entries(options.local ?? {}));
  const scripts: string[] = [];
  const cdp = {
    send: async (method: string, params?: { expression?: string }) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      scripts.push(params!.expression!);
      const store = {
        get length() {
          return local.size;
        },
        key: (i: number) => [...local.keys()][i] ?? null,
        getItem: (key: string) => local.get(key) ?? null,
        setItem: (key: string, value: string) => void local.set(key, value),
        clear: () => local.clear(),
      };
      const run = new Function('location', 'window', `return ${params!.expression}`) as (location: unknown, window: unknown) => unknown;
      const value = run({ origin: options.origin ?? 'https://a.test' }, { localStorage: store, sessionStorage: store });
      return { result: { value } };
    },
  };
  const h = observeHarness({ ...options, tab: { cdp } });
  return { ...h, local, scripts };
}

describe('storageScript', () => {
  it('puts a key with quotes in only as a JSON literal', () => {
    const key = `a"b'c\`d\${x}`;
    const script = storageScript({ area: 'local', action: 'get', key });
    expect(script).toContain(`const key = ${JSON.stringify(key)};`);
    expect(script.split(key)).toHaveLength(1);
  });
});

describe('webStorage', () => {
  it('gets one value or every entry, untrusted, without claiming', async () => {
    const h = harness({ local: { theme: 'dark', 'quote"key': 'v' } });
    await expect(webStorage(h.rt, agentCaller(), { area: 'local', action: 'get', key: 'quote"key' })).resolves.toEqual({ value: 'v', untrusted: true });
    await expect(webStorage(h.rt, agentCaller(), { area: 'local', action: 'get', key: 'missing' })).resolves.toEqual({ value: null, untrusted: true });
    await expect(webStorage(h.rt, agentCaller(), { area: 'local', action: 'get' })).resolves.toEqual({
      entries: { theme: 'dark', 'quote"key': 'v' },
      untrusted: true,
    });
    expect(h.tab.control.agentId).toBeNull();
  });

  it('answers 413 when every entry together is over 64 000 bytes', async () => {
    const h = harness({ local: { a: 'x'.repeat(40_000), b: 'y'.repeat(40_000) } });
    await expect(webStorage(h.rt, agentCaller(), { area: 'local', action: 'get' })).rejects.toMatchObject({ code: 'browser_result_too_large' });
  });

  it('refuses a page without a storage origin', async () => {
    const h = harness({ origin: 'null' });
    await expect(webStorage(h.rt, agentCaller(), { area: 'session', action: 'get' })).rejects.toMatchObject({ code: 'bad_request', message: NO_STORAGE_ORIGIN });
  });

  it('set and clear claim the tab and change the store', async () => {
    const h = harness();
    await webStorage(h.rt, agentCaller(), { area: 'local', action: 'set', key: 'k', value: 'v' });
    expect(h.local.get('k')).toBe('v');
    expect(h.tab.control.agentId).toBe('agent-pan-1');
    await webStorage(h.rt, agentCaller(), { area: 'local', action: 'clear' });
    expect(h.local.size).toBe(0);
  });

  it('refuses an agent on a tab of another profile', async () => {
    const h = harness({ profileId: 'default', viewers: 1 });
    await expect(webStorage(h.rt, agentCaller(), { area: 'local', action: 'set', key: 'k', value: 'v' })).rejects.toMatchObject({
      code: 'browser_profile_data_denied',
    });
    expect(h.scripts).toEqual([]);
  });
});
