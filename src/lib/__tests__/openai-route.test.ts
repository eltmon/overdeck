/** PAN-8474 D-10: how an OpenAI model signs in. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  signedIn: false,
  settingsKey: undefined as string | undefined,
  codexKey: null as string | null,
  pi: vi.fn(async () => ({ status: 'ok' })),
  ohmypi: vi.fn(async () => ({ status: 'ok' })),
}));
vi.mock('../config-yaml.js', () => ({ loadConfigSync: () => ({ config: { apiKeys: { openai: state.settingsKey } } }) }));
vi.mock('../openai-auth.js', () => ({
  getOpenAIAuthStatus: async () => ({ loggedIn: state.signedIn }),
  readCodexAuthApiKey: async () => state.codexKey,
}));
vi.mock('../pi-codex-auth.js', () => ({ getPiCodexAuthStatus: state.pi }));
vi.mock('../ohmypi-codex-auth.js', () => ({ getOhmypiCodexAuthStatus: state.ohmypi }));

import { codexApiKey, openAiRoute } from '../openai-route.js';

const MODEL = 'gpt-6.2-sol';
const KEY = ['sk', 'route'].join('-');
const withKey = { kind: 'api-key', key: KEY };

beforeEach(() => {
  Object.assign(state, { signedIn: false, settingsKey: undefined, codexKey: null });
  state.pi.mockReset().mockResolvedValue({ status: 'ok' });
  state.ohmypi.mockReset().mockResolvedValue({ status: 'ok' });
  vi.stubEnv('OPENAI_API_KEY', '');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('openAiRoute', () => {
  it('has no route without a sign-in and a key', async () => {
    expect(await openAiRoute(MODEL)).toEqual({ kind: 'none' });
    expect(await codexApiKey(MODEL)).toBeUndefined();
  });

  it('takes the key of the settings, then the environment, then Codex', async () => {
    state.codexKey = 'from-codex';
    expect(await openAiRoute(MODEL)).toEqual({ kind: 'api-key', key: 'from-codex' });
    vi.stubEnv('OPENAI_API_KEY', 'from-env');
    expect(await openAiRoute(MODEL)).toEqual({ kind: 'api-key', key: 'from-env' });
    state.settingsKey = 'from-settings';
    expect(await openAiRoute(MODEL)).toEqual({ kind: 'api-key', key: 'from-settings' });
    expect(await codexApiKey(MODEL)).toBe('from-settings');
  });

  it('prefers the ChatGPT sign-in to a key', async () => {
    Object.assign(state, { signedIn: true, settingsKey: KEY });
    for (const harness of [undefined, 'claude-code', 'codex', 'pi', 'ohmypi'] as const) {
      expect(await openAiRoute(MODEL, harness)).toEqual({ kind: 'chatgpt' });
    }
    expect(await codexApiKey(MODEL)).toBeUndefined();
  });

  it.each(['gpt-5.6-sol', 'gpt-5.6-sol[372k]', 'gpt-5.6-terra'])('takes the key for %s although somebody is signed in', async (model) => {
    state.signedIn = true;
    expect(await openAiRoute(model)).toEqual({ kind: 'chatgpt' });
    state.settingsKey = KEY;
    expect(await openAiRoute(model)).toEqual(withKey);
    expect(await openAiRoute(model, 'pi')).toEqual(withKey);
  });

  it.each(['missing', 'expired'])('takes the key for Pi and Oh My Pi when their own login is %s', async (status) => {
    Object.assign(state, { signedIn: true, settingsKey: KEY });
    state.pi.mockResolvedValue({ status });
    state.ohmypi.mockResolvedValue({ status });
    expect(await openAiRoute(MODEL, 'pi')).toEqual(withKey);
    expect(await openAiRoute(MODEL, 'ohmypi')).toEqual(withKey);
    expect(state.pi).toHaveBeenCalledWith({ refreshIfExpired: true });
    // The other tools do not use that login, and without a key the sign-in stays the answer.
    expect(await openAiRoute(MODEL, 'codex')).toEqual({ kind: 'chatgpt' });
    state.settingsKey = undefined;
    expect(await openAiRoute(MODEL, 'pi')).toEqual({ kind: 'chatgpt' });
  });

  it.each(['gpt-5.5', 'gpt-5.6-luna', 'gpt-5.6-luna[372k]'])('never takes the key for %s', async (model) => {
    state.settingsKey = KEY;
    expect(await openAiRoute(model, 'codex')).toEqual({ kind: 'none' });
    state.signedIn = true;
    state.pi.mockResolvedValue({ status: 'missing' });
    expect(await openAiRoute(model, 'pi')).toEqual({ kind: 'chatgpt' });
  });
});
