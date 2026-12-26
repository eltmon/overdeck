import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeName } from '../../../src/lib/runtimes/types.js';

const mocks = vi.hoisted(() => ({
  loadConfigSync: vi.fn(),
  canUseHarness: vi.fn(),
  getProviderAuthMode: vi.fn(),
  configuredHarnessBinaryPath: vi.fn(),
  resolveHarnessBinary: vi.fn(),
}));

vi.mock('../../../src/lib/config-yaml.js', () => ({
  loadConfigSync: mocks.loadConfigSync,
}));

vi.mock('../../../src/lib/harness-policy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/harness-policy.js')>();
  return {
    ...actual,
    canUseHarness: mocks.canUseHarness,
  };
});

vi.mock('../../../src/lib/agents.js', () => ({
  getProviderAuthMode: mocks.getProviderAuthMode,
}));

vi.mock('../../../src/lib/harness-binary.js', () => ({
  configuredHarnessBinaryPath: mocks.configuredHarnessBinaryPath,
  harnessBinaryName: (harness: RuntimeName) => harness === 'ohmypi' ? 'omp' : harness === 'codex' ? 'codex' : harness === 'acp' ? 'kimi' : 'claude',
  resolveHarnessBinary: mocks.resolveHarnessBinary,
}));

function setConfig(config: { roles?: Record<string, { harness?: RuntimeName }>; providerHarnesses?: Record<string, RuntimeName> }) {
  mocks.loadConfigSync.mockReturnValue({
    config: {
      roles: config.roles ?? {},
      providerHarnesses: config.providerHarnesses ?? {},
    },
  });
}

function setBinaryAvailable(available: boolean) {
  mocks.resolveHarnessBinary.mockResolvedValue(available ? '/usr/bin/harness' : null);
}

async function loadSubject() {
  return import('../../../src/lib/harness-resolve.js');
}

describe('resolveHarness', () => {
  let infoSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    setConfig({});
    setBinaryAvailable(true);
    mocks.configuredHarnessBinaryPath.mockReturnValue(undefined);
    mocks.getProviderAuthMode.mockResolvedValue(undefined);
    mocks.canUseHarness.mockReturnValue({ allowed: true });
    infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    infoSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('resolves grok/* models to the grok harness by provider default (PAN-5078)', async () => {
    const { resolveHarness } = await loadSubject();
    await expect(resolveHarness({ model: 'grok/grok-4.6' })).resolves.toBe('grok');
    expect(mocks.canUseHarness.mock.calls.at(-1)?.slice(0, 2)).toEqual(['grok', 'grok/grok-4.6']);
  });

  it('uses an explicit pick before provider defaults while ignoring the role harness', async () => {
    const { resolveHarness } = await loadSubject();

    setConfig({ roles: { work: { harness: 'ohmypi' } }, providerHarnesses: { openai: 'codex' } });
    await expect(resolveHarness({ explicit: 'claude-code', role: 'work', model: 'gpt-5.5' })).resolves.toBe('claude-code');
    await expect(resolveHarness({ role: 'work', model: 'gpt-5.5' })).resolves.toBe('codex');

    setConfig({ providerHarnesses: { openai: 'ohmypi' } });
    await expect(resolveHarness({ explicit: 'claude-code', model: 'gpt-5.5' })).resolves.toBe('claude-code');
    await expect(resolveHarness({ model: 'gpt-5.5' })).resolves.toBe('ohmypi');

    // No explicit pick or config → built-in provider default.
    setConfig({});
    await expect(resolveHarness({ model: 'gpt-5.5' })).resolves.toBe('codex');
  });

  it('uses built-in defaults for Anthropic, OpenAI, Kimi, Google, and Z.AI models', async () => {
    const { resolveHarness } = await loadSubject();
    setConfig({});

    await expect(resolveHarness({ model: 'claude-sonnet-4-6' })).resolves.toBe('claude-code');
    await expect(resolveHarness({ model: 'gpt-5.5' })).resolves.toBe('codex');
    await expect(resolveHarness({ model: 'kimi-k2.6' })).resolves.toBe('kimi-code');
    await expect(resolveHarness({ model: 'gemini-3.1-pro-preview' })).resolves.toBe('antigravity');
    await expect(resolveHarness({ model: 'glm-5.1' })).resolves.toBe('pi');
  });

  it('refuses a Google model on a saved or explicit other harness with the reason alone (PAN-7431)', async () => {
    const { resolveHarness, HarnessResolutionError } = await loadSubject();
    const reason = 'Gemini models run only through Antigravity. Select the Antigravity harness.';

    setConfig({ providerHarnesses: { google: 'pi' } });
    const saved = await resolveHarness({ model: 'gemini-4-argon' }).catch((error: unknown) => error);
    expect(saved).toBeInstanceOf(HarnessResolutionError);
    expect((saved as Error).message).toBe(`${reason} Settings → Providers → Google still selects pi: choose Default (Antigravity) there.`);
    // The saved setting does not taint an explicit Antigravity pick.
    await expect(resolveHarness({ explicit: 'antigravity', model: 'gemini-4-argon' })).resolves.toBe('antigravity');

    setConfig({});
    const explicit = await resolveHarness({ explicit: 'claude-code', model: 'gemini-4-argon' }).catch((error: unknown) => error);
    expect((explicit as Error).message).toBe(reason);
    await expect(resolveHarness({ model: 'gemini-3.5-flash-lite' })).rejects.toThrow('Antigravity does not serve gemini-3.5-flash-lite');
  });

  it('rejects unknown model ids before choosing a harness', async () => {
    const { resolveHarness } = await loadSubject();

    await expect(resolveHarness({ model: 'glm5.2' })).rejects.toThrow('Unknown model "glm5.2". Did you mean "glm-5.2"?');
    expect(mocks.canUseHarness).not.toHaveBeenCalled();
    expect(mocks.resolveHarnessBinary).not.toHaveBeenCalled();
  });

  it('passes an explicit harness winner through the harness policy gate', async () => {
    mocks.getProviderAuthMode.mockResolvedValue('subscription');
    mocks.canUseHarness.mockReturnValue({ allowed: false, reason: 'blocked' });
    const { resolveHarness } = await loadSubject();

    await expect(resolveHarness({ explicit: 'ohmypi', model: 'claude-sonnet-4-6' })).rejects.toThrow('blocked');

    expect(mocks.canUseHarness).toHaveBeenCalledWith('ohmypi', 'claude-sonnet-4-6', 'subscription', {});
    expect(mocks.resolveHarnessBinary).not.toHaveBeenCalled();
  });

  it('falls back to claude-code when a native model’s provider-default harness is policy-denied (only after checking the fallback)', async () => {
    mocks.getProviderAuthMode.mockResolvedValue('subscription');
    mocks.canUseHarness
      .mockReturnValueOnce({ allowed: false, reason: 'pi denied' })
      .mockReturnValueOnce({ allowed: true });
    // anthropic's per-provider default is set to pi; pi is denied → since claude-code is
    // anthropic's NATIVE harness, falling back to it is safe.
    setConfig({ providerHarnesses: { anthropic: 'ohmypi' } });
    const { resolveHarness } = await loadSubject();

    await expect(resolveHarness({ model: 'claude-sonnet-4-6' })).resolves.toBe('claude-code');

    expect(mocks.canUseHarness).toHaveBeenNthCalledWith(1, 'ohmypi', 'claude-sonnet-4-6', 'subscription', {});
    expect(mocks.canUseHarness).toHaveBeenNthCalledWith(2, 'claude-code', 'claude-sonnet-4-6', 'subscription');
    expect(warnSpy).toHaveBeenCalledWith('harness ohmypi denied for anthropic: pi denied — falling back to native claude-code');
  });

  it('does not fall back when the model itself is denied by auth policy', async () => {
    mocks.getProviderAuthMode.mockResolvedValue('api-key');
    const { resolveHarness } = await loadSubject();

    await expect(resolveHarness({ model: 'gpt-5.5' })).rejects.toThrow('needs a ChatGPT/Codex subscription sign-in');

    expect(mocks.canUseHarness).not.toHaveBeenCalled();
    expect(mocks.resolveHarnessBinary).not.toHaveBeenCalled();
  });

  it('refuses to silently fall back to claude-code when a non-native model’s harness binary is missing (PAN-1871)', async () => {
    setBinaryAvailable(false);
    const { resolveHarness } = await loadSubject();
    setConfig({});

    // gpt-5.5 routes through codex (a CLIProxy/non-native model); a missing codex
    // binary must fail loudly rather than degrade onto claude-code/CLIProxy.
    await expect(resolveHarness({ model: 'gpt-5.5' })).rejects.toThrow('has no installed codex binary at spawn');

    expect(mocks.resolveHarnessBinary).toHaveBeenCalledWith('codex', undefined);
  });

  it('logs the built-in provider-default notice once per provider', async () => {
    const { resolveHarness } = await loadSubject();
    setConfig({});

    await resolveHarness({ model: 'gpt-5.5' });
    await resolveHarness({ model: 'gpt-5.4' });
    await resolveHarness({ model: 'kimi-k2.6' });

    expect(infoSpy).toHaveBeenCalledTimes(2);
    expect(infoSpy).toHaveBeenNthCalledWith(1, 'harness codex chosen by provider default — override in Settings → Providers');
    expect(infoSpy).toHaveBeenNthCalledWith(2, 'harness kimi-code chosen by provider default — override in Settings → Providers');
  });
});
