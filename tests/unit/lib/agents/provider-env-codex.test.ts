/** PAN-8322 D-6: Codex signs in itself, so on Windows its launch starts no CLIProxy. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getCliproxyClientEnv: vi.fn(async () => ({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317' })),
  getOpenAIAuthStatus: vi.fn(async () => ({ loggedIn: true, hasOpenAIApiKey: false })),
}));
vi.mock('../../../../src/lib/config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/config-yaml.js')>()),
  loadConfigSync: () => ({ config: { apiKeys: {} } }),
}));
vi.mock('../../../../src/lib/cliproxy.js', () => ({ getCliproxyClientEnv: mocks.getCliproxyClientEnv }));
vi.mock('../../../../src/lib/openai-auth.js', () => ({ getOpenAIAuthStatus: mocks.getOpenAIAuthStatus }));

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
