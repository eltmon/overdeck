import { afterEach, describe, expect, it, vi } from 'vitest';
import { saveSettings } from '../SettingsPage';
import type { SettingsConfig } from '../types';

const MINIMAX_DEFAULTS: SettingsConfig = {
  models: {
    providers: {
      anthropic: false,
      openai: false,
      google: false,
      minimax: true,
      zai: false,
      kimi: false,
      mimo: false,
      openrouter: false,
      nous: false,
      dashscope: false,
    },
    gemini_thinking_level: 3,
  },
  api_keys: {},
  tracker_keys: {},
};

const PARENT_SETTINGS: SettingsConfig = {
  ...MINIMAX_DEFAULTS,
  workhorses: { expensive: 'model-a' },
  roles: { work: { model: 'model-a' } },
  experimental: { claudeCodeChannels: true },
};

const SERVER_SETTINGS: SettingsConfig = {
  ...MINIMAX_DEFAULTS,
  workhorses: { expensive: 'model-b' },
  roles: { work: { model: 'model-b' } },
  experimental: { claudeCodeChannels: false },
};

function isPut(init: RequestInit | undefined): boolean {
  return init?.method === 'PUT';
}

function putOkResponse(): Response {
  return new Response(JSON.stringify({ success: true, message: 'ok' }), { status: 200 });
}

function putCallsOf(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.filter(call => isPut(call[1] as RequestInit | undefined));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('saveSettings pre-save read (PAN-7012)', () => {
  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 503 response', () => Promise.resolve(new Response(JSON.stringify({ error: 'busy' }), { status: 503 }))],
    ['a non-JSON body', () => Promise.resolve(new Response('<html></html>', { status: 200 }))],
  ])('rejects and sends no PUT when the pre-save read fails with %s', async (_label, getImpl) => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => (isPut(init) ? Promise.resolve(putOkResponse()) : getImpl()));
    vi.stubGlobal('fetch', fetchMock);

    await expect(saveSettings(PARENT_SETTINGS)).rejects.toThrow(
      /^Could not read the current settings, so this change was not saved \(/,
    );
    expect(putCallsOf(fetchMock)).toHaveLength(0);
  });

  it('rejects with the read error detail for a 503 response', async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => (isPut(init)
      ? Promise.resolve(putOkResponse())
      : Promise.resolve(new Response(JSON.stringify({ error: 'busy' }), { status: 503 }))));
    vi.stubGlobal('fetch', fetchMock);

    await expect(saveSettings(PARENT_SETTINGS)).rejects.toThrow(
      'Could not read the current settings, so this change was not saved (Failed to fetch settings (HTTP 503): busy)',
    );
  });

  it('sends one PUT with the current routing and the edit when the read succeeds', async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => (isPut(init)
      ? Promise.resolve(putOkResponse())
      : Promise.resolve(new Response(JSON.stringify(SERVER_SETTINGS), { status: 200 }))));
    vi.stubGlobal('fetch', fetchMock);

    await saveSettings(PARENT_SETTINGS);

    const putCalls = putCallsOf(fetchMock);
    expect(putCalls).toHaveLength(1);
    const body = JSON.parse((putCalls[0][1] as RequestInit).body as string) as SettingsConfig;
    expect(body.workhorses).toEqual({ expensive: 'model-b' });
    expect(body.roles).toEqual({ work: { model: 'model-b' } });
    expect(body.experimental?.claudeCodeChannels).toBe(true);
  });

  it('sends the retained edit with the current routing on the next successful save', async () => {
    let getCallCount = 0;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (isPut(init)) return Promise.resolve(putOkResponse());
      getCallCount += 1;
      if (getCallCount === 1) return Promise.reject(new TypeError('Failed to fetch'));
      return Promise.resolve(new Response(JSON.stringify(SERVER_SETTINGS), { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(saveSettings(PARENT_SETTINGS)).rejects.toThrow();
    await saveSettings(PARENT_SETTINGS);

    const putCalls = putCallsOf(fetchMock);
    expect(putCalls).toHaveLength(1);
    const body = JSON.parse((putCalls[0][1] as RequestInit).body as string) as SettingsConfig;
    expect(body.workhorses).toEqual({ expensive: 'model-b' });
    expect(body.roles).toEqual({ work: { model: 'model-b' } });
    expect(body.experimental?.claudeCodeChannels).toBe(true);
  });
});
