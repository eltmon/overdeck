/** PAN-8474 D-10: how an OpenAI model signs in. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  signedIn: false,
  /** Expiry of a ChatGPT token in Codex's file, also of one that nobody can renew. */
  expiresAt: null as number | null,
  settingsKey: undefined as string | undefined,
  codexKey: null as string | null,
  pi: vi.fn(async () => ({ status: 'ok' })),
  ohmypi: vi.fn(async () => ({ status: 'ok' })),
  primeKeys: new Set<string>(),
}));
vi.mock('../config-yaml.js', () => ({ loadConfigSync: () => ({ config: { apiKeys: { openai: state.settingsKey } } }) }));
vi.mock('../openai-auth.js', () => ({
  getOpenAIAuthStatus: async () => ({ loggedIn: state.signedIn, accessTokenExpiresAt: state.expiresAt }),
  readCodexAuthApiKey: async () => state.codexKey,
}));
vi.mock('../pi-codex-auth.js', () => ({ getPiCodexAuthStatus: state.pi }));
vi.mock('../ohmypi-codex-auth.js', () => ({ getOhmypiCodexAuthStatus: state.ohmypi }));
vi.mock('../runtimes/storage/prime-agent.js', () => ({ readPrimeAgentAuthKeys: async () => state.primeKeys }));

import { codexApiKey, openAiRoute } from '../openai-route.js';

const MODEL = 'gpt-6.2-sol';
const KEY = ['sk', 'route'].join('-');
const withKey = { kind: 'api-key', key: KEY };

beforeEach(() => {
  Object.assign(state, { signedIn: false, expiresAt: null, settingsKey: undefined, codexKey: null, primeKeys: new Set() });
  state.pi.mockReset().mockResolvedValue({ status: 'missing' });
  state.ohmypi.mockReset().mockResolvedValue({ status: 'missing' });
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

  it.each(['missing', 'expired'])('starts no costs for somebody who is signed in, when the login of Pi or Oh My Pi is %s', async (status) => {
    state.signedIn = true;
    state.pi.mockResolvedValue({ status });
    state.ohmypi.mockResolvedValue({ status });
    vi.stubEnv('OPENAI_API_KEY', KEY);
    for (const harness of ['pi', 'ohmypi'] as const) expect(await openAiRoute(MODEL, harness)).toEqual({ kind: 'chatgpt' });
  });

  it('withholds the key when the ChatGPT sign-in of Codex has expired for good', async () => {
    Object.assign(state, { settingsKey: KEY, expiresAt: 1 });
    for (const harness of ['codex', 'pi', 'ohmypi'] as const) {
      expect(await openAiRoute(MODEL, harness)).toEqual({ kind: 'none', keyWithheld: true });
    }
    expect(await codexApiKey(MODEL)).toBeUndefined();
    expect(await openAiRoute('gpt-5.6-sol', 'codex')).toEqual(withKey);
  });

  it('withholds the key from a tool whose own ChatGPT login has expired, without a sign-in of Codex', async () => {
    state.settingsKey = KEY;
    state.pi.mockResolvedValue({ status: 'expired' });
    expect(await openAiRoute(MODEL, 'pi')).toEqual({ kind: 'none', keyWithheld: true });
    expect(await openAiRoute(MODEL, 'ohmypi')).toEqual(withKey);
    expect(await openAiRoute(MODEL, 'codex')).toEqual(withKey);
  });

  it.each(['pi', 'ohmypi'] as const)('runs %s on its own working login when Codex is not signed in, with or without a key', async (harness) => {
    state[harness].mockResolvedValue({ status: 'ok' });
    for (const model of [MODEL, 'gpt-5.5']) expect(await openAiRoute(model, harness)).toEqual({ kind: 'own-login' });
    state.settingsKey = KEY;
    expect(await openAiRoute(MODEL, harness)).toEqual({ kind: 'own-login' });
    state.expiresAt = 1;
    expect(await openAiRoute(MODEL, harness)).toEqual({ kind: 'own-login' });
    expect(state[harness]).toHaveBeenCalledWith({ refreshIfExpired: true });
    expect(await openAiRoute('gpt-5.6-sol', harness)).toEqual(withKey);
    expect(await openAiRoute(MODEL, 'codex')).toEqual({ kind: 'none', keyWithheld: true });
  });

  it('says for Prime Agent that a sign-in has lapsed, with and without a key it knows (PAN-8535)', async () => {
    state.expiresAt = 1;
    expect(await openAiRoute(MODEL, 'prime-agent')).toEqual({ kind: 'none', lapsed: true });
    state.settingsKey = KEY;
    expect(await openAiRoute(MODEL, 'prime-agent')).toEqual({ kind: 'none', keyWithheld: true });
    state.primeKeys = new Set(['openai-codex']);
    expect(await openAiRoute(MODEL, 'prime-agent')).toEqual({ kind: 'own-login' });
  });

  it.each(['gpt-5.5', 'gpt-5.6-luna', 'gpt-5.6-luna[372k]'])('never takes the key for %s', async (model) => {
    state.settingsKey = KEY;
    expect(await openAiRoute(model, 'codex')).toEqual({ kind: 'none' });
    state.signedIn = true;
    state.pi.mockResolvedValue({ status: 'missing' });
    expect(await openAiRoute(model, 'pi')).toEqual({ kind: 'chatgpt' });
  });
});
