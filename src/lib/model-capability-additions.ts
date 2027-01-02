import type { ModelCapability } from './model-capability-types.js';
import { CLIPROXY_GPT56_CONTEXT_WINDOW } from './model-context-windows.js';

/** September 2026 additions; sources and context constraints: docs/MODEL-CONTEXT-AUDIT.md.
 * Skill scores inherit the previous family baseline until benchmarked. */
export const AUDITED_MODEL_ADDITIONS = {
  'muse-wonder-1.0': { model: 'muse-wonder-1.0', provider: 'meta', displayName: 'Muse Wonder 1.0', costPer1MTokens: 12, contextWindow: 1048576, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 100 }, notes: 'Standard data terms; released 2026-10-12. Capability scores are unranked pending evaluation. Meta reasoning docs (dev.meta.ai/docs/reasoning) list max for this model; the Muse harness row still caps launches at xhigh.' },
  'muse-spark-1.3': { model: 'muse-spark-1.3', provider: 'meta', displayName: 'Muse Spark 1.3 Standard', costPer1MTokens: 2.75, contextWindow: 1048576, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 100 }, notes: 'Standard data terms. Capability scores are unranked pending evaluation. Meta reasoning docs (dev.meta.ai/docs/reasoning) list max for this model; the Muse harness row still caps launches at xhigh.' },
  'muse-spark-1.3-contributor': { model: 'muse-spark-1.3-contributor', provider: 'meta', displayName: 'Muse Spark 1.3 Contributor (training data)', costPer1MTokens: 0.15, contextWindow: 1048576, effortLevels: ['low', 'medium', 'high', 'xhigh'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 100 }, notes: 'Discounted tier: prompts and completions may train Meta models. Capability scores are unranked pending evaluation.' },
  'muse-ember-1.0': { model: 'muse-ember-1.0', provider: 'meta', displayName: 'Muse Ember 1.0', costPer1MTokens: 0.3, contextWindow: 1048576, maxOutputTokens: 524288, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 100 }, notes: 'Standard data terms; released 2026-11-09; no Contributor variant. $0.10/M input, $0.004/M cached, $0.50/M output up to 200K input tokens; above 200K input tokens (cached included) Meta bills the whole request at $0.30/$0.012/$1.50, and Overdeck applies that tier per request. Capability scores are unranked pending evaluation. Meta reasoning docs list minimal (not an Overdeck effort level) through max with an API default of max; the Muse harness row still caps launches at xhigh. Muse Code 1.4.15 catalog reports a 1,007,997-token context limit and 128,000-token output limit.' },
  'muse-ember-1.1': { model: 'muse-ember-1.1', provider: 'meta', displayName: 'Muse Ember 1.1', costPer1MTokens: 0.21, contextWindow: 1048576, maxOutputTokens: 524288, supportsImages: true, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 100 }, notes: 'Standard data terms. $0.07/M in, $0.002/M cached, $0.35/M out at every prompt length. Meta lists minimal (not an Overdeck effort level) through max; the Muse harness row still caps launches at xhigh. Capability scores are unranked pending evaluation.' },
  'muse-wonder-full-1.0': { model: 'muse-wonder-full-1.0', provider: 'meta', displayName: 'Muse Wonder Full 1.0', costPer1MTokens: 0, contextWindow: 1048576, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 100 }, notes: 'Operator addition (issue comment, 2026-11-10). Muse Code-only: not served by the Meta Model API, so it has no per-token price; billed as part of the Power Usage ($50/mo) or Maximum Usage ($200/mo) Muse Code plan. Not present in this host\'s Muse Code 1.4.15 model catalog (fetched from Meta); this host has no subscription allowance (muse usage reports no_allowance), so real acceptance could not be verified and no minimum Muse Code version is recorded. Capability scores are unranked pending evaluation.' },

  // December 2026 additions (PAN-8044), read on each provider's own page on 2026-12-29: docs/MODEL-CONTEXT-AUDIT.md.
  'glm-5.4': { model: 'glm-5.4', provider: 'zai', displayName: 'GLM-5.4', costPer1MTokens: 2.9, contextWindow: 1000000, maxOutputTokens: 131072, supportsImages: true, effortLevels: ['low', 'high', 'max'], skills: { 'code-generation': 85, 'code-review': 83, debugging: 83, planning: 81, documentation: 80, testing: 80, security: 77, performance: 77, synthesis: 82, speed: 84, 'context-length': 75 }, notes: '1M context, 128K max output. $1.40/M in, $0.26/M cached, $4.40/M out. Skill scores inherit GLM-5.3 until benchmarked.' },
  'MiniMax-M4': { model: 'MiniMax-M4', provider: 'minimax', displayName: 'MiniMax M4', costPer1MTokens: 1.95, contextWindow: 1000000, maxOutputTokens: 262144, supportsImages: true, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], skills: { 'code-generation': 93, 'code-review': 90, debugging: 90, planning: 88, documentation: 88, testing: 88, security: 82, performance: 85, synthesis: 92, speed: 80, 'context-length': 100 }, notes: '1M context, 256K max output. $0.80/M in, $0.05/M cached, $3.10/M out. Skill scores inherit MiniMax M3 until benchmarked.' },
  'MiniMax-M4-Highspeed': { model: 'MiniMax-M4-Highspeed', provider: 'minimax', displayName: 'MiniMax M4 Highspeed', costPer1MTokens: 3.9, contextWindow: 1000000, maxOutputTokens: 262144, supportsImages: true, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], skills: { 'code-generation': 93, 'code-review': 90, debugging: 90, planning: 88, documentation: 88, testing: 88, security: 82, performance: 85, synthesis: 92, speed: 92, 'context-length': 100 }, notes: 'MiniMax M4 at a higher speed and 2x the price: $1.60/M in, $0.10/M cached, $6.20/M out. Skill scores inherit MiniMax M3, speed M2.7 Highspeed, until benchmarked.' },
  'qwen4-max': { model: 'qwen4-max', provider: 'dashscope', displayName: 'Qwen4 Max (DashScope)', costPer1MTokens: 3, contextWindow: 1000000, maxOutputTokens: 131072, supportsImages: true, effortLevels: ['low', 'high', 'xhigh'], skills: { 'code-generation': 97, 'code-review': 95, debugging: 95, planning: 96, documentation: 93, testing: 93, security: 91, performance: 91, synthesis: 96, speed: 68, 'context-length': 99 }, notes: 'Singapore intl endpoint via DASHSCOPE_API_KEY. 1M context, 131,072 max output (262,144 with thinking). $1.50/M in, $4.50/M out; the page names no cached price, so cached input costs the input price. Skill scores inherit Qwen3.8 Max until benchmarked.' },
  'mistral-5-flash': { model: 'mistral-5-flash', provider: 'mistral', displayName: 'Mistral 5 Flash (preview)', costPer1MTokens: 0.405, contextWindow: 1048576, maxOutputTokens: 256000, supportsImages: true, effortLevels: ['low', 'high', 'max'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 100 }, notes: 'Public Preview. 1M context, 256K max output. $0.21/M in, $0.025/M cached, $0.60/M out. Capability scores are unranked pending evaluation.' },
  'mistral-5-nano': { model: 'mistral-5-nano', provider: 'mistral', displayName: 'Mistral 5 Nano (preview)', costPer1MTokens: 0.2025, contextWindow: 1048576, maxOutputTokens: 256000, supportsImages: true, effortLevels: ['low', 'high', 'max'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 100 }, notes: 'Public Preview. 1M context, 256K max output. $0.105/M in, $0.0125/M cached, $0.30/M out. Capability scores are unranked pending evaluation.' },
  'grok-4.6': { model: 'grok-4.6', provider: 'xai', displayName: 'Grok 4.6', costPer1MTokens: 4, contextWindow: 500000, supportsImages: true, effortLevels: ['low', 'medium', 'high', 'xhigh'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 98 }, notes: '$2/M in, $0.50/M cached, $6/M out; a request whose prompt reaches 200K tokens bills every token at double. 500K context. Capability scores are unranked pending evaluation.' },
  'grok-4.5': { model: 'grok-4.5', provider: 'xai', displayName: 'Grok 4.5', costPer1MTokens: 4, contextWindow: 500000, supportsImages: true, effortLevels: ['low', 'medium', 'high', 'xhigh'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 98 }, notes: '$2/M in, $0.30/M cached, $6/M out on the xAI page (cost.ts keeps the $0.50 cached rate measured on the Grok CLI); a request whose prompt reaches 200K tokens bills every token at double. 500K context. Capability scores are unranked pending evaluation.' },
  'qwen/qwen3.8-27b': { model: 'qwen/qwen3.8-27b', provider: 'groq', displayName: 'Qwen3.8 27B (Groq)', costPer1MTokens: 2.4, contextWindow: 131072, maxOutputTokens: 16384, supportsImages: true, effortLevels: ['low', 'medium', 'high'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 96 }, notes: '131,072 context, 16,384 max completion. $0.80/M in, $4.00/M out; no cached price published. Capability scores are unranked pending evaluation.' },
  'qwen-3.8-27b': { model: 'qwen-3.8-27b', provider: 'cerebras', displayName: 'Qwen 3.8 27B (Cerebras)', costPer1MTokens: 1.24, contextWindow: 131072, maxOutputTokens: 40960, supportsImages: true, effortLevels: ['low', 'medium', 'high'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 96 }, notes: '131,072 context, 40,960 max output. $0.99/M in, $1.49/M out; no cached price published. Capability scores are unranked pending evaluation.' },
  'inkling-2-small': { model: 'inkling-2-small', provider: 'cerebras', displayName: 'Inkling 2 Small (Cerebras)', costPer1MTokens: 0.845, contextWindow: 262144, maxOutputTokens: 40960, supportsImages: true, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 98 }, notes: 'Limited preview, evaluation until 2027-01-13. 262,144 context, 40,960 max output. $0.19/M in, $1.50/M out; no cached price published. Capability scores are unranked pending evaluation.' },

  // Xiaomi MiMo V2.6 (replaces V2.5, retired 2026-10-21). Skills inherit the V2.5 line.
  'mimo-v2.6-pro': { model: 'mimo-v2.6-pro', provider: 'mimo', displayName: 'MiMo V2.6 Pro', costPer1MTokens: 0.6525, contextWindow: 1048576, maxOutputTokens: 128000, skills: { 'code-generation': 88, 'code-review': 86, debugging: 86, planning: 84, documentation: 84, testing: 84, security: 80, performance: 82, synthesis: 88, speed: 78, 'context-length': 100 }, notes: 'Xiaomi MiMo V2.6 flagship. 1M context, 128K max output. $0.435/M in, $0.0036/M cached, $0.87/M out. Source: https://mimo.mi.com/docs/en-US/price/pay-as-you-go (V2.5 Pro and V2.5 retired 2026-10-21).' },
  'mimo-v2.6-flash': { model: 'mimo-v2.6-flash', provider: 'mimo', displayName: 'MiMo V2.6 Flash', costPer1MTokens: 0.21, contextWindow: 1048576, maxOutputTokens: 128000, skills: { 'code-generation': 82, 'code-review': 80, debugging: 80, planning: 78, documentation: 78, testing: 78, security: 74, performance: 76, synthesis: 82, speed: 85, 'context-length': 100 }, notes: 'Xiaomi MiMo V2.6 fast multimodal model (https://mimo.mi.com/models/en-US/mimo-v2.6-flash). 1M context, 128K max output. $0.14/M in, $0.0028/M cached, $0.28/M out. Source: https://mimo.mi.com/docs/en-US/price/pay-as-you-go (V2.5 Pro and V2.5 retired 2026-10-21).' },
  'mimo-v2.6-pro-ultraspeed': { model: 'mimo-v2.6-pro-ultraspeed', provider: 'mimo', displayName: 'MiMo V2.6 Pro UltraSpeed', costPer1MTokens: 6.525, contextWindow: 1048576, maxOutputTokens: 128000, skills: { 'code-generation': 88, 'code-review': 86, debugging: 86, planning: 84, documentation: 84, testing: 84, security: 80, performance: 82, synthesis: 88, speed: 92, 'context-length': 100 }, notes: 'Xiaomi MiMo V2.6 Pro high-speed serving. 1M context, 128K max output. $4.35/M in, $0.036/M cached, $8.70/M out. Source: https://mimo.mi.com/docs/en-US/price/pay-as-you-go (V2.5 Pro and V2.5 retired 2026-10-21).' },

  // Groq gpt-oss (replace the Llama/QwQ/Gemma ids Groq shut down). Source: https://console.groq.com/docs/models
  'openai/gpt-oss-120b': { model: 'openai/gpt-oss-120b', provider: 'groq', displayName: 'GPT OSS 120B (Groq)', costPer1MTokens: 0.52, contextWindow: 131072, maxOutputTokens: 65536, skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 96 }, notes: '131,072 context, 65,536 max completion. $0.33/M in, $0.17/M cached, $0.71/M out. Overdeck routes this id to Groq, but omp/pi read the openai/ prefix as their own provider, so an omp/pi launch is not yet qualified for Groq. Capability scores are unranked pending evaluation.' },
  'openai/gpt-oss-20b': { model: 'openai/gpt-oss-20b', provider: 'groq', displayName: 'GPT OSS 20B (Groq)', costPer1MTokens: 0.265, contextWindow: 131072, maxOutputTokens: 65536, skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 96 }, notes: '131,072 context, 65,536 max completion. $0.17/M in, $0.09/M cached, $0.36/M out. Overdeck routes this id to Groq, but omp/pi read the openai/ prefix as their own provider, so an omp/pi launch is not yet qualified for Groq. Capability scores are unranked pending evaluation.' },

  // Cerebras gpt-oss-120b (replaces every Llama id Cerebras deprecated). Source: https://inference-docs.cerebras.ai/models/openai-oss
  'gpt-oss-120b': { model: 'gpt-oss-120b', provider: 'cerebras', displayName: 'GPT OSS 120B (Cerebras)', costPer1MTokens: 0.55, contextWindow: 131072, maxOutputTokens: 40000, skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 96 }, notes: 'Paid tier: 131K context, 40K max output; free tier: 65K context, 32K max output. $0.35/M in, $0.75/M out. Capability scores are unranked pending evaluation.' },

  'mistral-large-4-0': { model: 'mistral-large-4-0', provider: 'mistral', displayName: 'Mistral Large 4', costPer1MTokens: 1.4, contextWindow: 1000000, skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 100 }, notes: 'Generally available, released 2026-10-06; alias mistral-large-4. 1M context. $0.70/M in, $0.07/M cached, $2.10/M out. Source: https://docs.mistral.ai/models/mistral-large-4-0. Capability scores are unranked pending evaluation.' },

  // The -latest aliases have no price row on purpose: a first row would turn their estimated past costs into $0 (PAN-8044 D-4).
  'mistral-large-latest': { model: 'mistral-large-latest', provider: 'mistral', displayName: 'Mistral Large (latest)', costPer1MTokens: 1.4, contextWindow: 1000000, supportsImages: true, skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 100 }, notes: 'Alias of the current Mistral Large. The values are those of Mistral Large 4 (GA, 1M context, $0.70/M in, $0.07/M cached, $2.10/M out); no Mistral page says what this alias resolves to. Source: https://docs.mistral.ai/models/mistral-large-4-0. Capability scores are unranked pending evaluation.' },
  'mistral-small-latest': { model: 'mistral-small-latest', provider: 'mistral', displayName: 'Mistral Small (latest)', costPer1MTokens: 0.375, contextWindow: 256000, supportsImages: true, skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 96 }, notes: 'Alias of mistral-small-4-0-26-03 (GA). 256K context. $0.15/M in, $0.60/M out. Source: https://docs.mistral.ai/models/mistral-small-4-0-26-03. Capability scores are unranked pending evaluation.' },

  // xAI Grok 5 beta: closed to selected teams. Source (2027-01-02): https://docs.grok.com/docs/models/grok-5-beta
  'grok-5-beta': { model: 'grok-5-beta', provider: 'xai', displayName: 'Grok 5 (beta)', costPer1MTokens: 2, contextWindow: 576000, supportsImages: true, effortLevels: ['low', 'medium', 'high', 'max'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 98 }, notes: 'Needs beta access from xAI. Beta price: $1/M in, $0.10/M cached, $3/M out; from 256K prompt tokens on, every token of the request bills at $2 / $0.20 / $6. 576K context, input and output together. Reasoning cannot be switched off. Capability scores are unranked pending evaluation.' },

  // xAI Grok 4.7 / 4.3. Source: https://docs.x.ai/docs/models
  'grok-4.7': { model: 'grok-4.7', provider: 'xai', displayName: 'Grok 4.7', costPer1MTokens: 4, contextWindow: 500000, skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 98 }, notes: 'Flagship. $2/M in, $0.50/M cached, $6/M out; a request whose prompt reaches 200K tokens bills every token at double ($4 / $1 / $12). 500K context. Capability scores are unranked pending evaluation.' },
  'grok-4.3': { model: 'grok-4.3', provider: 'xai', displayName: 'Grok 4.3', costPer1MTokens: 1.875, contextWindow: 1000000, skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 100 }, notes: '$1.25/M in, $0.20/M cached, $2.50/M out; a request whose prompt reaches 200K tokens bills every token at double ($2.50 / $0.40 / $5.00). 1M context. Capability scores are unranked pending evaluation.' },

  // Grok Build CLI models (grok harness). Rates from turn usage costUsdTicks probed against grok 1.0.77 (PAN-5078 D10).
  'grok/grok-4.7': { model: 'grok/grok-4.7', provider: 'grok', displayName: 'Grok 4.7', costPer1MTokens: 4, contextWindow: 256000, effortLevels: ['low', 'medium', 'high', 'xhigh'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 98 }, notes: '$2/M in, $0.50/M cached, $6/M out; a prompt that reaches 200K tokens bills every token at double. 256K context in the CLI. Runs through the Grok Build harness on the grok sign-in. Capability scores are unranked pending evaluation.' },
  'grok/grok-4.7-build-fast': { model: 'grok/grok-4.7-build-fast', provider: 'grok', displayName: 'Grok 4.7 Fast', costPer1MTokens: 8, contextWindow: 256000, effortLevels: ['low', 'medium', 'high', 'xhigh'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 98 }, notes: '$4/M in, $1/M cached, $12/M out (verified against costUsdTicks). 256K context in the CLI. Runs through the Grok Build harness on the grok sign-in. Capability scores are unranked pending evaluation.' },
  'grok/grok-4.6': { model: 'grok/grok-4.6', provider: 'grok', displayName: 'Grok 4.6', costPer1MTokens: 4, contextWindow: 256000, effortLevels: ['low', 'medium', 'high', 'xhigh'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 98 }, notes: '$2/M in, $0.50/M cached, $6/M out (verified against costUsdTicks). 256K context in the CLI. Runs through the Grok Build harness on the grok sign-in. Capability scores are unranked pending evaluation.' },
  'grok/grok-4.5': { model: 'grok/grok-4.5', provider: 'grok', displayName: 'Grok 4.5', costPer1MTokens: 4, contextWindow: 256000, effortLevels: ['low', 'medium', 'high', 'xhigh'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 98 }, notes: '$2/M in, $0.50/M cached, $6/M out (approximate: within 0.3% of costUsdTicks). 256K context in the CLI. Runs through the Grok Build harness on the grok sign-in. Capability scores are unranked pending evaluation.' },

  // MiniMax M3.1 Flash. Skills inherit MiniMax-M3. Source: https://platform.minimax.io/docs/guides/pricing
  'MiniMax-M3.1-Flash': { model: 'MiniMax-M3.1-Flash', provider: 'minimax', displayName: 'MiniMax M3.1 Flash', costPer1MTokens: 0.375, contextWindow: 1000000, skills: { 'code-generation': 93, 'code-review': 90, debugging: 90, planning: 88, documentation: 88, testing: 88, security: 82, performance: 85, synthesis: 92, speed: 80, 'context-length': 100 }, notes: 'Frontier multimodal coding model, 1M context. $0.15/M in, $0.60/M out, $0.015/M cache read at every input length (no long-context tier). Tunable thinking depth; effort levels are unverified, so none are listed.' },

  'k3.1-pro': { model: 'k3.1-pro', provider: 'kimi', displayName: 'Kimi K3.1 Pro (1M)', costPer1MTokens: 6, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 1048576, skills: { 'code-generation': 95, 'code-review': 93, debugging: 93, planning: 90, documentation: 90, testing: 90, security: 85, performance: 88, synthesis: 94, speed: 70, 'context-length': 100 }, notes: 'Kimi K3.1 Pro (Oct 2026) on the Claude Code route; coding endpoint id k3.1-pro, platform id kimi-k3.1-pro. Always-thinking, 1,048,576-token context, native effort low/high/max. Skill scores inherit K3 until benchmarked. Source: https://www.kimi.ai/blog/kimi-k3-1-pro' },
  'k3.1-pro-highspeed': { model: 'k3.1-pro-highspeed', provider: 'kimi', displayName: 'Kimi K3.1 Pro Highspeed (1M)', costPer1MTokens: 12, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 1048576, skills: { 'code-generation': 95, 'code-review': 93, debugging: 93, planning: 90, documentation: 90, testing: 90, security: 85, performance: 88, synthesis: 94, speed: 88, 'context-length': 100 }, notes: 'Kimi K3.1 Pro Highspeed (Oct 2026) on the Claude Code route; coding endpoint id k3.1-pro-highspeed, platform id kimi-k3.1-pro-highspeed. 2-3x the inference speed of K3.1 Pro at 2x the price; requires the Allegretto (Pro) plan or higher. Always-thinking, 1,048,576-token context, native effort low/high/max. Skill scores inherit K3 until benchmarked. Source: https://www.kimi.ai/blog/kimi-k3-1-pro' },
  'k3.2-flash': { model: 'k3.2-flash', provider: 'kimi', displayName: 'Kimi K3.2 Flash (1M)', costPer1MTokens: 0.75, contextWindow: 1048576, maxOutputTokens: 131072, supportsImages: true, effortLevels: ['low', 'high', 'max'], skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 100 }, notes: 'Claude Code route; coding endpoint id k3.2-flash, platform id kimi-k3.2-flash. Kimi CLI 2.11.1 does not list it, so kimi-code and acp refuse it. $0.30/M in, $0.006/M cached, $1.20/M out. Capability scores are unranked pending evaluation.' },
  'kimi-code/k3.1-pro': { model: 'kimi-code/k3.1-pro', provider: 'kimi', displayName: 'Kimi K3.1 Pro (1M)', costPer1MTokens: 6, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 1048576, skills: { 'code-generation': 95, 'code-review': 93, debugging: 93, planning: 90, documentation: 90, testing: 90, security: 85, performance: 88, synthesis: 94, speed: 70, 'context-length': 100 }, notes: 'Native kimi-code harness alias (maxContextSize=1048576, supportEfforts low/high/max per `kimi provider list --json`, kimi 2.0.2, 2026-11-02). Canonical effort levels; src/lib/kimi-effort.ts translates to native low/high/max.' },
  'kimi-code/k3.1-pro-highspeed': { model: 'kimi-code/k3.1-pro-highspeed', provider: 'kimi', displayName: 'Kimi K3.1 Pro Highspeed (1M)', costPer1MTokens: 12, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 1048576, skills: { 'code-generation': 95, 'code-review': 93, debugging: 93, planning: 90, documentation: 90, testing: 90, security: 85, performance: 88, synthesis: 94, speed: 88, 'context-length': 100 }, notes: 'Native kimi-code harness alias (maxContextSize=1048576, supportEfforts low/high/max per `kimi provider list --json`, kimi 2.0.2, 2026-11-02). Canonical effort levels; src/lib/kimi-effort.ts translates to native low/high/max.' },

  'claude-fable-5-2': {
    model: 'claude-fable-5-2',
    provider: 'anthropic',
    displayName: 'Claude Fable 5.2',
    // Equal input/output blend of $8/M in, $40/M out; exact cache rates live in cost.ts.
    costPer1MTokens: 24,
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    skills: {
      'code-generation': 99,
      'code-review': 99,
      debugging: 99,
      planning: 99,
      documentation: 97,
      testing: 96,
      security: 99,
      performance: 95,
      synthesis: 99,
      speed: 42,
      'context-length': 95,
    },
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    supportsSamplingParams: false,
    minClaudeCodeVersion: '2.1.321',
    notes: 'Released 2026-11-09. Requires Claude Code 2.1.321 or newer (2.1.319 and older treat it as an unrecognized model). Native 1M context, 128K max output. Adaptive thinking always on; API default effort high, Claude Code default medium. Forced tool_choice and non-default temperature/top_p/top_k return 400. API $8/M input, $40/M output, $0.20/M cache read, $10/M 5m and $16/M 1h cache write. Fast mode is the request field speed: "fast" at $16/$80 (not modeled here). Skill scores inherit the Fable 5.1 baseline until benchmarked.',
  },

  'claude-fable-5-1': {
    model: 'claude-fable-5-1',
    provider: 'anthropic',
    displayName: 'Claude Fable 5.1',
    // Equal input/output blend; exact cache rates live in cost.ts.
    costPer1MTokens: 30,
    contextWindow: 1000000,
    skills: {
      'code-generation': 99,
      'code-review': 99,
      debugging: 99,
      planning: 99,
      documentation: 97,
      testing: 96,
      security: 99,
      performance: 95,
      synthesis: 99,
      speed: 42,
      'context-length': 95,
    },
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    supportsSamplingParams: false,
    minClaudeCodeVersion: '2.1.255',
    notes: 'Previous Fable generation; superseded by Fable 5.2 (2026-11-09). Requires Claude Code 2.1.255 or newer. Native 1M context; always-adaptive thinking, High default. API input $10/M, output $50/M, cache read $0.25/M.',
  },

  'claude-opus-5-6': {
    model: 'claude-opus-5-6',
    provider: 'anthropic',
    displayName: 'Claude Opus 5.6',
    // Equal input/output blend of $4/M in, $20/M out; exact cache rates live in cost.ts.
    costPer1MTokens: 12,
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    skills: {
      'code-generation': 99,
      'code-review': 99,
      debugging: 99,
      planning: 99,
      documentation: 97,
      testing: 96,
      security: 99,
      performance: 94,
      synthesis: 99,
      speed: 45,
      'context-length': 100,
    },
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    supportsSamplingParams: false,
    minClaudeCodeVersion: '2.1.354',
    notes: 'Released 2026-12-21. Requires Claude Code 2.1.354 or newer (2.1.353 does not list it). Native 1M context, 128K max output, always-on adaptive thinking, Medium default effort. API $4/M input, $20/M output, $0.20/M cache read, $5/M 5m and $8/M 1h cache write, the same as Opus 5.5. Bedrock id global.anthropic.claude-opus-5-6. Skill scores inherit the Opus 5.5 baseline until benchmarked.',
  },

  'claude-sonnet-5-6': {
    model: 'claude-sonnet-5-6',
    provider: 'anthropic',
    displayName: 'Claude Sonnet 5.6',
    // Equal input/output blend of $2/M in, $10/M out; exact cache rates live in cost.ts.
    costPer1MTokens: 6,
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    skills: {
      'code-generation': 96,
      'code-review': 96,
      debugging: 94,
      planning: 92,
      documentation: 94,
      testing: 94,
      security: 90,
      performance: 90,
      synthesis: 92,
      speed: 70,
      'context-length': 95,
    },
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    supportsSamplingParams: false,
    minClaudeCodeVersion: '2.1.354',
    notes: 'Released 2026-12-21. Requires Claude Code 2.1.354 or newer (2.1.353 does not list it). Native 1M context at standard pricing, 128K max output, always-on adaptive thinking. API $2/M input, $10/M output, $0.10/M cache read, $2.50/M 5m and $4/M 1h cache write, the same as Sonnet 5.5. Bedrock id global.anthropic.claude-sonnet-5-6. Skill scores inherit the Sonnet 5.5 baseline until benchmarked.',
  },

  'claude-sonnet-5-5': {
    model: 'claude-sonnet-5-5',
    provider: 'anthropic',
    displayName: 'Claude Sonnet 5.5',
    // Equal input/output blend of $2/M in, $10/M out; exact cache rates live in cost.ts.
    costPer1MTokens: 6,
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    skills: {
      'code-generation': 96,
      'code-review': 96,
      debugging: 94,
      planning: 92,
      documentation: 94,
      testing: 94,
      security: 90,
      performance: 90,
      synthesis: 92,
      speed: 70,
      'context-length': 95,
    },
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    supportsSamplingParams: false,
    minClaudeCodeVersion: '2.1.284',
    notes: 'Released 2026-09-28. Requires Claude Code 2.1.284 or newer (older versions treat it as an unrecognized model with a 200K window). Native 1M context, 128K max output, adaptive thinking with High default. Non-default temperature/top_p/top_k and forced tool_choice return 400. API $2/M input, $10/M output, $0.10/M cache read (cut from $0.20 on 2026-10-07). Skill scores inherit the Sonnet 5 baseline until benchmarked.',
  },

  'claude-haiku-5-5': {
    model: 'claude-haiku-5-5',
    provider: 'anthropic',
    displayName: 'Claude Haiku 5.5',
    // Equal input/output blend of the <=100K-prompt tier ($0.10/M in, $0.50/M out);
    // the >100K tier and exact cache rates live in cost.ts.
    costPer1MTokens: 0.3,
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    skills: {
      'code-generation': 75,
      'code-review': 72,
      debugging: 70,
      planning: 65,
      documentation: 75,
      testing: 70,
      security: 60,
      performance: 65,
      synthesis: 68,
      speed: 96,
      'context-length': 95,
    },
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    supportsSamplingParams: false,
    minClaudeCodeVersion: '2.1.293',
    notes: 'Released 2026-10-07. Requires Claude Code 2.1.293 or newer, which also makes it the target of the short `haiku` alias. Native 1M context, 128K max output. Adaptive thinking on by default with Medium default effort; manual extended thinking (budget_tokens) and non-default temperature/top_p/top_k return 400. Tiered API pricing: prompts up to 100K tokens $0.10/M input, $0.50/M output, $0.01/M cache read; prompts over 100K tokens 5x that ($0.50/M input, $2.50/M output, $0.05/M cache read). Newer tokenizer: the same text is about 30% more tokens than on Haiku 4.5. Skill scores inherit the Haiku 4.5 baseline until benchmarked.',
  },

  'gemini-4-argon': {
    model: 'gemini-4-argon',
    provider: 'google',
    displayName: 'Gemini 4 Argon (deprecated)',
    costPer1MTokens: 12, // $4 in / $20 out (from 2026-12-01)
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    skills: {
      'code-generation': 93,
      'code-review': 90,
      debugging: 88,
      planning: 88,
      documentation: 90,
      testing: 88,
      security: 82,
      performance: 88,
      synthesis: 92,
      speed: 75,
      'context-length': 100,
    },
    effortLevels: ['low', 'medium', 'high'],
    supportsSamplingParams: false,
    notes: 'GA 2026-10-13. 1,048,576-token window shared by input, thinking and output; thinking counts toward max output. Output cap 65,536 per stream (harnesses stream) and 32,768 per non-streaming request. Thinking levels low/medium (default)/high. Sampling parameters are ignored and explicit context caching (cachedContents) returns an error; implicit caching applies from 4,096 prompt tokens. $4/M input, $20/M output, $0.20/M cached input from 2026-12-01, after introductory pricing ended 2026-11-30. Skill scores inherit the Gemini 3.1 Pro baseline until benchmarked.',
  },

  'gemini-4-neon': {
    model: 'gemini-4-neon',
    provider: 'google',
    displayName: 'Gemini 4 Neon',
    costPer1MTokens: 9, // $3 in / $15 out
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    supportsImages: true,
    skills: {
      'code-generation': 93,
      'code-review': 90,
      debugging: 88,
      planning: 88,
      documentation: 90,
      testing: 88,
      security: 82,
      performance: 88,
      synthesis: 92,
      speed: 75,
      'context-length': 100,
    },
    effortLevels: ['low', 'medium', 'high', 'xhigh'],
    supportsSamplingParams: false,
    notes: 'Stable, released 2026-11-18. 1,048,576-token window shared by input, thinking and output. Output cap 65,536 per request (streaming and non-streaming); long decode reaches 1,048,576. Thinking levels low/medium/high (default)/xhigh. Sampling parameters are ignored (out-of-range values return 400) and explicit context caching is not supported; implicit caching applies from 4,096 prompt tokens. $3/M input, $15/M output, $0.15/M cached input. Skill scores inherit Gemini 4 Argon until benchmarked.',
  },

  'gemini-4-carbon': {
    model: 'gemini-4-carbon',
    provider: 'google',
    displayName: 'Gemini 4 Carbon',
    costPer1MTokens: 12, // $4 in / $20 out (from 2026-12-01)
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    supportsImages: true,
    skills: {
      'code-generation': 93,
      'code-review': 90,
      debugging: 88,
      planning: 88,
      documentation: 90,
      testing: 88,
      security: 82,
      performance: 88,
      synthesis: 92,
      speed: 75,
      'context-length': 100,
    },
    effortLevels: ['low', 'medium', 'high'],
    supportsSamplingParams: false,
    notes: 'Stable, released 2026-11-10. 1,048,576-token window shared by input, thinking and output. Output cap 65,536 per stream and 32,768 per non-streaming request; long decode reaches 1,048,576. Thinking levels low/medium (default)/high. Sampling parameters are ignored and explicit context caching is not supported; implicit caching applies from 4,096 prompt tokens. $4/M input, $20/M output, $0.20/M cached input from 2026-12-01, after introductory pricing ended 2026-11-30. Skill scores inherit Gemini 4 Argon until benchmarked.',
  },

  'gemini-4-hydrogen': {
    model: 'gemini-4-hydrogen',
    provider: 'google',
    displayName: 'Gemini 4 Hydrogen',
    costPer1MTokens: 4.5, // $1.50 in / $7.50 out
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    supportsImages: true,
    skills: {
      'code-generation': 80,
      'code-review': 75,
      debugging: 72,
      planning: 68,
      documentation: 76,
      testing: 72,
      security: 60,
      performance: 70,
      synthesis: 75,
      speed: 96,
      'context-length': 100,
    },
    effortLevels: ['low', 'medium', 'high', 'xhigh'],
    supportsSamplingParams: false,
    notes: 'Stable, released 2026-11-12. 1,048,576-token window shared by input, thinking and output. Output cap 65,536 per request (streaming and non-streaming); long decode reaches 1,048,576. Thinking levels low/medium/high (default)/xhigh. Sampling parameters are ignored (out-of-range values return 400) and explicit context caching is not supported; implicit caching applies from 4,096 prompt tokens. $1.50/M input, $7.50/M output, $0.075/M cached input; a free tier exists. Skill scores inherit Gemini 3.8 Flash until benchmarked.',
  },

  'gemini-helium': { model: 'gemini-helium', provider: 'google', displayName: 'Gemini Helium', costPer1MTokens: 4.5, contextWindow: 1048576, maxOutputTokens: 65536, supportsImages: true, effortLevels: ['low', 'medium', 'high', 'xhigh'], supportsSamplingParams: false, skills: { 'code-generation': 80, 'code-review': 75, debugging: 72, planning: 68, documentation: 76, testing: 72, security: 60, performance: 70, synthesis: 75, speed: 96, 'context-length': 100 }, notes: '1,048,576-token window, 65,536 max output. $1.50/M in, $0.075/M cached, $7.50/M out. Skill scores inherit Gemini 4 Hydrogen until benchmarked.' },
  'gemini-3.8-flash': {
    model: 'gemini-3.8-flash',
    provider: 'google',
    displayName: 'Gemini 3.8 Flash',
    costPer1MTokens: 2.25, // $0.75 in / $3.75 out through 2026-12-31; $1.50/$7.50 from 2027-01-01
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    skills: {
      'code-generation': 80,
      'code-review': 75,
      debugging: 72,
      planning: 68,
      documentation: 76,
      testing: 72,
      security: 60,
      performance: 70,
      synthesis: 75,
      speed: 96, // Very fast
      'context-length': 100,
    },
    notes: 'Stable Google model. 1,048,576 input tokens and 65,536 maximum output tokens; verified September 2026.',
  },

  'gemini-3.5-flash-lite': {
    model: 'gemini-3.5-flash-lite',
    provider: 'google',
    displayName: 'Gemini 3.5 Flash Lite',
    costPer1MTokens: 1.4, // $0.30 in / $2.50 out
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    skills: {
      'code-generation': 72,
      'code-review': 68,
      debugging: 65,
      planning: 60,
      documentation: 70,
      testing: 65,
      security: 52,
      performance: 62,
      synthesis: 68,
      speed: 98, // Most cost-efficient
      'context-length': 100,
    },
    notes: 'Stable Google model. 1,048,576 input tokens and 65,536 maximum output tokens; verified September 2026.',
  },

  'gemini-3.6-flash': {
    model: 'gemini-3.6-flash',
    provider: 'google',
    displayName: 'Gemini 3.6 Flash',
    costPer1MTokens: 2.25, // $0.75 in / $3.75 out through 2026-12-31; $1.50/$7.50 from 2027-01-01
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    skills: {
      'code-generation': 80,
      'code-review': 75,
      debugging: 72,
      planning: 68,
      documentation: 76,
      testing: 72,
      security: 60,
      performance: 70,
      synthesis: 75,
      speed: 96, // Very fast
      'context-length': 100,
    },
    notes: 'Stable Google model (latest update July 2026). 1,048,576 input tokens, 65,536 output. $0.75/M input, $3.75/M output, $0.075/M cached until 2026-12-31; from 2027-01-01 $1.50/M, $7.50/M and $0.15/M. Google names it the replacement for gemini-3-flash-preview. Skill scores inherit Gemini 3 Flash until benchmarked. Verified 2026-11-02.',
  },

  'gemini-3.1-flash-lite': {
    model: 'gemini-3.1-flash-lite',
    provider: 'google',
    displayName: 'Gemini 3.1 Flash Lite, ends 2027-05-07',
    costPer1MTokens: 0.875,
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    skills: {
      'code-generation': 72,
      'code-review': 68,
      debugging: 65,
      planning: 60,
      documentation: 70,
      testing: 65,
      security: 52,
      performance: 62,
      synthesis: 68,
      speed: 98, // Most cost-efficient
      'context-length': 100,
    },
    notes: 'Stable Google model (GA successor of gemini-3.1-flash-lite-preview). 1,048,576 input tokens, 65,536 output. $0.25/M input, $1.50/M output, $0.025/M cached (text). Google shuts it down 2027-05-07; replacement gemini-3.5-flash-lite. Verified 2026-11-02.',
  },

  'glm-5.3': {
    model: 'glm-5.3',
    provider: 'zai',
    displayName: 'GLM-5.3',
    // $1.4 in / $4.4 out → avg $2.9 (docs.z.ai/guides/overview/pricing). PAN-1956.
    costPer1MTokens: 2.9,
    // Provider context and maximum output are separate limits.
    contextWindow: 1000000,
    // GLM-5.3 accepts Low, High, and Max.
    effortLevels: ['low', 'high', 'max'],
    // Text-only: Z.AI's spec table lists Input/Output Modalities as "Text", and
    // vision lives in a separate model line (GLM-5V-Turbo, GLM-4.6V, GLM-OCR) —
    // same text-only profile as the GLM-5.1 predecessor (PAN-1685 audit).
    supportsImages: false,
    skills: {
      'code-generation': 85,
      'code-review': 83,
      debugging: 83,
      planning: 81,
      documentation: 80,
      testing: 80,
      security: 77,
      performance: 77,
      synthesis: 82,
      speed: 84,
      'context-length': 75,
    },
    notes: 'Verified September 2026: 1M context, 128K maximum output. Availability and pricing depend on provider region and account.',
  },

  'glm-5.3-flash': {
    model: 'glm-5.3-flash',
    provider: 'zai',
    displayName: 'GLM-5.3 Flash',
    costPer1MTokens: 0.325,
    contextWindow: 1000000,
    effortLevels: ['low', 'high', 'max'],
    supportsImages: true,
    skills: {
      'code-generation': 78,
      'code-review': 74,
      debugging: 72,
      planning: 70,
      documentation: 72,
      testing: 72,
      security: 68,
      performance: 70,
      synthesis: 74,
      speed: 95,
      'context-length': 92,
    },
    notes: 'Z.AI fast tier (verified 2026-11-02, docs.z.ai/guides/llm/glm-5.3-flash). 1M context, 128K output; input video/image/text/file. Reasoning always on; effort low/high/max per the chat-completion API reference. $0.15/M input, $0.03/M cached, $0.50/M output.',
  },

  'glm-5.3-flashx': {
    model: 'glm-5.3-flashx',
    provider: 'zai',
    displayName: 'GLM-5.3 FlashX',
    costPer1MTokens: 0.81,
    contextWindow: 1000000,
    effortLevels: ['low', 'high', 'max'],
    supportsImages: true,
    skills: {
      'code-generation': 78,
      'code-review': 74,
      debugging: 72,
      planning: 70,
      documentation: 72,
      testing: 72,
      security: 68,
      performance: 70,
      synthesis: 74,
      speed: 95,
      'context-length': 92,
    },
    notes: 'Z.AI faster paid Flash tier (verified 2026-11-02, docs.z.ai/guides/llm/glm-5.3-flash). 1M context, 128K output; input video/image/text/file. Reasoning always on; effort enum from the vision-model API schema. $0.37/M input, $0.075/M cached, $1.25/M output.',
  },

  'qwen3.7-plus': {
    model: 'qwen3.7-plus',
    provider: 'dashscope',
    displayName: 'Qwen3.7 Plus',
    costPer1MTokens: 1,
    contextWindow: 1000000,
    skills: {
      'code-generation': 97,
      'code-review': 95,
      debugging: 95,
      planning: 96,
      documentation: 93,
      testing: 93,
      security: 91,
      performance: 91,
      synthesis: 96,
      speed: 68,
      'context-length': 99,
    },
    notes: 'Verified September 2026: 1M context, 128K maximum output. $0.40/M input, $1.60/M output up to 256K input ($1.20/$4.80 above), a limited-time 20% discount as of 2026-11-02.',
  },

  'qwen3.8-flash': {
    model: 'qwen3.8-flash',
    provider: 'dashscope',
    displayName: 'Qwen3.8 Flash',
    costPer1MTokens: 0.31,
    contextWindow: 1000000,
    skills: {
      'code-generation': 97,
      'code-review': 95,
      debugging: 95,
      planning: 96,
      documentation: 93,
      testing: 93,
      security: 91,
      performance: 91,
      synthesis: 96,
      speed: 68,
      'context-length': 99,
    },
    notes: 'Verified September 2026: 1M context, 128K maximum output. $0.15/M input, $0.47/M output (Singapore, verified 2026-11-02).',
  },

  // GPT-6 Sol / Luna (2026-09-22). Codex 0.157.1 `codex debug models`: context_window 272000,
  // max_context_window 872000, supported_in_api true; Sol default effort low, Luna medium.
  // Pricing and 1.05M context / 128K output: developers.openai.com/api/docs/models/gpt-6-sol and /gpt-6-luna.
  // Skills inherit the gpt-5.6-sol / gpt-5.6-luna baselines.
  'gpt-6-sol': {
    model: 'gpt-6-sol',
    provider: 'openai',
    displayName: 'GPT-6 Sol',
    costPer1MTokens: 6, // $2.00 in / $10.00 out ($0.20 cached)
    contextWindow: CLIPROXY_GPT56_CONTEXT_WINDOW,
    maxOutputTokens: 128_000,
    minTier: 'plus',
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    skills: {
      'code-generation': 98,
      'code-review': 95,
      debugging: 97,
      planning: 96,
      documentation: 93,
      testing: 95,
      security: 92,
      performance: 93,
      synthesis: 95,
      speed: 65,
      'context-length': 95,
    },
    notes: 'OpenAI GPT-6 mid tier (September 2026), successor to gpt-5.6-sol at half its API price. Pinned to the 272K billing tier (CLIPROXY_GPT56_CONTEXT_WINDOW) — >272K input is billed 2x in / 1.5x out for the full request (PAN-3388). No [372k] variant: the 372K pin was measured on gpt-5.6-sol only. 1.05M marketing context.',
  },

  // GPT-6.1 Sol (2026-09-29). Codex 0.159.0 `codex debug models`: context_window 272000,
  // max_context_window 872000, supported_in_api true, default effort low.
  // Pricing and 1.05M context / 128K output: developers.openai.com/api/docs/models/gpt-6.1-sol.
  // Skills inherit the gpt-6-sol baseline.
  'gpt-6.1-sol': {
    model: 'gpt-6.1-sol',
    provider: 'openai',
    displayName: 'GPT-6.1 Sol',
    costPer1MTokens: 6, // $2.00 in / $10.00 out ($0.10 cached)
    contextWindow: CLIPROXY_GPT56_CONTEXT_WINDOW,
    maxOutputTokens: 128_000,
    minTier: 'plus',
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    skills: {
      'code-generation': 98,
      'code-review': 95,
      debugging: 97,
      planning: 96,
      documentation: 93,
      testing: 95,
      security: 92,
      performance: 93,
      synthesis: 95,
      speed: 65,
      'context-length': 95,
    },
    notes: 'OpenAI GPT-6.1 mid tier (September 29, 2026), successor to gpt-6-sol at the same API price with half the cached-input price. Pinned to the 272K billing tier (CLIPROXY_GPT56_CONTEXT_WINDOW) — >272K input is billed 2x in / 1.5x out for the full request (PAN-3388). No [372k] variant. 1.05M marketing context. Codex under ChatGPT sign-in needs CLI 0.159.0+.',
  },

  // GPT-6.1 Terra (2026-10-26). Codex 0.159.0 `codex debug models`: context_window 500000,
  // max_context_window 872000, supported_in_api true, default effort low; pinned to 272K (PAN-4633 D3).
  // Pricing and 1.05M context / 128K output: developers.openai.com/api/docs/models/gpt-6.1-terra.
  // Skills inherit the gpt-5.6-terra baseline.
  'gpt-6.1-terra': {
    model: 'gpt-6.1-terra',
    provider: 'openai',
    displayName: 'GPT-6.1 Terra',
    costPer1MTokens: 3, // $1.00 in / $5.00 out ($0.05 cached)
    contextWindow: CLIPROXY_GPT56_CONTEXT_WINDOW,
    maxOutputTokens: 128_000,
    minTier: 'plus',
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    skills: {
      'code-generation': 97,
      'code-review': 94,
      debugging: 96,
      planning: 95,
      documentation: 92,
      testing: 94,
      security: 91,
      performance: 92,
      synthesis: 94,
      speed: 70,
      'context-length': 95,
    },
    notes: 'OpenAI GPT-6.1 workhorse tier (October 26, 2026), below gpt-6.1-sol in the slot gpt-5.6-terra fills for GPT-5.6. Pinned to the 272K billing tier (CLIPROXY_GPT56_CONTEXT_WINDOW) — >272K input is billed 2x in / 1.5x out for the full request (PAN-3388). No [372k] variant. 1.05M marketing context. Codex under ChatGPT sign-in needs CLI 0.159.0+. The claude-code route through CLIProxy 7.3.16 was verified on 2026-11-11 (PAN-4634).',
  },

  // GPT-6.3 Astra (PAN-6432, verified 2026-12-11). Codex 0.177.1 `codex debug models`: context_window 272000,
  // max_context_window 872000, supported_in_api true, default effort medium. Codex also offers ultra and
  // persistent efforts; Overdeck exposes low through max. Same price as gpt-6.2-astra, whose skills it inherits.
  // CLIProxy 8.0.71 did not list or serve it on 2026-12-11, so it is not in GPT_56_MODELS.
  'gpt-6.3-astra': {
    model: 'gpt-6.3-astra',
    provider: 'openai',
    displayName: 'GPT-6.3 Astra',
    costPer1MTokens: 24, // $8.00 in / $40.00 out ($0.40 cached)
    contextWindow: CLIPROXY_GPT56_CONTEXT_WINDOW,
    minTier: 'plus',
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    skills: {
      'code-generation': 99,
      'code-review': 97,
      debugging: 98,
      planning: 98,
      documentation: 95,
      testing: 96,
      security: 95,
      performance: 95,
      synthesis: 97,
      speed: 55,
      'context-length': 95,
    },
    notes: 'OpenAI GPT-6.3 flagship (December 11, 2026), successor to gpt-6.2-astra at the same API price. Pinned to the 272K billing tier (CLIPROXY_GPT56_CONTEXT_WINDOW) (PAN-3388). No [372k] variant. Codex under ChatGPT sign-in needs CLI 0.177.1+. Not served by CLIProxy 8.0.71 (checked 2026-12-11); use the Codex harness.',
  },

  // GPT-6.2 Astra and GPT-6.2 Sol (PAN-5522, verified 2026-11-18). Codex 0.170.0 `codex debug models`:
  // astra context_window 272000, sol context_window 500000, both max_context_window 872000,
  // supported_in_api true, default effort low; both pinned to 272K like the rest of the GPT-6 family.
  // Pricing: developers.openai.com/api/docs/pricing (checked 2026-11-18). Astra inherits gpt-6-astra's
  // skills, Sol inherits gpt-6.1-sol's. CLIProxy 8.0.71 listed and served both on 2026-11-18.
  'gpt-6.2-astra': {
    model: 'gpt-6.2-astra',
    provider: 'openai',
    displayName: 'GPT-6.2 Astra',
    costPer1MTokens: 24, // $8.00 in / $40.00 out ($0.40 cached)
    contextWindow: CLIPROXY_GPT56_CONTEXT_WINDOW,
    minTier: 'plus',
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    skills: {
      'code-generation': 99,
      'code-review': 97,
      debugging: 98,
      planning: 98,
      documentation: 95,
      testing: 96,
      security: 95,
      performance: 95,
      synthesis: 97,
      speed: 55,
      'context-length': 95,
    },
    notes: 'OpenAI GPT-6.2 flagship (November 2026), successor to gpt-6-astra. Pinned to the 272K billing tier (CLIPROXY_GPT56_CONTEXT_WINDOW): input over 272K bills $16 in / $0.80 cached / $60 out per 1M for the full request (PAN-3388). No [372k] variant. Codex under ChatGPT sign-in needs CLI 0.170.0+.',
  },

  'gpt-6.2-sol': {
    model: 'gpt-6.2-sol',
    provider: 'openai',
    displayName: 'GPT-6.2 Sol',
    costPer1MTokens: 6, // $2.00 in / $10.00 out ($0.10 cached)
    contextWindow: CLIPROXY_GPT56_CONTEXT_WINDOW,
    minTier: 'plus',
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    skills: {
      'code-generation': 98,
      'code-review': 95,
      debugging: 97,
      planning: 96,
      documentation: 93,
      testing: 95,
      security: 92,
      performance: 93,
      synthesis: 95,
      speed: 65,
      'context-length': 95,
    },
    notes: 'OpenAI GPT-6.2 mid tier (November 2026), successor to gpt-6.1-sol at the same API price. Pinned to the 272K billing tier (CLIPROXY_GPT56_CONTEXT_WINDOW): input over 272K bills $4 in / $0.20 cached / $15 out per 1M for the full request (PAN-3388). No [372k] variant. Codex under ChatGPT sign-in needs CLI 0.170.0+.',
  },

  // GPT-6 Rosalind (life sciences, released 2026-10-30) and GPT-6 Astra for Law: prices per
  // developers.openai.com/api/docs/pricing (checked 2026-11-02). Their model pages 404, so no
  // native window, max output or effort set is published; the 272K pin is the Codex harness pin
  // (runtimes/codex.ts gpt-6- branch). Skills are unranked (domain models, not benchmarked).
  'gpt-6-rosalind': {
    model: 'gpt-6-rosalind',
    provider: 'openai',
    displayName: 'GPT-6 Rosalind',
    costPer1MTokens: 45, // $15.00 in / $75.00 out ($1.50 cached)
    contextWindow: CLIPROXY_GPT56_CONTEXT_WINDOW,
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 95 },
    notes: 'OpenAI life-sciences model (2026-10-30). API access is limited to OpenAI\'s trusted-access program; absent from the Codex 0.159.0 ChatGPT-sign-in catalog, so no Codex floor is measured. Codex harness only (not served via CLIProxy). Pinned to the 272K billing tier; >272K input bills $30/$3/$112.50. Effort levels inherited from the GPT-6 family. Capability scores are unranked pending evaluation.',
  },
  'gpt-6-astra-law': {
    model: 'gpt-6-astra-law',
    provider: 'openai',
    displayName: 'GPT-6 Astra for Law',
    costPer1MTokens: 30, // $10.00 in / $50.00 out ($1.00 cached), promotional through at least 2026-12-31
    contextWindow: CLIPROXY_GPT56_CONTEXT_WINDOW,
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    skills: { 'code-generation': 0, 'code-review': 0, debugging: 0, planning: 0, documentation: 0, testing: 0, security: 0, performance: 0, synthesis: 0, speed: 0, 'context-length': 95 },
    notes: 'OpenAI legal model configuration of GPT-6 Astra. Promotional pricing at least through 2026-12-31. Absent from the Codex 0.159.0 ChatGPT-sign-in catalog, so no Codex floor is measured. Codex harness only (not served via CLIProxy). The 272K window is the Codex harness pin; no long-context price is listed. Effort levels inherited from the GPT-6 family. Capability scores are unranked pending evaluation.',
  },

  'gpt-6-luna': {
    model: 'gpt-6-luna',
    provider: 'openai',
    displayName: 'GPT-6 Luna',
    costPer1MTokens: 0.3, // $0.10 in / $0.50 out ($0.01 cached)
    contextWindow: CLIPROXY_GPT56_CONTEXT_WINDOW,
    maxOutputTokens: 128_000,
    minTier: 'plus',
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    skills: {
      'code-generation': 82,
      'code-review': 78,
      debugging: 76,
      planning: 72,
      documentation: 80,
      testing: 76,
      security: 68,
      performance: 72,
      synthesis: 75,
      speed: 90,
      'context-length': 90,
    },
    notes: 'OpenAI GPT-6 fast/cheap tier (September 2026), successor to gpt-5.6-luna. Pinned to the 272K billing tier (CLIPROXY_GPT56_CONTEXT_WINDOW) — >272K input is billed 2x in / 1.5x out for the full request (PAN-3388). No [372k] variant: the 372K pin was measured on gpt-5.6-sol only. 1.05M marketing context.',
  },

} satisfies Record<string, ModelCapability>;
