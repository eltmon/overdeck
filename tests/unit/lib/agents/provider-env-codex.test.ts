/** PAN-8322 D-6: Codex signs in itself, so on Windows its launch starts no CLIProxy. PAN-8474: an OpenAI API key. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getCliproxyClientEnv: vi.fn(async () => ({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317' })),
  getOpenAIAuthStatus: vi.fn(async () => ({ loggedIn: true, hasOpenAIApiKey: false })),
  ownLogin: vi.fn(async () => ({ status: 'missing' })),
  apiKeys: {} as { openai?: string },
}));
vi.mock('../../../../src/lib/config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/config-yaml.js')>()),
  loadConfigSync: () => ({ config: { apiKeys: mocks.apiKeys } }),
}));
vi.mock('../../../../src/lib/cliproxy.js', () => ({ getCliproxyClientEnv: mocks.getCliproxyClientEnv }));
vi.mock('../../../../src/lib/openai-auth.js', () => ({
  getOpenAIAuthStatus: mocks.getOpenAIAuthStatus,
  readCodexAuthApiKey: async () => null,
}));
vi.mock('../../../../src/lib/pi-codex-auth.js', () => ({ getPiCodexAuthStatus: mocks.ownLogin }));
vi.mock('../../../../src/lib/ohmypi-codex-auth.js', () => ({ getOhmypiCodexAuthStatus: mocks.ownLogin }));

import { ChatGptSignInMissingError, getProviderEnvForModel } from '../../../../src/lib/agents/provider-env.js';

describe('getProviderEnvForModel for codex (PAN-8322)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('starts no CLIProxy for Codex on Windows', async () => {
    await expect(getProviderEnvForModel('gpt-6-luna', 'codex', 'win32')).resolves.toEqual({});
    expect(mocks.getCliproxyClientEnv).not.toHaveBeenCalled();
  });

  it('keeps CLIProxy for Codex on Linux and macOS, and for other harnesses on Windows', async () => {
    const env = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317' };
    await expect(getProviderEnvForModel('gpt-6-luna', 'codex', 'linux')).resolves.toEqual(env);
    await expect(getProviderEnvForModel('gpt-6-luna', 'codex', 'darwin')).resolves.toEqual(env);
    await expect(getProviderEnvForModel('gpt-6-luna', 'claude-code', 'win32')).resolves.toEqual(env);
    await expect(getProviderEnvForModel('gpt-6-luna', undefined, 'win32')).resolves.toEqual(env);
  });

  it('still asks for the sign-in on Windows', async () => {
    mocks.getOpenAIAuthStatus.mockResolvedValueOnce({ loggedIn: false, hasOpenAIApiKey: false });
    await expect(getProviderEnvForModel('gpt-6-luna', 'codex', 'win32')).rejects.toBeInstanceOf(ChatGptSignInMissingError);
  });
});

describe('getProviderEnvForModel with an OpenAI API key (PAN-8474)', () => {
  const key = ['sk', 'provider', 'env'].join('-');
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('OPENAI_API_KEY', '');
    mocks.apiKeys.openai = key;
    mocks.getOpenAIAuthStatus.mockResolvedValue({ loggedIn: false, hasOpenAIApiKey: false });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    delete mocks.apiKeys.openai;
    mocks.getOpenAIAuthStatus.mockResolvedValue({ loggedIn: true, hasOpenAIApiKey: false });
    mocks.ownLogin.mockResolvedValue({ status: 'missing' });
  });

  it('keeps the key out of the environment of Codex', async () => {
    await expect(getProviderEnvForModel('gpt-6.2-sol', 'codex')).resolves.toEqual({});
  });

  it.each(['pi', 'ohmypi'] as const)('gives the key to %s, and no CLIProxy', async (harness) => {
    await expect(getProviderEnvForModel('gpt-6.2-sol', harness)).resolves.toEqual({ OPENAI_API_KEY: key });
    expect(mocks.getCliproxyClientEnv).not.toHaveBeenCalled();
  });

  it.each(['pi', 'ohmypi'] as const)('keeps the key from %s while Codex is signed in, also when its own login is missing', async (harness) => {
    mocks.getOpenAIAuthStatus.mockResolvedValue({ loggedIn: true, hasOpenAIApiKey: false });
    await expect(getProviderEnvForModel('gpt-6.2-sol', harness)).resolves.not.toHaveProperty('OPENAI_API_KEY');
    await expect(getProviderEnvForModel('gpt-5.6-sol', harness)).resolves.toEqual({ OPENAI_API_KEY: key });
  });

  it.each(['pi', 'ohmypi'] as const)('refuses %s with an expired login of its own, and says how to sign in again', async (harness) => {
    mocks.ownLogin.mockResolvedValue({ status: 'expired' });
    const error = await getProviderEnvForModel('gpt-6.2-sol', harness).then(() => null, (cause: unknown) => cause as Error);
    expect(error).toBeInstanceOf(ChatGptSignInMissingError);
    expect(error!.message).toContain('Sign in again under Settings → Providers → OpenAI');
    expect(error!.message).not.toContain(key);
  });

  it.each(['pi', 'ohmypi'] as const)('starts %s on its own working login, with no key and no CLIProxy (PAN-8535)', async (harness) => {
    mocks.ownLogin.mockResolvedValue({ status: 'ok' });
    await expect(getProviderEnvForModel('gpt-6.2-sol', harness)).resolves.toEqual({});
    delete mocks.apiKeys.openai;
    await expect(getProviderEnvForModel('gpt-6.2-sol', harness)).resolves.toEqual({});
    await expect(getProviderEnvForModel('gpt-5.5', harness)).resolves.toEqual({});
    expect(mocks.getCliproxyClientEnv).not.toHaveBeenCalled();
  });

  it.each(['claude-code', undefined] as const)('refuses %s and names the tools that take a key', async (harness) => {
    const error = await getProviderEnvForModel('gpt-6.2-sol', harness).then(() => null, (cause: unknown) => cause as Error);
    expect(error).toBeInstanceOf(ChatGptSignInMissingError);
    expect(error!.message).toContain('use Codex, Pi, Oh My Pi or Prime Agent with your API key');
    expect(error!.message).not.toContain(key);
  });

  it.each(['gpt-5.5', 'gpt-5.6-luna'])('does not try the key for %s, which only a subscription serves', async (model) => {
    await expect(getProviderEnvForModel(model, 'codex')).rejects.toThrow('subscription login required');
  });

  it('offers a direct tool the key too when there is neither', async () => {
    delete mocks.apiKeys.openai;
    await expect(getProviderEnvForModel('gpt-6.2-sol', 'codex')).rejects.toThrow('a ChatGPT subscription sign-in or an OpenAI API key');
    await expect(getProviderEnvForModel('gpt-6.2-sol', 'claude-code')).rejects.toThrow('subscription login required');
  });
});
