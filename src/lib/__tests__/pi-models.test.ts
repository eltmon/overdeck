/**
 * pi models.json provisioning and model qualification (PAN-5212).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { findPiCatalogDataDir, provisionPiProviderForModel } from '../pi-models.js'
import { qualifyPiModel } from '../providers.js'

const XAI = ['grok-5-beta', 'grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3']

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'pan-pi-models-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const read = () => JSON.parse(readFileSync(join(dir, 'models.json'), 'utf8'))
const ids = (provider: { models: Array<{ id: string }> }) => provider.models.map((m) => m.id)

/** A pi-ai catalog data dir shipping `models` for `provider` (pi 1.5 key shape). */
function catalog(provider: string, models: string[]): string {
  const data = join(dir, 'catalog')
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, `${provider}.json`), JSON.stringify({
    'openai-responses': Object.fromEntries(models.map((id) => [`chat:${id}`, { id, provider }])),
  }))
  return data
}

describe('provisionPiProviderForModel', () => {
  it('adds missing xai ids under the built-in provider without touching its config', () => {
    provisionPiProviderForModel('grok-4.7', { agentDir: dir, catalogDir: null })
    const xai = read().providers.xai
    expect(ids(xai)).toEqual(XAI)
    expect(xai.models[1]).toMatchObject({ api: 'openai-responses', reasoning: true, contextWindow: 500000 })
    expect(xai).not.toHaveProperty('baseUrl')
    expect(xai).not.toHaveProperty('apiKey')
  })

  it('provisions grok-5-beta with its context and the thinking levels it takes (PAN-8565)', () => {
    provisionPiProviderForModel('grok-5-beta', { agentDir: dir, catalogDir: null })
    const grok5 = read().providers.xai.models.find((m: { id: string }) => m.id === 'grok-5-beta')
    expect(grok5).toMatchObject({
      contextWindow: 576000,
      input: ['text', 'image'],
      thinkingLevelMap: { off: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: 'max' },
    })
  })

  it('provisions grok-4.3 with its 1M context window (PAN-6367)', () => {
    provisionPiProviderForModel('grok-4.3', { agentDir: dir, catalogDir: null })
    const grok43 = read().providers.xai.models.find((m: { id: string }) => m.id === 'grok-4.3')
    expect(grok43).toMatchObject({ id: 'grok-4.3', contextWindow: 1000000 })
  })

  it('writes only the ids the installed pi does not ship (an entry would replace a built-in)', () => {
    provisionPiProviderForModel('grok-4.7', { agentDir: dir, catalogDir: catalog('xai', XAI.filter((id) => id !== 'grok-4.7')) })
    expect(ids(read().providers.xai)).toEqual(['grok-4.7'])
  })

  it('removes an Overdeck entry once pi ships the id, but keeps a hand-edited one', () => {
    provisionPiProviderForModel('grok-4.7', { agentDir: dir, catalogDir: null })
    const written = read()
    written.providers.xai.models.push({ id: 'my-grok' })
    written.providers.xai.models[1].name = 'Grok 4.7 (mine)'
    writeFileSync(join(dir, 'models.json'), JSON.stringify(written))

    provisionPiProviderForModel('grok-4.7', { agentDir: dir, catalogDir: catalog('xai', XAI) })
    expect(ids(read().providers.xai)).toEqual(['grok-4.7', 'my-grok'])
  })

  it('does not create models.json when the installed pi ships every planned id', () => {
    provisionPiProviderForModel('grok-4.7', { agentDir: dir, catalogDir: catalog('xai', XAI) })
    expect(() => read()).toThrow()
  })

  it('provisions MiMo under pi\'s token-plan SGP provider', () => {
    provisionPiProviderForModel('mimo-v2.6-pro', { agentDir: dir, catalogDir: null })
    expect(ids(read().providers['xiaomi-token-plan-sgp'])).toContain('mimo-v2.6-pro')
    expect(read().providers).not.toHaveProperty('xiaomi')
  })

  it('writes custom providers with a $ENV key reference (pi reads a bare name as a literal key)', () => {
    provisionPiProviderForModel('qwen/qwen3.6-plus', { agentDir: dir, catalogDir: null })
    expect(read().providers.nous).toMatchObject({ baseUrl: 'https://inference-api.nousresearch.com/v1', api: 'openai-completions', apiKey: '$NOUS_API_KEY' })
    provisionPiProviderForModel('qwen3.8-max', { agentDir: dir, catalogDir: null })
    expect(read().providers.dashscope).toMatchObject({ apiKey: '$DASHSCOPE_API_KEY', compat: { supportsDeveloperRole: false } })
  })

  it('keeps the user\'s own models and providers', () => {
    writeFileSync(join(dir, 'models.json'), JSON.stringify({
      providers: {
        ollama: { baseUrl: 'http://localhost:11434/v1', api: 'openai-completions', models: [{ id: 'llama3.1:8b' }] },
        xai: { models: [{ id: 'my-grok' }] },
      },
    }))
    provisionPiProviderForModel('grok-4.7', { agentDir: dir, catalogDir: null })
    const registry = read()
    expect(registry.providers.ollama.models).toEqual([{ id: 'llama3.1:8b' }])
    expect(ids(registry.providers.xai)).toEqual(['my-grok', ...XAI])
  })

  it('is a no-op for providers pi already covers and for unknown models', () => {
    provisionPiProviderForModel('k3.1-pro', { agentDir: dir, catalogDir: null })
    provisionPiProviderForModel('totally-unknown-model', { agentDir: dir, catalogDir: null })
    expect(() => read()).toThrow()
  })

  it.each([
    ['grok-4.6', 'xai', 'openai-responses'],
    ['grok-4.5', 'xai', 'openai-responses'],
    ['glm-5.4', 'zai', 'openai-completions'],
    ['MiniMax-M4', 'minimax', 'anthropic-messages'],
    ['MiniMax-M4-Highspeed', 'minimax', 'anthropic-messages'],
    ['mistral-5-flash', 'mistral', 'mistral-conversations'],
    ['mistral-5-nano', 'mistral', 'mistral-conversations'],
    ['qwen4-max', 'dashscope', 'openai-completions'],
    ['qwen/qwen3.8-27b', 'groq', 'openai-completions'],
    ['qwen-3.8-27b', 'cerebras', 'openai-completions'],
    ['inkling-2-small', 'cerebras', 'openai-completions'],
  ])('writes %s under %s for a pi that does not ship it (PAN-8044)', (id, provider, api) => {
    provisionPiProviderForModel(id, { agentDir: dir, catalogDir: null })
    const entry = read().providers[provider].models.find((m: { id: string }) => m.id === id)
    expect(entry).toMatchObject({ api, input: ['text', 'image'] })
    expect(qualifyPiModel(id)).toBe(`${provider}/${id}`)
  })

  it('gives grok-5-beta its rates and the tier from 256,000 prompt tokens on (PAN-8565)', () => {
    provisionPiProviderForModel('grok-5-beta', { agentDir: dir, catalogDir: null })
    const models = read().providers.xai.models as Array<{ id: string; cost: unknown }>
    // pi stores what it computes from these; its tier applies ABOVE the number.
    expect(models.find((m) => m.id === 'grok-5-beta')?.cost).toEqual({
      input: 1, output: 3, cacheRead: 0.1, cacheWrite: 0,
      tiers: [{ inputTokensAbove: 255_999, input: 2, output: 6, cacheRead: 0.2, cacheWrite: 0 }],
    })
    expect(models.find((m) => m.id === 'grok-4.7')?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  })

  it('provisions Gemini 4 Neon, Carbon, Hydrogen and Helium (PAN-5586, PAN-8044)', () => {
    provisionPiProviderForModel('gemini-4-hydrogen', { agentDir: dir, catalogDir: null })
    const google = read().providers.google
    expect(ids(google)).toEqual(['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-helium'])
    const hydrogen = google.models.find((m: { id: string }) => m.id === 'gemini-4-hydrogen')
    expect(hydrogen).toMatchObject({ api: 'google-generative-ai', contextWindow: 1048576, input: ['text', 'image'] })
    expect(google).not.toHaveProperty('baseUrl')
    expect(google).not.toHaveProperty('apiKey')
  })

  it('does not create models.json when the installed pi already ships every planned Google id (PAN-5586)', () => {
    provisionPiProviderForModel('gemini-4-neon', { agentDir: dir, catalogDir: catalog('google', ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-helium']) })
    expect(() => read()).toThrow()
  })

  it('refuses to overwrite an unparseable models.json', () => {
    writeFileSync(join(dir, 'models.json'), '{ not json')
    expect(() => provisionPiProviderForModel('grok-4.7', { agentDir: dir, catalogDir: null })).toThrow(/not valid JSON/)
  })
})

describe('findPiCatalogDataDir', () => {
  it('finds pi-ai hoisted beside the pi package (pi 1.5 layout)', () => {
    const pkg = join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent')
    mkdirSync(join(pkg, 'dist', 'bundle'), { recursive: true })
    writeFileSync(join(pkg, 'dist', 'bundle', 'cli.js'), '')
    const data = join(dir, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data')
    mkdirSync(data, { recursive: true })
    mkdirSync(join(dir, 'bin'))
    symlinkSync(join(pkg, 'dist', 'bundle', 'cli.js'), join(dir, 'bin', 'pi'))
    expect(findPiCatalogDataDir(join(dir, 'bin'))).toBe(data)
  })

  it('returns null without a pi on PATH', () => {
    expect(findPiCatalogDataDir(join(dir, 'nothing-here'))).toBeNull()
  })
})

describe('qualifyPiModel', () => {
  it('prefixes OpenRouter vendor/model ids with openrouter (bare ids bind the vendor as provider)', () => {
    expect(qualifyPiModel('openai/gpt-oss-20b-or-only')).toBe('openrouter/openai/gpt-oss-20b-or-only')
    expect(qualifyPiModel('openrouter/fusion')).toBe('openrouter/openrouter/fusion')
    // Vendor segments that are also pi providers still route through OpenRouter.
    expect(qualifyPiModel('google/gemini-2.5-flash')).toBe('openrouter/google/gemini-2.5-flash')
    expect(qualifyPiModel('minimax/minimax-m2.7')).toBe('openrouter/minimax/minimax-m2.7')
  })

  it('prefixes Groq, Cerebras and Mistral ids with their provider', () => {
    expect(qualifyPiModel('openai/gpt-oss-120b')).toBe('groq/openai/gpt-oss-120b')
    expect(qualifyPiModel('gpt-oss-120b')).toBe('cerebras/gpt-oss-120b')
    expect(qualifyPiModel('mistral-large-latest')).toBe('mistral/mistral-large-latest')
  })

  it('applies the pi profile overrides for Nous and MiMo, not the omp ones', () => {
    expect(qualifyPiModel('qwen/qwen3.6-plus', 'pi')).toBe('nous/qwen/qwen3.6-plus')
    // omp has no nous provider; its launch keeps the bare id, as before PAN-5212.
    expect(qualifyPiModel('qwen/qwen3.6-plus', 'ohmypi')).toBe('qwen/qwen3.6-plus')
    expect(qualifyPiModel('mimo-v2.6-pro', 'pi')).toBe('xiaomi-token-plan-sgp/mimo-v2.6-pro')
    expect(qualifyPiModel('mimo-v2.6-pro', 'ohmypi')).toBe('xiaomi/mimo-v2.6-pro')
  })
})
