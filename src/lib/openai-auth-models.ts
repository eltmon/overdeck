/**
 * OpenAI models that OpenAI serves with only one kind of sign-in (PAN-1067, PAN-8044).
 * A leaf without imports: harness-policy.ts and openai-route.ts both read these lists.
 */

/** Only a ChatGPT subscription serves these; an API key does not. */
export const SUBSCRIPTION_ONLY_OPENAI_MODELS: ReadonlySet<string> = new Set(['gpt-5.5', 'gpt-5.6-luna', 'gpt-5.6-luna[372k]'])

interface ApiKeyOnlyModel {
  name: string
  /** What to use with a ChatGPT sign-in instead. */
  successor: string
}
const GPT_56_SOL: ApiKeyOnlyModel = { name: 'GPT-5.6 Sol', successor: 'GPT-6.2 Sol' }
const GPT_56_TERRA: ApiKeyOnlyModel = { name: 'GPT-5.6 Terra', successor: 'GPT-6.1 Terra' }

/** OpenAI refuses these under a ChatGPT sign-in since 2026-12-02. */
export const API_KEY_ONLY_OPENAI_MODELS: ReadonlyMap<string, ApiKeyOnlyModel> = new Map([
  ['gpt-5.6-sol', GPT_56_SOL],
  ['gpt-5.6-sol[372k]', GPT_56_SOL],
  ['gpt-5.6-terra', GPT_56_TERRA],
  ['gpt-5.6-terra[372k]', GPT_56_TERRA],
])
