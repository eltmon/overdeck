import { describe, expect, it } from 'vitest'
import { ANTIGRAVITY_MODEL_BLOCK_REASON, canUseHarness, googleHarnessRefusal, PI_ANTHROPIC_SUBSCRIPTION_BLOCK_REASON, POLICY_RUNTIME_NAMES, PRIME_AGENT_ANTHROPIC_SUBSCRIPTION_BLOCK_REASON } from '../harness-policy.js'
import { getProviderForModel } from '../providers.js'
import type { RuntimeName } from '../runtimes/types.js'
import type { AuthMode } from '../subscription-types.js'

// One representative model id per provider that getProviderForModel() resolves
// today. Keeping these explicit guards us against silent provider re-routing.
// gpt-5.4 is used (not gpt-5.5) because gpt-5.5 has its own auth-mode rule
// (subscription-only) that the matrix below does not cover; gpt-5.5 is
// validated by its own dedicated test.
const MODEL_BY_PROVIDER = {
  anthropic: 'claude-sonnet-4-6',
  openai: 'gpt-5.4',
  minimax: 'minimax-m2.7',
  openrouter: 'qwen/qwen3.6-plus:free',
} as const

const HARNESSES: Array<RuntimeName | 'pi'> = ['claude-code', 'pi', 'ohmypi', 'codex', 'acp', 'kimi-code']
const HARNESSES_WITHOUT_ACP = HARNESSES.filter((harness) => harness !== 'acp' && harness !== 'kimi-code')
const PROVIDERS = Object.keys(MODEL_BY_PROVIDER) as Array<keyof typeof MODEL_BY_PROVIDER>
const AUTH_MODES: Array<AuthMode | undefined> = ['api-key', 'subscription', undefined]

describe('canUseHarness', () => {
  it('AC(PAN-1989): blocks ohmypi + Anthropic + subscription with a non-empty human-readable reason', () => {
    const decision = canUseHarness('ohmypi', MODEL_BY_PROVIDER.anthropic, 'subscription')
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toBeTruthy()
    expect(decision.reason!.length).toBeGreaterThan(20)
    expect(decision.reason!.toLowerCase()).toContain('ohmypi')
    expect(decision.reason!.toLowerCase()).toContain('anthropic')
  })

  it('AC(PAN-2528): ohmypi + Anthropic + subscription reason names the Claude Code subscription Terms of Service', () => {
    const decision = canUseHarness('ohmypi', MODEL_BY_PROVIDER.anthropic, 'subscription')
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toContain('Terms of Service')
  })

  it('AC(PAN-2528): the ohmypi subscription-block reason still tells the user how to proceed', () => {
    const decision = canUseHarness('ohmypi', MODEL_BY_PROVIDER.anthropic, 'subscription')
    const reason = decision.reason!.toLowerCase()
    expect(reason).toContain('api-key')
    expect(reason).toContain('non-anthropic')
  })

  it('allows ohmypi + Anthropic + api-key', () => {
    expect(canUseHarness('ohmypi', MODEL_BY_PROVIDER.anthropic, 'api-key')).toEqual({ allowed: true })
  })

  it('allows ohmypi + Anthropic + undefined authMode (no subscription engaged)', () => {
    expect(canUseHarness('ohmypi', MODEL_BY_PROVIDER.anthropic, undefined)).toEqual({ allowed: true })
  })

  it.each(['openai', 'minimax', 'openrouter'] as const)(
    'allows ohmypi + non-Anthropic (%s) on every authMode',
    provider => {
      const model = MODEL_BY_PROVIDER[provider]
      for (const authMode of AUTH_MODES) {
        expect(canUseHarness('ohmypi', model, authMode)).toEqual({ allowed: true })
      }
    },
  )

  it.each(PROVIDERS)('allows claude-code + %s on every authMode, except OpenAI with an API key', provider => {
    const model = MODEL_BY_PROVIDER[provider]
    for (const authMode of AUTH_MODES) {
      if (provider === 'openai' && authMode === 'api-key') continue
      expect(canUseHarness('claude-code', model, authMode)).toEqual({ allowed: true })
    }
  })

  it.each(PROVIDERS)('allows codex + %s on every authMode', provider => {
    const model = MODEL_BY_PROVIDER[provider]
    for (const authMode of AUTH_MODES) {
      expect(canUseHarness('codex', model, authMode)).toEqual({ allowed: true })
    }
  })

  it.each(PROVIDERS)('gives pi + %s the same allow/block cell as ohmypi on every authMode (PAN-5212)', provider => {
    const model = MODEL_BY_PROVIDER[provider]
    for (const authMode of AUTH_MODES) {
      expect(canUseHarness('pi', model, authMode).allowed).toBe(canUseHarness('ohmypi', model, authMode).allowed)
    }
  })

  it('explicitly allows canUseHarness("codex", ...) — no ToS block', () => {
    expect(canUseHarness('codex', MODEL_BY_PROVIDER.anthropic, 'subscription')).toEqual({ allowed: true })
    expect(canUseHarness('codex', MODEL_BY_PROVIDER.openai, 'api-key')).toEqual({ allowed: true })
    expect(canUseHarness('codex', MODEL_BY_PROVIDER.anthropic, undefined)).toEqual({ allowed: true })
  })

  it('allows ACP + Kimi under API-key and subscription-backed OAuth auth', () => {
    expect(canUseHarness('acp', 'kimi-k2.7-code', 'api-key')).toEqual({ allowed: true })
    expect(canUseHarness('acp', 'kimi-k2.7-code', 'subscription')).toEqual({ allowed: true })
  })

  it.each(PROVIDERS)('blocks ACP + unsupported %s provider', (provider) => {
    const decision = canUseHarness('acp', MODEL_BY_PROVIDER[provider], 'subscription')
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toContain('Kimi')
  })

  it('allows Kimi Code + Kimi under API-key and subscription-backed OAuth auth', () => {
    expect(canUseHarness('kimi-code', 'kimi-k2.7-code', 'api-key')).toEqual({ allowed: true })
    expect(canUseHarness('kimi-code', 'kimi-k2.7-code', 'subscription')).toEqual({ allowed: true })
  })

  it.each(PROVIDERS)('blocks Kimi Code + unsupported %s provider', (provider) => {
    const decision = canUseHarness('kimi-code', MODEL_BY_PROVIDER[provider], 'subscription')
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toContain('Kimi')
  })

  it('never coerces the harness for a blocked kimi-code + non-Kimi model combination', () => {
    const decision = canUseHarness('kimi-code', MODEL_BY_PROVIDER.openai, 'api-key')
    expect(decision).toEqual({
      allowed: false,
      reason: 'The Kimi Code harness runs Kimi (Moonshot) models only. Pick a Kimi model, or use the model\'s supported harness.',
    })
  })

  it.each(['claude-code', 'codex', 'ohmypi', 'pi'] as const)(
    'blocks %s + a kimi-code/* native-catalog id (2026-08-02 id-space correctness)',
    (harness) => {
      const decision = canUseHarness(harness, 'kimi-code/k3', 'api-key')
      expect(decision.allowed).toBe(false)
      expect(decision.reason).toContain('kimi-code/*')
      expect(decision.reason).toContain('native Kimi Code CLI catalog')
    },
  )

  it('allows kimi-code and acp + a kimi-code/* native-catalog id', () => {
    expect(canUseHarness('kimi-code', 'kimi-code/k3', 'api-key')).toEqual({ allowed: true })
    expect(canUseHarness('acp', 'kimi-code/k3', 'api-key')).toEqual({ allowed: true })
    expect(canUseHarness('kimi-code', 'kimi-code/kimi-for-coding', undefined)).toEqual({ allowed: true })
  })

  it('still allows claude-code + bare Kimi ids (they translate into the native catalog, never back)', () => {
    expect(canUseHarness('claude-code', 'k3', 'api-key')).toEqual({ allowed: true })
    expect(canUseHarness('claude-code', 'k3[1m]', undefined)).toEqual({ allowed: true })
    expect(canUseHarness('kimi-code', 'k3', 'api-key')).toEqual({ allowed: true })
    expect(canUseHarness('acp', 'k3', 'api-key')).toEqual({ allowed: true })
  })

  it.each(['gpt-5.4', 'gpt-5.6-sol', 'gpt-6.2-sol'])('refuses claude-code + %s with an API key and names what runs it (PAN-8474)', model => {
    expect(canUseHarness('claude-code', model, 'api-key')).toEqual({
      allowed: false,
      reason: 'Claude Code runs OpenAI models only with a ChatGPT subscription sign-in. Sign in under Settings → Providers → OpenAI, or use Codex, Pi, Oh My Pi or Prime Agent with your API key.',
    })
    for (const harness of ['codex', 'pi', 'ohmypi', 'prime-agent'] as const) {
      expect(canUseHarness(harness, model, 'api-key')).toEqual({ allowed: true })
    }
  })

  it('blocks gpt-5.5 + api-key on every harness (subscription-only model)', () => {
    for (const harness of HARNESSES) {
      const decision = canUseHarness(harness, 'gpt-5.5', 'api-key')
      expect(decision.allowed).toBe(false)
      expect(decision.reason).toBeTruthy()
      expect(decision.reason!.toLowerCase()).toContain('subscription')
    }
  })

  it('allows gpt-5.5 + subscription on every supported non-ACP harness', () => {
    for (const harness of HARNESSES_WITHOUT_ACP) {
      expect(canUseHarness(harness, 'gpt-5.5', 'subscription')).toEqual({ allowed: true })
    }
  })

  it('allows gpt-5.5 + undefined authMode on every supported non-ACP harness', () => {
    for (const harness of HARNESSES_WITHOUT_ACP) {
      expect(canUseHarness(harness, 'gpt-5.5', undefined)).toEqual({ allowed: true })
    }
  })

  it.each(['gpt-5.6-luna', 'gpt-5.6-luna[372k]'] as const)(
    'blocks %s + api-key on every harness (subscription-only model)',
    (model) => {
      for (const harness of HARNESSES) {
        const decision = canUseHarness(harness, model, 'api-key')
        expect(decision.allowed).toBe(false)
        expect(decision.reason).toBeTruthy()
        expect(decision.reason!.toLowerCase()).toContain('subscription')
      }
    },
  )

  // GPT-6 Sol/Luna publish API pricing and report supported_in_api true in the
  // Codex catalog, so (like gpt-6-astra) they are NOT subscription-only.
  it.each(['gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra'] as const)(
    'allows %s + api-key on the codex harness (published API model)',
    (model) => {
      expect(canUseHarness('codex', model, 'api-key')).toEqual({ allowed: true })
      expect(canUseHarness('codex', model, 'subscription')).toEqual({ allowed: true })
    },
  )

  it.each([
    ['gpt-5.6-sol', 'GPT-5.6 Sol', 'GPT-6.2 Sol'],
    ['gpt-5.6-sol[372k]', 'GPT-5.6 Sol', 'GPT-6.2 Sol'],
    ['gpt-5.6-terra', 'GPT-5.6 Terra', 'GPT-6.1 Terra'],
    ['gpt-5.6-terra[372k]', 'GPT-5.6 Terra', 'GPT-6.1 Terra'],
  ] as const)('runs %s with an API key only (PAN-8044)', (model, name, successor) => {
    for (const harness of HARNESSES_WITHOUT_ACP) {
      if (harness !== 'claude-code') expect(canUseHarness(harness, model, 'api-key')).toEqual({ allowed: true })
      expect(canUseHarness(harness, model, 'subscription')).toEqual({
        allowed: false,
        reason: `OpenAI no longer serves ${name} with a ChatGPT sign-in (since 2026-12-02). Use ${successor}, or an OpenAI API key.`,
      })
    }
  })

  it.each(['gpt-5.6-luna', 'gpt-5.6-luna[372k]'] as const)(
    'allows %s + subscription on every supported non-ACP harness',
    (model) => {
      for (const harness of HARNESSES_WITHOUT_ACP) {
        expect(canUseHarness(harness, model, 'subscription')).toEqual({ allowed: true })
      }
    },
  )

  it.each(['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'] as const)(
    'allows %s + undefined authMode on every supported non-ACP harness',
    (model) => {
      for (const harness of HARNESSES_WITHOUT_ACP) {
        expect(canUseHarness(harness, model, undefined)).toEqual({ allowed: true })
      }
    },
  )

  it('covers the full 6 x 4 x 3 matrix including Kimi-only ACP and Kimi Code policy', () => {
    const cells: Array<{ harness: RuntimeName | 'pi'; provider: string; authMode: AuthMode | undefined; allowed: boolean }> = []
    for (const harness of HARNESSES) {
      for (const provider of PROVIDERS) {
        for (const authMode of AUTH_MODES) {
          const isBlockedCell =
            ((harness === 'ohmypi' || harness === 'pi') && provider === 'anthropic' && authMode === 'subscription')
            || (harness === 'claude-code' && provider === 'openai' && authMode === 'api-key')
            || harness === 'acp'
            || harness === 'kimi-code'
          cells.push({ harness, provider, authMode, allowed: !isBlockedCell })
        }
      }
    }
    expect(cells).toHaveLength(6 * 4 * 3)
    for (const cell of cells) {
      const model = MODEL_BY_PROVIDER[cell.provider as keyof typeof MODEL_BY_PROVIDER]
      const decision = canUseHarness(cell.harness, model, cell.authMode)
      expect(
        decision.allowed,
        `${cell.harness} / ${cell.provider} / ${cell.authMode ?? 'unset'} should be ${cell.allowed ? 'allowed' : 'blocked'}`,
      ).toBe(cell.allowed)
      if (!cell.allowed) {
        expect(decision.reason, 'blocked cell must carry a reason').toBeTruthy()
      }
    }
  })

  it('denies a harness with no policy decision instead of allowing it by default', () => {
    for (const authMode of AUTH_MODES) {
      for (const model of Object.values(MODEL_BY_PROVIDER)) {
        const decision = canUseHarness('future-harness' as RuntimeName, model, authMode)
        expect(decision.allowed, `${model} / ${authMode ?? 'unset'}`).toBe(false)
        expect(decision.reason).toContain('no harness-policy decision')
      }
    }
  })

  it('AC-2(PAN-3668): blocks prime-agent + Anthropic + subscription with the Terms-of-Service reason', () => {
    const decision = canUseHarness('prime-agent', MODEL_BY_PROVIDER.anthropic, 'subscription')
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toBe(PRIME_AGENT_ANTHROPIC_SUBSCRIPTION_BLOCK_REASON)
    expect(decision.reason).toContain('Terms of Service')
    expect(decision.reason).toContain('Prime Agent')
    expect(decision.reason!.toLowerCase()).toContain('api-key')
  })

  it('AC-2(PAN-3668): allows prime-agent + Anthropic + api-key and non-Anthropic providers under any auth', () => {
    expect(canUseHarness('prime-agent', MODEL_BY_PROVIDER.anthropic, 'api-key')).toEqual({ allowed: true })
    expect(canUseHarness('prime-agent', MODEL_BY_PROVIDER.anthropic, undefined)).toEqual({ allowed: true })
    for (const authMode of AUTH_MODES) {
      expect(canUseHarness('prime-agent', MODEL_BY_PROVIDER.openai, authMode)).toEqual({ allowed: true })
      expect(canUseHarness('prime-agent', MODEL_BY_PROVIDER.minimax, authMode)).toEqual({ allowed: true })
    }
  })

  it('keeps the model-level opencode, muse and kimi-code/* rules for prime-agent', () => {
    expect(canUseHarness('prime-agent', 'opencode/big-pickle', 'api-key').allowed).toBe(false)
    expect(canUseHarness('prime-agent', 'muse-spark-1.3', 'api-key').allowed).toBe(false)
    expect(canUseHarness('prime-agent', 'muse-ember-1.0', 'api-key').allowed).toBe(false)
    expect(canUseHarness('prime-agent', 'muse-wonder-full-1.0', 'api-key').allowed).toBe(false)
    expect(canUseHarness('prime-agent', 'kimi-code/k3', 'api-key').allowed).toBe(false)
  })

  it('blocks pi + Anthropic + subscription with its own Terms of Service reason (PAN-5212)', () => {
    expect(canUseHarness('pi', 'claude-sonnet-4-6', 'subscription')).toEqual({ allowed: false, reason: PI_ANTHROPIC_SUBSCRIPTION_BLOCK_REASON })
    expect(PI_ANTHROPIC_SUBSCRIPTION_BLOCK_REASON).toContain('pi cannot run Anthropic models')
    expect(canUseHarness('pi', 'claude-sonnet-4-6', 'api-key')).toEqual({ allowed: true })
  })

  it('gives every RuntimeName an explicit policy decision', () => {
    expect([...POLICY_RUNTIME_NAMES].sort()).toEqual(
      ['acp', 'antigravity', 'claude-code', 'codex', 'grok', 'kimi-code', 'muse', 'ohmypi', 'opencode', 'pi', 'prime-agent'],
    )
    for (const harness of POLICY_RUNTIME_NAMES) {
      for (const authMode of AUTH_MODES) {
        for (const model of [...Object.values(MODEL_BY_PROVIDER), 'k3', 'opencode/big-pickle', 'muse-spark-1.3', 'muse-ember-1.0', 'muse-wonder-full-1.0']) {
          const decision = canUseHarness(harness, model, authMode)
          expect(decision.reason ?? '', `${harness} / ${model}`).not.toContain('no harness-policy decision')
        }
      }
    }
  })
})

describe('Ollama harness pin (PAN-1641)', () => {
  it('allows ollama: models on claude-code', () => {
    expect(canUseHarness('claude-code', 'ollama:gemma4:12b', undefined).allowed).toBe(true)
  })

  it('blocks every other harness', () => {
    for (const harness of ['ohmypi', 'codex', 'acp', 'kimi-code', 'opencode', 'muse'] as RuntimeName[]) {
      expect(canUseHarness(harness, 'ollama:gemma4:12b', undefined).allowed).toBe(false)
    }
  })

  // The opencode and muse harnesses reject any foreign model in their own earlier
  // branches, so only the remaining harnesses reach the Ollama pin's message.
  it('names claude-code in the reason for the harnesses the Ollama pin owns', () => {
    for (const harness of ['ohmypi', 'codex', 'acp', 'kimi-code'] as RuntimeName[]) {
      const decision = canUseHarness(harness, 'ollama:gemma4:12b', undefined)
      expect(decision.allowed === false && decision.reason).toContain('claude-code')
    }
  })
})

describe('Grok Build harness pin (PAN-5078)', () => {
  const GROK_REASON = 'Grok Build model IDs require the Grok Build harness, and the Grok Build harness runs only grok/* models. Select a grok/* model.'

  it('allows grok/* models on the grok harness', () => {
    expect(canUseHarness('grok', 'grok/grok-4.6', undefined).allowed).toBe(true)
    expect(canUseHarness('grok', 'grok/grok-4.7-build-fast', 'subscription').allowed).toBe(true)
  })

  it('denies non-grok models on the grok harness', () => {
    expect(canUseHarness('grok', 'claude-sonnet-5-5', 'subscription')).toEqual({ allowed: false, reason: GROK_REASON })
    expect(canUseHarness('grok', 'grok-4.7', 'api-key')).toEqual({ allowed: false, reason: GROK_REASON })
  })

  it('denies grok/* models on every other harness', () => {
    for (const harness of ['claude-code', 'ohmypi', 'codex', 'acp', 'kimi-code', 'muse', 'prime-agent'] as RuntimeName[]) {
      expect(canUseHarness(harness, 'grok/grok-4.6', 'subscription')).toEqual({ allowed: false, reason: GROK_REASON })
    }
    // OpenCode's own clause runs first and names its own models.
    expect(canUseHarness('opencode', 'grok/grok-4.6', 'subscription').allowed).toBe(false)
  })
})

describe('Antigravity harness pin (PAN-5587 D9, PAN-6468 D5)', () => {
  it('allows the Google models agy serves on the antigravity harness', () => {
    expect(canUseHarness('antigravity', 'gemini-4-argon', undefined)).toEqual({ allowed: true })
    expect(canUseHarness('antigravity', 'gemini-3.1-pro-preview', 'api-key')).toEqual({ allowed: true })
    expect(canUseHarness('antigravity', 'gemini-4-carbon', 'api-key')).toEqual({ allowed: true })
    expect(canUseHarness('antigravity', 'gemini-4-neon', undefined)).toEqual({ allowed: true })
    expect(canUseHarness('antigravity', 'gemini-4-hydrogen', undefined)).toEqual({ allowed: true })
  })

  it('allows the two Claude ids agy serves in sign-in mode on the antigravity harness', () => {
    expect(canUseHarness('antigravity', 'claude-sonnet-5-5', 'subscription')).toEqual({ allowed: true })
    expect(canUseHarness('antigravity', 'claude-opus-5-5', 'subscription')).toEqual({ allowed: true })
  })

  it('denies every other model on the antigravity harness with the block reason', () => {
    expect(canUseHarness('antigravity', 'gpt-5.4', 'api-key')).toEqual({ allowed: false, reason: ANTIGRAVITY_MODEL_BLOCK_REASON })
    expect(canUseHarness('antigravity', 'claude-haiku-5-5', 'subscription')).toEqual({ allowed: false, reason: ANTIGRAVITY_MODEL_BLOCK_REASON })
    expect(ANTIGRAVITY_MODEL_BLOCK_REASON).toContain('gemini-4-carbon')
    expect(ANTIGRAVITY_MODEL_BLOCK_REASON).toContain('the models its CLI can serve')
  })
})

describe('Google models run only on Antigravity (PAN-7431)', () => {
  const LISTED = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-helium', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.1-pro-preview']
  // A retired id answers for the successor it runs on (PAN-8044); the reasons never offer it.
  const SERVED = ['gemini-4-argon', ...LISTED]
  const NOT_SERVED = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.1-flash-lite-preview', 'gemini-3-pro-preview', 'gemini-3-flash-preview', 'gemini-2.5-pro', 'gemini-2.5-flash']
  const WRONG_HARNESS = 'Gemini models run only through Antigravity. Select the Antigravity harness.'
  const notServed = (model: string) =>
    `Antigravity does not serve ${model}, and Gemini models run on no other harness. Select one of: ${LISTED.join(', ')}.`

  it('covers ids that all belong to the Google provider', () => {
    for (const model of [...SERVED, ...NOT_SERVED]) expect(getProviderForModel(model).name).toBe('google')
  })

  it.each(POLICY_RUNTIME_NAMES)('decides all 15 Google ids on %s under every auth mode', (harness) => {
    for (const authMode of AUTH_MODES) {
      for (const model of SERVED) {
        expect(canUseHarness(harness, model, authMode)).toEqual(
          harness === 'antigravity' ? { allowed: true } : { allowed: false, reason: WRONG_HARNESS },
        )
      }
      for (const model of NOT_SERVED) {
        expect(canUseHarness(harness, model, authMode)).toEqual({ allowed: false, reason: notServed(model) })
      }
    }
  })

  it('leaves OpenRouter Gemini ids and unknown ids to the other rules', () => {
    expect(googleHarnessRefusal('pi', 'google/gemini-3.1-pro-preview')).toBeNull()
    expect(googleHarnessRefusal('pi', 'claude-opus-5-5')).toBeNull()
    expect(googleHarnessRefusal('pi', 'not-a-model')).toBeNull()
  })
})

describe('Gemini models of the Grok CLI (PAN-8580)', () => {
  const WRONG_HARNESS = 'Gemini models run only through Antigravity. Select the Antigravity harness.'

  it.each(POLICY_RUNTIME_NAMES)('refuses a grok/gemini model on %s', (harness) => {
    for (const authMode of AUTH_MODES) {
      const decision = canUseHarness(harness, 'grok/gemini-3.1-pro', authMode)
      expect(decision.allowed).toBe(false)
      expect(decision.reason).toEqual(harness === 'antigravity'
        ? expect.stringContaining('Antigravity does not serve grok/gemini-3.1-pro')
        : WRONG_HARNESS)
    }
  })

  it('leaves the other models of the Grok CLI and OpenCode Gemini models as they were', () => {
    for (const model of ['grok/claude-opus-5-6', 'grok/gpt-6.2-sol', 'grok/grok-4.7', 'grok/auto']) {
      expect(canUseHarness('grok', model, 'subscription')).toEqual({ allowed: true })
    }
    expect(canUseHarness('opencode', 'opencode/gemini-3.1-pro', 'subscription')).toEqual({ allowed: true })
  })
})

describe('codex model client-version floor (PAN-4363)', () => {
  it('blocks gpt-6-luna under ChatGPT sign-in below the floor', () => {
    const decision = canUseHarness('codex', 'gpt-6-luna', 'subscription', { codexCliVersion: '0.153.4' })
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toContain('0.156.1')
    expect(decision.reason).toContain('0.153.4')
    expect(decision.reason).toContain('npm install -g @openai/codex')
  })

  it('names the checked binary and the command that updates it (PAN-6891)', () => {
    const decision = canUseHarness('codex', 'gpt-6.3-astra', 'subscription', {
      codexCliVersion: '0.157.1',
      codexBinaryPath: '/home/u/.local/bin/codex',
      codexUpdateCommand: '/home/u/.local/bin/codex update',
    })
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toContain('/home/u/.local/bin/codex is 0.157.1')
    expect(decision.reason).toContain('`/home/u/.local/bin/codex update`')
    expect(decision.reason).not.toContain('npm install -g')
  })

  it('blocks gpt-6-sol under ChatGPT sign-in below the floor', () => {
    const decision = canUseHarness('codex', 'gpt-6-sol', 'subscription', { codexCliVersion: '0.156.0' })
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toContain('0.156.1')
  })

  it.each(['0.158.0', '0.156.1'])('allows both floored models at or above the floor (%s)', (version) => {
    expect(canUseHarness('codex', 'gpt-6-luna', 'subscription', { codexCliVersion: version })).toEqual({ allowed: true })
    expect(canUseHarness('codex', 'gpt-6-sol', 'subscription', { codexCliVersion: version })).toEqual({ allowed: true })
  })

  it('allows api-key auth regardless of installed version', () => {
    expect(canUseHarness('codex', 'gpt-6-luna', 'api-key', { codexCliVersion: '0.153.4' })).toEqual({ allowed: true })
  })

  it('allows when no policy context is supplied', () => {
    expect(canUseHarness('codex', 'gpt-6-luna', 'subscription')).toEqual({ allowed: true })
  })

  it('allows a model without a floor at any installed version', () => {
    expect(canUseHarness('codex', 'gpt-6-astra', 'subscription', { codexCliVersion: '0.153.4' })).toEqual({ allowed: true })
  })

  it('blocks gpt-6.1-sol under ChatGPT sign-in below 0.159.0', () => {
    const decision = canUseHarness('codex', 'gpt-6.1-sol', 'subscription', { codexCliVersion: '0.158.0' })
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toContain('0.159.0')
    expect(decision.reason).toContain('npm install -g @openai/codex')
  })

  it('allows gpt-6.1-sol at 0.159.0', () => {
    expect(canUseHarness('codex', 'gpt-6.1-sol', 'subscription', { codexCliVersion: '0.159.0' })).toEqual({ allowed: true })
  })

  it('blocks gpt-6.1-terra under ChatGPT sign-in below 0.159.0', () => {
    const decision = canUseHarness('codex', 'gpt-6.1-terra', 'subscription', { codexCliVersion: '0.158.0' })
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toContain('0.159.0')
    expect(decision.reason).toContain('npm install -g @openai/codex')
  })

  it('allows gpt-6.1-terra at 0.159.0 and with api-key at any version', () => {
    expect(canUseHarness('codex', 'gpt-6.1-terra', 'subscription', { codexCliVersion: '0.159.0' })).toEqual({ allowed: true })
    expect(canUseHarness('codex', 'gpt-6.1-terra', 'api-key', { codexCliVersion: '0.153.4' })).toEqual({ allowed: true })
  })

  it.each(['gpt-6.2-astra', 'gpt-6.2-sol'] as const)('blocks %s under ChatGPT sign-in below 0.170.0 (PAN-5522)', (model) => {
    const decision = canUseHarness('codex', model, 'subscription', { codexCliVersion: '0.169.0' })
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toContain('0.170.0')
    expect(decision.reason).toContain('npm install -g @openai/codex')
  })

  it.each(['gpt-6.2-astra', 'gpt-6.2-sol'] as const)('allows %s at 0.170.0 and with api-key at any version (PAN-5522)', (model) => {
    expect(canUseHarness('codex', model, 'subscription', { codexCliVersion: '0.170.0' })).toEqual({ allowed: true })
    expect(canUseHarness('codex', model, 'api-key', { codexCliVersion: '0.153.4' })).toEqual({ allowed: true })
  })

  it('blocks gpt-6.3-astra under ChatGPT sign-in below 0.177.1 (PAN-6432)', () => {
    const decision = canUseHarness('codex', 'gpt-6.3-astra', 'subscription', { codexCliVersion: '0.177.0' })
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toContain('0.177.1')
    expect(decision.reason).toContain('npm install -g @openai/codex')
  })

  it('allows gpt-6.3-astra at 0.177.1 and with api-key at any version (PAN-6432)', () => {
    expect(canUseHarness('codex', 'gpt-6.3-astra', 'subscription', { codexCliVersion: '0.177.1' })).toEqual({ allowed: true })
    expect(canUseHarness('codex', 'gpt-6.3-astra', 'api-key', { codexCliVersion: '0.153.4' })).toEqual({ allowed: true })
  })
})
