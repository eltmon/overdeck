import { describe, expect, it, vi, beforeEach } from 'vitest';

const policyMocks = vi.hoisted(() => ({
  canUseHarness: vi.fn(),
  canUseModelWithAuth: vi.fn(() => ({ allowed: true })),
}));
const codexPolicyMocks = vi.hoisted(() => ({
  resolveCodexPolicyContext: vi.fn(async () => ({})),
}));
const providerMocks = vi.hoisted(() => ({
  getBuiltInDefaultHarness: vi.fn(),
  getProviderForModel: vi.fn(),
}));
const configMock = vi.hoisted(() => ({ loadConfigSync: vi.fn(() => ({ config: {} })) }));
const binaryMocks = vi.hoisted(() => ({
  available: new Set(['omp', 'codex', 'kimi']),
  availablePaths: new Set<string>(),
  resolutions: [] as Array<{ harness: string; executablePath?: string }>,
}));

vi.mock('../harness-policy.js', () => ({
  canUseHarness: policyMocks.canUseHarness,
  canUseModelWithAuth: policyMocks.canUseModelWithAuth,
  googleHarnessRefusal: () => null,
  isGrokCliGeminiModel: () => false,
}));
vi.mock('../codex/policy-context.js', () => ({
  resolveCodexPolicyContext: codexPolicyMocks.resolveCodexPolicyContext,
}));
vi.mock('../providers.js', () => ({
  getBuiltInDefaultHarness: providerMocks.getBuiltInDefaultHarness,
  getProviderForModel: providerMocks.getProviderForModel,
}));
vi.mock('../config-yaml.js', () => ({ loadConfigSync: configMock.loadConfigSync }));
vi.mock('../agents.js', () => ({ getProviderAuthMode: vi.fn(async () => 'apikey') }));

beforeEach(() => {
  binaryMocks.available.clear();
  binaryMocks.available.add('omp');
  binaryMocks.available.add('codex');
  binaryMocks.available.add('kimi');
  binaryMocks.availablePaths.clear();
  binaryMocks.resolutions.length = 0;
  codexPolicyMocks.resolveCodexPolicyContext.mockReset();
  codexPolicyMocks.resolveCodexPolicyContext.mockResolvedValue({});
});

// Control shared harness-binary resolution so binary-gated harnesses can be
// tested without depending on the developer machine's installed CLIs.
vi.mock('../harness-binary.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../harness-binary.js')>();
  return {
    ...actual,
    resolveHarnessBinary: vi.fn(async (harness, options) => {
      const executablePath = options?.executablePath;
      binaryMocks.resolutions.push({ harness, executablePath });
      if (executablePath) {
        return binaryMocks.availablePaths.has(executablePath) ? executablePath : null;
      }
      const binary = actual.harnessBinaryName(harness);
      return binaryMocks.available.has(binary) ? `/usr/local/bin/${binary}` : null;
    }),
  };
});

describe('resolveHarness — PAN-1871: no silent CLIProxy fallback for non-native models', () => {
  beforeEach(async () => {
    process.env.NODE_ENV = 'test';
    policyMocks.canUseModelWithAuth.mockReturnValue({ allowed: true });
    configMock.loadConfigSync.mockReturnValue({ config: {} });
    const { resetHarnessResolveCachesForTests } = await import('../harness-resolve.js');
    resetHarnessResolveCachesForTests();
  });

  it('throws instead of silently using claude-code when pi is denied for a non-native (CLIProxy) model', async () => {
    // kimi → provider default pi; claude-code would route via CLIProxy (200k deadlock).
    providerMocks.getProviderForModel.mockReturnValue({ name: 'moonshot' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('pi');
    policyMocks.canUseHarness.mockImplementation((h: string) =>
      h === 'pi' ? { allowed: false, reason: 'pi denied' } : { allowed: true });

    const { resolveHarness } = await import('../harness-resolve.js');
    await expect(resolveHarness({ model: 'kimi-k2.7-code', role: 'work' }))
      .rejects.toThrow(/not native to claude-code/);
  });

  it('fails loudly when Kimi is configured for ACP but the kimi binary is missing', async () => {
    providerMocks.getProviderForModel.mockReturnValue({ name: 'kimi' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('claude-code');
    configMock.loadConfigSync.mockReturnValue({ config: { providerHarnesses: { kimi: 'acp' } } });
    policyMocks.canUseHarness.mockReturnValue({ allowed: true });
    binaryMocks.available.delete('kimi');

    const { resolveHarness } = await import('../harness-resolve.js');
    await expect(resolveHarness({ model: 'kimi-k2.7-code', role: 'work' }))
      .rejects.toThrow(/Harness acp.*no installed kimi binary.*refusing to silently fall back/);
  });

  it('returns ACP when Kimi is configured for ACP and the kimi binary is present', async () => {
    providerMocks.getProviderForModel.mockReturnValue({ name: 'kimi' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('claude-code');
    configMock.loadConfigSync.mockReturnValue({ config: { providerHarnesses: { kimi: 'acp' } } });
    policyMocks.canUseHarness.mockReturnValue({ allowed: true });

    const { resolveHarness } = await import('../harness-resolve.js');
    await expect(resolveHarness({ model: 'kimi-k2.7-code', role: 'work' })).resolves.toBe('acp');
  });

  it('isolates ACP availability cache entries by configured executable path', async () => {
    providerMocks.getProviderForModel.mockReturnValue({ name: 'kimi' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('claude-code');
    policyMocks.canUseHarness.mockReturnValue({ allowed: true });
    binaryMocks.availablePaths.add('/opt/kimi-a/bin/kimi');
    configMock.loadConfigSync.mockReturnValue({
      config: {
        providerHarnesses: { kimi: 'acp' },
        acp: { kimi: { binaryPath: '/opt/kimi-a/bin/kimi' } },
      },
    });

    const { resolveHarness } = await import('../harness-resolve.js');
    await expect(resolveHarness({ model: 'kimi-k2.7-code', role: 'work' })).resolves.toBe('acp');

    configMock.loadConfigSync.mockReturnValue({
      config: {
        providerHarnesses: { kimi: 'acp' },
        acp: { kimi: { binaryPath: '/opt/kimi-b/bin/kimi' } },
      },
    });
    await expect(resolveHarness({ model: 'kimi-k2.7-code', role: 'work' })).rejects.toThrow(
      'Fix the configured executable path /opt/kimi-b/bin/kimi and retry',
    );

    expect(binaryMocks.resolutions).toEqual([
      { harness: 'acp', executablePath: '/opt/kimi-a/bin/kimi' },
      { harness: 'acp', executablePath: '/opt/kimi-b/bin/kimi' },
    ]);
  });

  it('still falls back to claude-code when a native (Anthropic) model has its resolved harness denied', async () => {
    // anthropic model with a per-provider default of pi; pi denied → fallback to native
    // claude-code is safe (claude-code IS anthropic's native harness).
    providerMocks.getProviderForModel.mockReturnValue({ name: 'anthropic' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('claude-code');
    configMock.loadConfigSync.mockReturnValue({ config: { providerHarnesses: { anthropic: 'pi' } } });
    policyMocks.canUseHarness.mockImplementation((h: string) =>
      h === 'claude-code' ? { allowed: true } : { allowed: false, reason: 'pi denied' });

    const { resolveHarness } = await import('../harness-resolve.js');
    await expect(resolveHarness({ model: 'claude-sonnet-4-6' })).resolves.toBe('claude-code');
  });
});

describe('resolveHarness — PAN-1984 + explicit-pick refinement: provider default unless an explicit pick arrives', () => {
  beforeEach(async () => {
    process.env.NODE_ENV = 'test';
    policyMocks.canUseModelWithAuth.mockReturnValue({ allowed: true });
    policyMocks.canUseHarness.mockReturnValue({ allowed: true });
    configMock.loadConfigSync.mockReturnValue({ config: {} });
    const { resetHarnessResolveCachesForTests } = await import('../harness-resolve.js');
    resetHarnessResolveCachesForTests();
  });

  it('ignores a per-role harness override — the provider default wins', async () => {
    // anthropic model, provider default claude-code, role config tries to force pi.
    // Provider-default-only: the role harness is ignored, harness follows the provider.
    providerMocks.getProviderForModel.mockReturnValue({ name: 'anthropic' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('claude-code');
    configMock.loadConfigSync.mockReturnValue({ config: { roles: { work: { harness: 'pi' } } } });

    const { resolveHarness } = await import('../harness-resolve.js');
    await expect(resolveHarness({ model: 'claude-sonnet-4-6', role: 'work' })).resolves.toBe('claude-code');
  });

  it('honors an explicit per-spawn harness pick when policy allows it', async () => {
    // 2026-08-02 refinement: surfaces that let the operator pick the harness
    // directly (the model picker's harness-labeled rows) pass `explicit`, and
    // silently discarding it would launch a harness the operator did not pick.
    providerMocks.getProviderForModel.mockReturnValue({ name: 'anthropic' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('claude-code');
    configMock.loadConfigSync.mockReturnValue({ config: {} });

    const { resolveHarness } = await import('../harness-resolve.js');
    await expect(resolveHarness({ model: 'claude-sonnet-4-6', explicit: 'ohmypi' })).resolves.toBe('ohmypi');
  });

  it('an explicit pick beats the configured provider default', async () => {
    // anthropic provider configured to claude-code; an explicit ohmypi pick from
    // a policy-allowed surface wins over the provider default.
    providerMocks.getProviderForModel.mockReturnValue({ name: 'anthropic' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('claude-code');
    configMock.loadConfigSync.mockReturnValue({ config: { providerHarnesses: { anthropic: 'claude-code' } } });

    const { resolveHarness } = await import('../harness-resolve.js');
    await expect(resolveHarness({ model: 'claude-sonnet-4-6', explicit: 'ohmypi', role: 'work' })).resolves.toBe('ohmypi');
  });

  it('honors an explicit kimi-code pick for a native Kimi id even when the provider default is claude-code', async () => {
    providerMocks.getProviderForModel.mockReturnValue({ name: 'kimi' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('kimi-code');
    configMock.loadConfigSync.mockReturnValue({ config: { providerHarnesses: { kimi: 'claude-code' } } });

    const { resolveHarness } = await import('../harness-resolve.js');
    await expect(resolveHarness({ model: 'kimi-code/k3', explicit: 'kimi-code' })).resolves.toBe('kimi-code');
  });

  it('honors an explicit claude-code pick when the provider default is kimi-code', async () => {
    providerMocks.getProviderForModel.mockReturnValue({ name: 'kimi' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('kimi-code');
    configMock.loadConfigSync.mockReturnValue({ config: { providerHarnesses: { kimi: 'kimi-code' } } });

    const { resolveHarness } = await import('../harness-resolve.js');
    await expect(resolveHarness({ model: 'k3', explicit: 'claude-code' })).resolves.toBe('claude-code');
  });

  it('throws when an explicit pick is policy-denied — no silent reroute to the provider default', async () => {
    providerMocks.getProviderForModel.mockReturnValue({ name: 'openai' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('codex');
    policyMocks.canUseHarness.mockImplementation((h: string) =>
      h === 'acp' ? { allowed: false, reason: 'ACP is Kimi-only' } : { allowed: true });

    const { resolveHarness } = await import('../harness-resolve.js');
    await expect(resolveHarness({ model: 'gpt-5.6-sol', explicit: 'acp' }))
      .rejects.toThrow(/Harness acp denied for gpt-5\.6-sol.*refusing to silently reroute an explicit harness pick/);
  });

  it('throws when an explicit pick has no installed binary — no silent reroute', async () => {
    providerMocks.getProviderForModel.mockReturnValue({ name: 'kimi' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('claude-code');
    binaryMocks.available.delete('kimi');

    const { resolveHarness } = await import('../harness-resolve.js');
    await expect(resolveHarness({ model: 'kimi-code/k3', explicit: 'kimi-code' }))
      .rejects.toThrow(/Harness kimi-code.*no installed kimi binary.*refusing to silently fall back/);
  });

  it('returns the pick with deferReadiness, and finds the program once it is installed (PAN-8169)', async () => {
    providerMocks.getProviderForModel.mockReturnValue({ name: 'kimi' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('claude-code');
    policyMocks.canUseHarness.mockReturnValue({ allowed: true });
    binaryMocks.available.delete('kimi');

    const { resolveHarness } = await import('../harness-resolve.js');
    const pick = { model: 'kimi-code/k3', explicit: 'kimi-code' as const };
    await expect(resolveHarness({ ...pick, deferReadiness: true })).resolves.toBe('kimi-code');
    await expect(resolveHarness(pick)).rejects.toThrow(/no installed kimi binary/);
    binaryMocks.available.add('kimi');
    await expect(resolveHarness(pick)).resolves.toBe('kimi-code');
  });

  it('still falls back to claude-code with deferReadiness when nobody picked the harness', async () => {
    providerMocks.getProviderForModel.mockReturnValue({ name: 'anthropic' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('claude-code');
    configMock.loadConfigSync.mockReturnValue({ config: { providerHarnesses: { anthropic: 'ohmypi' } } });
    policyMocks.canUseHarness.mockReturnValue({ allowed: true });
    binaryMocks.available.delete('omp');

    const { resolveHarness } = await import('../harness-resolve.js');
    await expect(resolveHarness({ model: 'claude-sonnet-5-6', deferReadiness: true })).resolves.toBe('claude-code');
  });

  it('counts a signed-out Codex account as unknown with deferReadiness', async () => {
    providerMocks.getProviderForModel.mockReturnValue({ name: 'openai' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('codex');
    policyMocks.canUseHarness.mockReturnValue({ allowed: true });
    const { getProviderAuthMode } = await import('../agents.js');
    vi.mocked(getProviderAuthMode).mockResolvedValueOnce('api-key').mockResolvedValueOnce('api-key');

    const { resolveHarness } = await import('../harness-resolve.js');
    await resolveHarness({ model: 'gpt-5.5' });
    expect(policyMocks.canUseModelWithAuth).toHaveBeenLastCalledWith('gpt-5.5', 'api-key');
    await expect(resolveHarness({ model: 'gpt-5.5', deferReadiness: true })).resolves.toBe('codex');
    expect(policyMocks.canUseModelWithAuth).toHaveBeenLastCalledWith('gpt-5.5', undefined);
  });

  it('keeps the API key with deferReadiness for a model that no sign-in serves (PAN-8474)', async () => {
    providerMocks.getProviderForModel.mockReturnValue({ name: 'openai' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('codex');
    policyMocks.canUseHarness.mockReturnValue({ allowed: true });
    const { getProviderAuthMode } = await import('../agents.js');
    vi.mocked(getProviderAuthMode).mockResolvedValueOnce('api-key');

    const { resolveHarness } = await import('../harness-resolve.js');
    await expect(resolveHarness({ model: 'gpt-5.6-sol', deferReadiness: true })).resolves.toBe('codex');
    expect(policyMocks.canUseModelWithAuth).toHaveBeenLastCalledWith('gpt-5.6-sol', 'api-key');
  });

  it('throws when the provider default is claude-code but policy denies it for a kimi-code/* native id', async () => {
    // 2026-08-02 id-space rule: kimi-code/* ids exist only in the native kimi
    // CLI catalog. A role config pairing one with a claude-code provider
    // default must fail loud, not launch claude-code with a model id the
    // Anthropic-compatible endpoint cannot serve.
    providerMocks.getProviderForModel.mockReturnValue({ name: 'kimi' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('kimi-code');
    configMock.loadConfigSync.mockReturnValue({ config: { providerHarnesses: { kimi: 'claude-code' } } });
    policyMocks.canUseHarness.mockImplementation((h: string, m: string) =>
      m.startsWith('kimi-code/') && h !== 'kimi-code' && h !== 'acp'
        ? { allowed: false, reason: 'kimi-code/* ids exist only in the native catalog' }
        : { allowed: true });

    const { resolveHarness } = await import('../harness-resolve.js');
    await expect(resolveHarness({ model: 'kimi-code/k3', role: 'work' }))
      .rejects.toThrow(/Harness claude-code denied for kimi-code\/k3.*refusing to silently fall back/);
  });

  it.each(['k3', 'k3[1m]'])('routes Kimi %s through the claude-code provider default', async (model) => {
    providerMocks.getProviderForModel.mockReturnValue({ name: 'kimi' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('claude-code');

    const { resolveHarness } = await import('../harness-resolve.js');
    await expect(resolveHarness({ model, role: 'work' })).resolves.toBe('claude-code');
  });

  it('AC(PAN-1989): provider that previously defaulted to pi now resolves to ohmypi via built-in default', async () => {
    // Mechanism test: resolveHarness returns whatever getBuiltInDefaultHarness gives.
    // The built-in default is mocked here, so this exercises the flow-through, not a
    // real provider value. (Kimi's real default has since moved to claude-code —
    // PAN-2102 — but the ohmypi flow-through still holds for google/zai/minimax/etc.)
    providerMocks.getProviderForModel.mockReturnValue({ name: 'kimi' });
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('ohmypi');
    configMock.loadConfigSync.mockReturnValue({ config: {} });

    // Mock policy to allow ohmypi (kimi is non-Anthropic, so no ToS block).
    vi.mocked(await import('../harness-policy.js')).canUseHarness = vi.fn(() => ({ allowed: true }));

    const { resolveHarness } = await import('../harness-resolve.js');
    // child_process.exec is mocked above to make `command -v omp` succeed,
    // so hasHarnessBinary('ohmypi') returns true and resolveHarness reaches
    // `return winner` — confirming the built-in default is 'ohmypi', not 'pi'.
    await expect(resolveHarness({ model: 'kimi-k2.7-code' })).resolves.toBe('ohmypi');
  });
});

describe('resolveHarness — codex policy context (PAN-4363)', () => {
  beforeEach(async () => {
    process.env.NODE_ENV = 'test';
    // An earlier test in this file (AC(PAN-1989)) reassigns the mocked
    // module's canUseHarness export directly, detaching it from
    // policyMocks.canUseHarness. Restore the shared mock so it drives the
    // module again.
    vi.mocked(await import('../harness-policy.js')).canUseHarness = policyMocks.canUseHarness;
    policyMocks.canUseHarness.mockReset();
    policyMocks.canUseModelWithAuth.mockReturnValue({ allowed: true });
    configMock.loadConfigSync.mockReturnValue({ config: {} });
    providerMocks.getProviderForModel.mockReturnValue({ name: 'openai' });
    const { resetHarnessResolveCachesForTests } = await import('../harness-resolve.js');
    resetHarnessResolveCachesForTests();
  });

  it('passes the resolved policy context to canUseHarness for an explicit codex pick', async () => {
    codexPolicyMocks.resolveCodexPolicyContext.mockResolvedValue({ codexCliVersion: '0.153.4' });
    policyMocks.canUseHarness.mockReturnValue({ allowed: true });

    const { resolveHarness } = await import('../harness-resolve.js');
    await resolveHarness({ explicit: 'codex', model: 'gpt-6-luna', role: 'work' });

    expect(codexPolicyMocks.resolveCodexPolicyContext).toHaveBeenCalledWith('codex', 'gpt-6-luna', 'apikey');
    expect(policyMocks.canUseHarness).toHaveBeenCalledWith('codex', 'gpt-6-luna', 'apikey', { codexCliVersion: '0.153.4' });
  });

  it('rejects with HarnessResolutionError carrying the policy reason for an explicit codex pick', async () => {
    codexPolicyMocks.resolveCodexPolicyContext.mockResolvedValue({ codexCliVersion: '0.153.4' });
    policyMocks.canUseHarness.mockReturnValue({ allowed: false, reason: 'needs Codex CLI 0.156.1' });

    const { resolveHarness } = await import('../harness-resolve.js');
    const error = await resolveHarness({ explicit: 'codex', model: 'gpt-6-luna', role: 'work' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'HarnessResolutionError' });
    expect((error as Error).message).toContain('needs Codex CLI 0.156.1');
  });

  it('rejects with HarnessResolutionError carrying the policy reason for a provider-default codex pick', async () => {
    providerMocks.getBuiltInDefaultHarness.mockReturnValue('codex');
    codexPolicyMocks.resolveCodexPolicyContext.mockResolvedValue({ codexCliVersion: '0.153.4' });
    policyMocks.canUseHarness.mockReturnValue({ allowed: false, reason: 'needs Codex CLI 0.156.1' });

    const { resolveHarness } = await import('../harness-resolve.js');
    const error = await resolveHarness({ model: 'gpt-6-luna', role: 'work' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'HarnessResolutionError' });
    expect((error as Error).message).toContain('needs Codex CLI 0.156.1');
  });

  it('resolves codex when the policy allows it', async () => {
    codexPolicyMocks.resolveCodexPolicyContext.mockResolvedValue({ codexCliVersion: '0.158.0' });
    policyMocks.canUseHarness.mockReturnValue({ allowed: true });

    const { resolveHarness } = await import('../harness-resolve.js');
    await expect(resolveHarness({ explicit: 'codex', model: 'gpt-6-luna', role: 'work' })).resolves.toBe('codex');
  });
});
