# Model context and effort audit — 2026-09-07

Picker context labels describe the configured session budget. They are not a claim about the provider's largest API window, the amount of free space left, or a subscription entitlement. The available-models response includes the exact `contextWindow` token count. Conventional binary tiers use 256K for 262,144 and 1M for 1,048,576; decimal provider limits remain decimal. Runtime overhead and reserved response space reduce usable input.

| Models | Configured tokens | Evidence and constraints |
| --- | ---: | --- |
| GPT-6 Astra, Sol, Luna, Rosalind, Astra for Law; GPT-6.1 Sol, Terra; GPT-5.6 Sol, Terra, Luna | 272,000 | Installed Codex catalog default (GPT-6 Sol/Luna: Codex 0.157.1 catalog, 272,000 default / 872,000 max; GPT-6.1 Sol: Codex 0.159.0 catalog, 272,000 default / 872,000 max; GPT-6.1 Terra: Codex 0.159.0 catalog, 500,000 default / 872,000 max, pinned to 272,000); explicit managed `model_context_window` pin. GPT-6 Rosalind / Astra for Law: model pages unpublished (404, 2026-11-02); 272,000 is the Codex harness pin. |
| GPT-5.6 `[372k]` choices | 372,000 | Explicit opt-in; launch strips the Overdeck suffix while retaining the larger configuration. |
| Fable 5.2, Fable 5.1, Fable 5, Opus 5.6/5.5/5/4.8/4.7, Sonnet 5.6/5.5/5, Haiku 5.5 | 1,000,000 | Native 1M models. Claude account restrictions or a disabled-1M setting can reduce this. |
| Opus 4.6, Sonnet 4.6, Haiku 4.5 | 200,000 | Claude Code runs bare Opus 4.6 and Sonnet 4.6 at 200K; their 1M API window needs the plan-gated [1m] variant (Sonnet 4.6 [1m] uses usage credits on every subscription plan). Haiku 4.5 is 200K natively. |
| Gemini Helium | 1,048,576 | Google model page; 65,536 max output (PAN-8044). Gemini runs only on Antigravity. |
| Gemini 3.8 Flash, 3.5 Flash Lite | 1,048,576 | Google input limit; 65,536 max output. New models provisioned into the omp registry. |
| GLM 5.4 / 5.3 / 5.2 | 1,000,000 | 128K max output. GLM 5.4 and 5.3 accept Low/High/Max and always reason. |
| GLM 5.1 | 200,000 | Retained previous model. |
| MiniMax M4 / Highspeed | 1,000,000 | MiniMax models page; 256K max output (PAN-8044). |
| MiniMax M3, M3.1 Flash | 1,000,000 | Latest coding models; M3 installed runtime agrees. M3.1 Flash per the MiniMax models page (PAN-4825). |
| MiniMax M2.7 / Highspeed | 204,800 | Retained previous generation. |
| MiMo V2.6 Pro / Flash / Pro UltraSpeed | 1,048,576 | Official model pages: 1M context, 128K max output. V2.5 / Pro were retired 2026-10-21 (PAN-4825). |
| Qwen4 Max | 1,000,000 | Alibaba Model Studio page; 131,072 max output, 262,144 with thinking (PAN-8044). |
| Qwen 3.7 Plus / 3.8 Flash | 1,000,000 | Official model pages give the exact decimal context and 131,072 max output. |
| Kimi K3 256K / K2.7 Code Highspeed | 262,144 | Installed Kimi CLI 0.40.1 catalog; Highspeed rechecked with Kimi CLI 2.0.2 (2026-11-02). |
| Kimi K3 1M | 1,048,576 | Installed Kimi CLI 0.40.1 catalog. |
| Kimi K3.1 Pro / Highspeed | 1,048,576 | Installed Kimi CLI 2.0.2 catalog (2026-11-02); no 256K tier. |
| Kimi K3.2 Flash | 1,048,576 | Kimi platform and Kimi Code pages; not in the installed Kimi CLI 2.11.1 catalog (PAN-8044, CP-1). |
| Kimi K2.8 Preview (`kimi-code/kimi-for-coding`) | 1,048,576 | Installed Kimi CLI 2.0.2 catalog (2026-11-02); effort low/high/max. |
| Grok 4.3, Mistral Large 4 | 1,000,000 | Official xAI and Mistral model pages (PAN-4825). |
| Mistral 5 Flash / Nano | 1,048,576 | Mistral model pages; 256K max output; Public Preview (PAN-8044). |
| Grok 4.7, 4.6, 4.5 | 500,000 | Official xAI models page (PAN-4825, PAN-8044). |
| Grok 5 (beta) | 576,000 | [Model page](https://docs.grok.com/docs/models/grok-5-beta), input and output together (PAN-8565, 2027-01-02). |
| GPT OSS 120B / 20B (Groq), GPT OSS 120B (Cerebras) | 131,072 | Groq models page; Cerebras paid tier (65K on its free tier) (PAN-4825). |
| Qwen3.8 27B (Groq), Qwen 3.8 27B (Cerebras) | 131,072 | Groq: 16,384 max completion. Cerebras: 40,960 max output (PAN-8044). |
| Inkling 2 Small (Cerebras) | 262,144 | Limited preview; 40,960 max output (PAN-8044). |
| Muse Ember 1.1 | 1,048,576 | Meta models page; 524,288 max output (PAN-8044). |
| Muse Wonder 1.0, Spark 1.3, Spark 1.3 Contributor, Ember 1.0 | 1,048,576 | Meta models page. The Muse Code 1.4.15 catalog reports a 1,007,997-token context limit and a 128,000-token output limit for all four; Meta documents 524,288 max output for Ember (PAN-5106). |

Other retained entries show their existing configured budget. This audit does not silently raise every older model to its largest advertised API window. Known non-Anthropic models routed through Claude Code receive both `CLAUDE_CODE_AUTO_COMPACT_WINDOW` and `CLAUDE_CODE_MAX_CONTEXT_TOKENS`; supplying only the first can leave Claude's unknown-model 200K ceiling in place.

## Codex limits and billing

The installed Astra catalog distinguishes a 272,000 default window from an 872,000 maximum configuration override. The public API advertises 1,050,000. These are different surfaces. Codex's 95% effective-window allowance explains a displayed 258,400 usable window when configured for 272,000; it does not explain the provider's 872,000 maximum.

A standalone CLI user can explicitly request `codex -m gpt-6.3-astra -c model_context_window=872000`. Overdeck keeps 272,000 as the default. No 872K Overdeck picker choice is added by this change.

API long-input pricing and subscription allowance consumption are distinct. Do not apply the API's greater-than-272K price multiplier as a verified subscription-credit multiplier. Historical GPT 5.2–5.5 records and token prices remain; new choices are removed and old configuration references resolve to the corresponding 5.6 tier.

## Price labels

Anthropic badges use the published equal input/output average: Fable $30/M, Opus 5.6 and Opus 5.5 $12/M, Opus 5 and earlier $15/M, Haiku 4.5 $3/M, and Haiku 5.5 $0.3/M (its rate for prompts up to 100K tokens; prompts over 100K tokens cost 5× on every component, which cost tracking applies per request). Earlier Fable/Opus values were inflated ranking heuristics displayed as dollar prices. Sonnet 5 remains $2/M input and $10/M output; the planned September increase was cancelled. Sonnet 5.5 cache reads dropped from $0.20/M to $0.10/M on 2026-10-07. See [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing). These API estimates are not subscription charges. Unverified DashScope zero-price placeholders say “See pricing” rather than claiming free usage.

## Effort

Managed Codex configuration and app-server turns explicitly default to High. `resolveEffort()` (`src/lib/agents/resolve-effort.ts`) resolves the selected effort for `pan start` work-agent spawns, planning (`spawnPlanningSession`), `pan strike`, and definition-less role runs (review sub-roles, the standing supervisor) and their codex/omp launcher fields; see [Reasoning effort](../configuration/effort.mdx). `resolveRelaunchEffort()` (`src/lib/agents/relaunch-effort.ts`) re-applies the persisted `state.effort` on every relaunch path — resume, restart, crash recovery, the messaging fresh-launch fallback, session rotation, crash respawn, and cloister model handoff — re-clamping it to the relaunch's model and harness instead of letting the launcher fall back to the role frontmatter default (PAN-4253). Conversation launches still resolve effort ad hoc, pending #4254. A live app-server picker change is acknowledged before conversation metadata is updated and applies to later turns. It cannot change a turn already running. Old hosts must be restarted to load the new control operation.

Managed omp launches explicitly supply `--thinking high` unless an effort was chosen. Native Kimi and ACP launches initialize the chosen effort. K3 supports Low/High/Max; saved Medium maps to High and Extra High maps to Max. K2.8 Preview (`kimi-code/kimi-for-coding`) supports Low/High/Max the same way. K2.7 Code Highspeed has no adjustable effort, so its picker does not advertise one. ACP live updates wait for provider acceptance. Terminal-only sessions use launch settings and their native terminal controls; a dashboard-only label change is not treated as a runtime update.

Kimi's bare Overdeck `k3` historically denotes the smaller window. It now translates to the real `k3-256k` endpoint; `k3[1m]` remains Claude Code's full-window syntax. Native aliases retain the CLI's own namespace. Claude tier environment values use the same 256K route. The retired K2 ids run as K3.1 Pro (PAN-8044). K3.1 Pro and K3.2 Flash ids (`k3.1-pro`, `k3.1-pro-highspeed`, `k3.2-flash`) are sent unchanged to the coding endpoint and with a `kimi-` prefix (`kimi-k3.1-pro`) to the Moonshot platform endpoint.

## Sources

- [OpenAI API pricing](https://developers.openai.com/api/docs/pricing), checked 2026-11-02: `gpt-6-rosalind` $15/M input, $1.50/M cached, $75/M output (>272K: $30/$3/$112.50), trusted-access only; `gpt-6-astra-law` $10/$1/$50, promotional through at least 2026-12-31; `gpt-5.6-sol` $4/$0.40/$20, promotional through at least 2026-11-21 with no post-promo rate published.
- [Claude model deprecations](https://platform.claude.com/docs/en/about-claude/model-deprecations): `claude-sonnet-4-5` retires 2026-11-30 (Anthropic recommends `claude-sonnet-5-5`; Overdeck migrates saved selections to `claude-sonnet-4-6`).
- [OpenAI Astra API model](https://developers.openai.com/api/docs/models/gpt-6-astra)
- [OpenAI API pricing](https://developers.openai.com/api/docs/pricing), checked 2026-11-18: `gpt-6.2-astra` $8/M input, $0.40/M cached, $40/M output (>272K: $16/$0.80/$60); `gpt-6.2-sol` $2/$0.10/$10 (>272K: $4/$0.20/$15). Codex CLI 0.170.0 `codex debug models` lists both with max_context_window 872000 (astra context_window 272000, sol 500000); Overdeck pins both to 272K.
- OpenAI GPT-6.3 Astra launch (2026-12-11), checked 2026-12-11: `gpt-6.3-astra` $8/M input, $0.40/M cached, $40/M output (OpenAI launch coverage and the ChatGPT Enterprise rate card). Codex CLI 0.177.1 `codex debug models` lists it with context_window 272000, max_context_window 872000 and efforts low through max plus ultra and persistent; 0.175.0, 0.176.0, 0.176.1 and 0.177.0 do not list it. Overdeck pins it to 272K and offers low through max. CLIProxy 8.0.71 does not serve it.
- [OpenAI GPT-6 Sol API model](https://developers.openai.com/api/docs/models/gpt-6-sol): `gpt-6-sol`, 1.05M context, 128K maximum output, $2/M input, $0.20/M cached input, $10/M output; >272K input bills 2x input / 1.5x output.
- [OpenAI GPT-6.1 Sol API model](https://developers.openai.com/api/docs/models/gpt-6.1-sol): `gpt-6.1-sol`, 1.05M context, 128K maximum output, $2/M input, $0.10/M cached input, $10/M output; >272K input bills 2x input / 1.5x output.
- [OpenAI GPT-6.1 Terra API model](https://developers.openai.com/api/docs/models/gpt-6.1-terra): `gpt-6.1-terra`, 1.05M context, 922K maximum input, 128K maximum output, $1/M input, $0.05/M cached input, $5/M output; >272K input bills 2x input / 1.5x output.
- [OpenAI GPT-6 Luna API model](https://developers.openai.com/api/docs/models/gpt-6-luna): `gpt-6-luna`, 1.05M context, 128K maximum output, $0.10/M input, $0.01/M cached input, $0.50/M output; same long-input tier.
- [Codex configuration reference](https://developers.openai.com/codex/config-reference)
- [Claude Code model, effort, and context configuration](https://code.claude.com/docs/en/model-config): Fable 5.1 requires Claude Code 2.1.255 or newer. Availability depends on the account.
- [Claude Opus 5.6](https://platform.claude.com/docs/en/models/opus-5-6/overview): `claude-opus-5-6`, released 2026-12-21, 1M context, 128K maximum output, $4/M input, $20/M output, $0.20/M cache reads, $5/M 5-minute and $8/M 1-hour cache writes. Claude Code 2.1.354 is the first version that lists it (2.1.353 does not, checked 2026-12-21).
- [Claude Sonnet 5.6](https://platform.claude.com/docs/en/models/sonnet-5-6/overview): `claude-sonnet-5-6`, released 2026-12-21, 1M context, 128K maximum output, $2/M input, $10/M output, $0.10/M cache reads, $2.50/M 5-minute and $4/M 1-hour cache writes; same Claude Code floor (2.1.354).
- [Claude Opus 5.5](https://platform.claude.com/docs/en/models/opus-5-5/overview): `claude-opus-5-5`, 1M context, 128K maximum output, $4/M input, $20/M output, and $0.20/M cache reads.
- [Claude Sonnet 5.5](https://platform.claude.com/docs/en/models/sonnet-5-5/overview): `claude-sonnet-5-5`, 1M context, 128K maximum output, $2/M input, $10/M output, $0.10/M cache reads (cut from $0.20/M on 2026-10-07); requires Claude Code 2.1.284 or newer.
- [Claude Haiku 5.5](https://platform.claude.com/docs/en/models/haiku-5-5/overview): `claude-haiku-5-5`, released 2026-10-07, 1M context, 128K maximum output; prompts up to 100K tokens $0.10/M input, $0.50/M output, $0.01/M cache reads, and prompts over 100K tokens $0.50/M, $2.50/M and $0.05/M; adaptive thinking on by default at medium effort; `budget_tokens` and non-default sampling parameters return 400; its tokenizer counts about 30% more tokens than Haiku 4.5; requires Claude Code 2.1.293 or newer.
- [Claude Fable 5.2](https://platform.claude.com/docs/en/models/fable-5-2/overview): `claude-fable-5-2`, released 2026-11-09, 1M context, 128K maximum output, $8/M input, $40/M output, $0.20/M cache reads, $10/M 5-minute and $16/M 1-hour cache writes; requires Claude Code 2.1.321 or newer.
- [Fable 5.1](https://platform.claude.com/docs/en/models/fable-5-1/overview) and [pricing changes](https://platform.claude.com/docs/en/models/fable-5-1/whats-new-fable-5-1): $10/M input, $50/M output, $0.25/M cache reads.
- [Gemini 4 Argon](https://ai.google.dev/gemini-api/docs/generate-content/latest-model): `gemini-4-argon`, GA 2026-10-13; introductory $2/M input, $10/M output, $0.10/M cached input through 2026-11-30, then $4/M, $20/M and $0.20/M; thinking levels low/medium/high; sampling parameters ignored; explicit context caching removed.
- [Gemini 4 Neon](https://aistudio.google.com/docs/models/gemini-4-neon): `gemini-4-neon`, released November 2026 (checked 2026-11-21); 1,048,576-token window, 65,536 max output; $3/M input, $15/M output, $0.15/M cached input; thinking levels low/medium/high/xhigh; sampling parameters ignored.
- [Gemini 4 Carbon](https://aistudio.google.com/docs/models/gemini-4-carbon): `gemini-4-carbon`, released November 2026 (checked 2026-11-21); 1,048,576-token window, 65,536 max output; introductory $2/M input, $10/M output, $0.10/M cached input through 2026-11-30, then $4/M, $20/M and $0.20/M; thinking levels low/medium/high; sampling parameters ignored.
- [Gemini 4 Hydrogen](https://aistudio.google.com/docs/models/gemini-4-hydrogen): `gemini-4-hydrogen`, released November 2026 (checked 2026-11-21); 1,048,576-token window, 65,536 max output; $1.50/M input, $7.50/M output, $0.075/M cached input; thinking levels low/medium/high/xhigh; sampling parameters ignored.
- [Gemini deprecations](https://aistudio.google.com/docs/deprecations): from 2026-12-01 Google routes `gemini-2.5-pro` to `gemini-3.8-flash` and `gemini-2.5-flash` to `gemini-3.5-flash-lite` (checked 2026-11-21).
- [Gemini model catalog](https://ai.google.dev/gemini-api/docs/models), [3.8 Flash](https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash), [3.5 Flash Lite](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite), [3.6 Flash](https://ai.google.dev/gemini-api/docs/models/gemini-3.6-flash), [3.1 Flash Lite](https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-lite), [pricing](https://ai.google.dev/gemini-api/docs/pricing), [deprecations](https://ai.google.dev/gemini-api/docs/deprecations).
- [GLM 5.3](https://docs.z.ai/guides/llm/glm-5.3): some accounts with a Coding Plan history currently require the OpenAI-compatible endpoint; the Anthropic route is not universally available.
- [GLM 5.3 Flash/FlashX](https://docs.z.ai/guides/llm/glm-5.3-flash) and [Z.AI pricing](https://docs.z.ai/guides/overview/pricing): 1M context, 128K output, effort low/high/max.
- [MiniMax model catalog](https://platform.minimax.io/docs/guides/models-intro).
- [MiMo pay-as-you-go pricing](https://mimo.mi.com/docs/en-US/price/pay-as-you-go) (V2.5 retirement notice), [MiMo V2.6 Pro](https://mimo.mi.com/models/en-US/mimo-v2.6-pro), [V2.6 Flash](https://mimo.mi.com/models/en-US/mimo-v2.6-flash), [V2.6 Pro UltraSpeed](https://mimo.mi.com/models/en-US/mimo-v2.6-pro-ultraspeed).
- [Qwen 3.7 Plus](https://www.alibabacloud.com/help/en/model-studio/qwen3-7-plus), [Qwen 3.8 Flash](https://help.aliyun.com/en/model-studio/qwen3-8-flash), [Qwen 3.8 Max](https://www.alibabacloud.com/help/en/model-studio/qwen3-8-max) (1,000,000-token window), [Model Studio pricing](https://www.alibabacloud.com/help/en/model-studio/model-pricing), [deprecations](https://docs.modelstudio.console.alibabacloud.com/pt-br/model-studio/model-depreciation).
- [Kimi models](https://www.kimi.com/code/docs/en/kimi-code/models.html), [Claude Code integration](https://www.kimi.com/code/docs/en/third-party-tools/claude-code.html).

Provider request-shape tests verify propagation without spending subscription credits. They do not establish every account's entitlement or prove a full-capacity million-token request succeeds.

## November 2026 refresh (PAN-4825)

Every fact below was re-read from the official source on 2026-11-02 before the catalog changed.

**Verified**

- [MiMo pay-as-you-go pricing](https://mimo.mi.com/docs/en-US/price/pay-as-you-go): "Xiaomi MiMo-V2.5-Pro and MiMo-V2.5 were retired on Oct 21, 2026, at 10:00 (UTC+8), and their model IDs no longer work." Real-time USD per 1M tokens: `mimo-v2.6-pro` $0.435 in / $0.0036 cached / $0.87 out; `mimo-v2.6-flash` $0.14 / $0.0028 / $0.28; `mimo-v2.6-pro-ultraspeed` $4.35 / $0.036 / $8.70.
- [MiMo V2.6 Pro](https://mimo.mi.com/models/en-US/mimo-v2.6-pro), [V2.6 Pro UltraSpeed](https://mimo.mi.com/models/en-US/mimo-v2.6-pro-ultraspeed), [V2.6 Flash](https://mimo.mi.com/models/en-US/mimo-v2.6-flash): 1M context and 128K max output for all three; Flash accepts image, video, audio and text input.
- [Groq deprecations](https://console.groq.com/docs/deprecations): `llama-3.3-70b-versatile` and `llama-3.1-8b-instant` shut down 2026-08-16 (replacements `openai/gpt-oss-120b` and `openai/gpt-oss-20b`); `qwen-qwq-32b` shut down 2025-07-14 (Groq named `qwen/qwen3-32b`); `gemma2-9b-it` shut down 2025-10-08 (Groq named `llama-3.1-8b-instant`). The [Groq models page](https://console.groq.com/docs/models) still lists both Llama ids; the deprecations page is treated as authoritative.
- [Groq models](https://console.groq.com/docs/models): `openai/gpt-oss-120b` 131,072 context, 65,536 max completion, $0.15 in / $0.60 out; `openai/gpt-oss-20b` 131,072, 65,536, $0.075 / $0.30.
- [Cerebras deprecations](https://inference-docs.cerebras.ai/support/deprecation): `llama3.1-70b` deprecated 2025-01-17; `llama-3.3-70b` deprecated 2026-02-16 → GPT OSS 120B; `llama3.1-8b` deprecated 2026-05-27 → GPT OSS 120B.
- [Cerebras GPT OSS](https://inference-docs.cerebras.ai/models/openai-oss): API id `gpt-oss-120b`; 131k context and 40k max output on the paid tier (65k / 32k free); $0.35 in / $0.75 out.
- [Mistral Large 4](https://docs.mistral.ai/models/mistral-large-4-0.md): API names `mistral-large-4` and `mistral-large-4-0`, released 2026-10-06, Public Preview, 1M context, $0.70 in / $0.07 cached / $2.10 out.
- [xAI models](https://docs.x.ai/docs/models): `grok-4.7` 500k context, $2.00 / $0.50 cached / $6.00 below 200k prompt tokens and $4.00 / $1.00 / $12.00 for every token once a prompt reaches 200k; `grok-4.3` 1M context, $1.25 / $0.20 / $2.50 and $2.50 / $0.40 / $5.00 at ≥200k; `grok-build-0.1` still listed.
- [MiniMax pricing](https://platform.minimax.io/docs/guides/pricing) and [models](https://platform.minimax.io/docs/guides/models-intro): `MiniMax-M3.1-Flash` $0.15 in / $0.60 out / $0.015 cache read at every input length, 1M context, "tunable thinking depth"; `MiniMax-M3` Standard ≤512K input $0.30 / $1.20 / $0.06, >512K input $0.60 / $2.40 / $0.12.
- [Meta reasoning](https://dev.meta.ai/docs/reasoning): `max` is "Supported by `muse-wonder-1.0` and `muse-spark-1.3`; not available with `muse-spark-1.3-contributor`."
- [Kimi Code models](https://www.kimi.com/code/docs/en/kimi-code/models.html), matching Kimi CLI 2.0.2 `kimi provider list --json`: `kimi-for-coding` is "K2.8 Preview", up to 1,048,576 tokens, effort low/high/max (default max); `kimi-for-coding-highspeed` is "K2.7 Code Highspeed", up to 262,144 tokens, and "does not support adjustable thinking effort."

**Changed**

- Added `mimo-v2.6-pro`, `mimo-v2.6-flash`, `mimo-v2.6-pro-ultraspeed`; retired `mimo-v2.5-pro` → `mimo-v2.6-pro` and `mimo-v2.5` → `mimo-v2.6-flash`. MiMo tier slots are V2.6 Pro / Pro / Flash, the haiku slot is V2.6 Flash, and the settings connection test probes `mimo-v2.6-pro`.
- Added Groq `openai/gpt-oss-120b` and `openai/gpt-oss-20b`, routed to Groq ahead of the OpenRouter slash catch-all. Retired `llama-3.3-70b-versatile` and `qwen-qwq-32b` → `openai/gpt-oss-120b`, and `llama-3.1-8b-instant` and `gemma2-9b-it` → `openai/gpt-oss-20b`. Groq tier slots are 120B / 120B / 20B.
- Added Cerebras `gpt-oss-120b`; retired `llama3.3-70b`, `llama-3.3-70b`, `llama3.1-70b` and `llama3.1-8b` → `gpt-oss-120b`. Every Cerebras tier slot is `gpt-oss-120b`.
- Added `mistral-large-4-0`, `grok-4.7`, `grok-4.3` and `MiniMax-M3.1-Flash`.
- `MiniMax-M3` notes now carry the >512K input rate.
- `muse-wonder-1.0` and `muse-spark-1.3` list `max` effort; the Muse harness still sends at most `xhigh`.
- `kimi-code/kimi-for-coding` is K2.8 Preview: 1,048,576 context and low/high/max effort. `kimi-code/kimi-for-coding-highspeed` is named K2.7 Code Highspeed.

**Not changed (unverified)**

- What `mistral-large-latest` resolves to: no official page says, so the `-latest` ids and Mistral tier slots are unchanged.
- MiniMax M2.7 and M2.7 Highspeed stay live. The official pricing and models pages, re-read 2026-11-02, do not mention M2.7 and show no retirement notice. Third-party sources report the models closed to new users on 2026-10-19 and retiring on 2026-11-18.
- Image input (`supportsImages`) for MiMo V2.6 and the gpt-oss ids: no live probe was run, so the flag stays unset.
- Whether Overdeck's MiMo Token-Plan endpoint (`token-plan-sgp.xiaomimimo.com`) serves the V2.6 ids: not testable without a key, so the base URL is unchanged.
- Effort levels for Grok 4.7 / 4.3, Mistral Large 4, the gpt-oss ids and MiniMax M3.1 Flash: no official page lists them.
- K2.8 Preview pricing: unpublished, so `kimi-for-coding` keeps the K2.7 rate. The claude-route ids `kimi-k2.7-code` and bare `kimi-for-coding` keep their 262,144 window and no adjustable effort.
- Muse `minimal` effort: not an Overdeck effort level.
- Groq's own replacements for QwQ (`qwen/qwen3-32b`) and Gemma (`llama-3.1-8b-instant`, itself shut down) are not used, because this refresh adds no third Groq model and a migration target must be live.
- omp/pi launches of the Groq slash ids: omp reads `openai/` as its own provider prefix, so qualifying them as `groq/openai/...` is out of scope.

## November 2026 Muse refresh (PAN-5106)

**Verified**

- Meta's [models](https://dev.meta.ai/docs/models), [pricing and rate limits](https://dev.meta.ai/docs/pricing-rate-limits) and [reasoning](https://dev.meta.ai/docs/reasoning) pages, plus the [Muse Ember model page](https://dev.meta.ai/models/muse-ember/) and [Meta's Muse Ember announcement](https://research.meta.ai/blog/muse-ember), read 2026-11-10: Muse Ember (`muse-ember-1.0`, released 2026-11-09) is Meta's low-cost Standard model, 1,048,576 context, 524,288 max output, no Contributor variant. Up to 200,000 input tokens: $0.10 input / $0.004 cached input / $0.50 output per million tokens. Above 200,000 input tokens (cached included), Meta bills the whole request at 3x every rate ($0.30 / $0.012 / $1.50). Meta's reasoning docs list `minimal` through `max` with an API default of `max`; Meta's docs support only the full `muse-ember-1.0` id, not a bare `muse-ember` alias.
- The same pages, re-read for the three existing Muse models: Wonder ($4.00 / $0.20 / $20.00, effort `minimal`-`max`, default `max`), Spark 1.3 ($1.25 / $0.15 / $4.25, effort up to `max`, default `high`), Spark 1.3 Contributor ($0.10 / $0.002 / $0.20, default `high`, no `max`). None has a long-context premium.
- Muse Code 1.4.15's locally-fetched model catalog (`source: provider_catalog`) lists `muse-ember-1.0` and accepts it on the installed TUI, with the session log's `runtime.session.metadata` record carrying `model_id: muse-ember-1.0`.
- Operator scope addition (issue comment, 2026-11-10): `muse-wonder-full-1.0` runs only inside Muse Code on the Power Usage ($50/mo) and Maximum Usage ($200/mo) plans, is not on the Meta Model API, has no per-token price, 1,048,576 context, and supports `max` effort in Muse Code. It is absent from this host's Muse Code 1.4.15 catalog (no Power/Maximum plan is configured here, and `muse usage` reports `no_allowance`), so real acceptance could not be verified and no minimum Muse Code version is recorded.

**Changed**

- Added `muse-ember-1.0` with the per-request long-context tier. `calculateCost()` gains a Muse Ember branch (3x every component above 200,000 total input tokens, cached included), and the Muse cost parser (`summarizeMuseRecords()`) now prices each `model_completed` event as its own request through `calculateCost()` instead of pricing the session aggregate by hand, so the tier applies per request rather than per session.
- Added `muse-wonder-full-1.0`, capability class `frontier`, as a Muse-harness-only subscription model: no `cost.ts` pricing row, so `getPricing()` returns `null` and cost tracking records $0.

**Not changed**

- The existing three Muse models' prices, effort lists and context windows match Meta's pages; no drift found, so no no-loss exception row was needed.
- Muse Code's catalog reports `max` for `muse-spark-1.3-contributor`, but Meta's reasoning page says `max` is "not available with `muse-spark-1.3-contributor`", so Overdeck keeps it excluded.
- Muse `minimal` effort and Meta's `max` API default are not represented as an Overdeck effort level or a default-effort field; the Muse harness row still caps launches at `xhigh`.
- `muse-spark-1.2` is not added.

## December 2026 refresh (PAN-8044)

Read on each provider's own pages on 2026-12-29. Prices are USD per 1M tokens: input / cached input / output.

| Id | Price | Context / max output | Effort | Remarks |
| --- | --- | --- | --- | --- |
| `gemini-helium` | 1.50 / 0.075 / 7.50 | 1,048,576 / 65,536 | low to xhigh | `agy models` lists it at all four levels. |
| `k3.2-flash` (platform `kimi-k3.2-flash`) | 0.30 / 0.006 / 1.20 | 1,048,576 / 131,072 default | low, high, max | See CP-1 and CP-2. |
| `glm-5.4` | 1.40 / 0.26 / 4.40 | 1,000,000 / 131,072 | low, high, max | |
| `MiniMax-M4` | 0.80 / 0.05 / 3.10 | 1,000,000 / 262,144 | low to max | |
| `MiniMax-M4-Highspeed` | 1.60 / 0.10 / 6.20 | 1,000,000 / 262,144 | low to max | |
| `qwen4-max` | 1.50 / none / 4.50 | 1,000,000 / 131,072 | low, high, xhigh | One price range up to 1M. The page names no cached price, so cached input is priced as input. |
| `mistral-5-flash` | 0.21 / 0.025 / 0.60 | 1,048,576 / 256,000 | low, high, max (plan values) | Public Preview. The page does not state the effort levels. |
| `mistral-5-nano` | 0.105 / 0.0125 / 0.30 | 1,048,576 / 256,000 | low, high, max (plan values) | As above. |
| `muse-ember-1.1` | 0.07 / 0.002 / 0.35 | 1,048,576 / 524,288 | low to max | No long-prompt rate. Muse Code 1.5.5 is installed; whether its catalog lists the id was not proven. |
| `grok-4.6` | 2.00 / 0.50 / 6.00 | 500,000 / not published | low to xhigh | Every token doubles once a prompt reaches 200K. Effort as in the Grok Build rows. |
| `grok-4.5` | 2.00 / 0.30 / 6.00 | 500,000 / not published | low to xhigh | As above. `cost.ts` keeps its older 0.50 cached rate, which was measured on the `grok` tool. |
| `qwen/qwen3.8-27b` (Groq) | 0.80 / none / 4.00 | 131,072 / 16,384 | low, medium, high | Cached input is priced as input. |
| `qwen-3.8-27b` (Cerebras) | 0.99 / none / 1.49 | 131,072 / 40,960 | low, medium, high | Cached input is priced as input. |
| `inkling-2-small` (Cerebras) | 0.19 / none / 1.50 | 262,144 / 40,960 | low to max | Limited preview, evaluation until 2027-01-13. Cached input is priced as input. |

All of them read pictures. Capability scores without a predecessor in the same family are 0 and marked unranked.

**Sources of the table,** all read 2026-12-29:

| Id | Page |
| --- | --- |
| `gemini-helium` | [model](https://aistudio.google.com/docs/models/gemini-helium), [pricing](https://aistudio.google.com/docs/pricing) |
| `k3.2-flash` | [K3.2 Flash quickstart](https://platform.kimi.ai/docs/guide/kimi-k3-2-flash-quickstart.md) (price, window, output), [Kimi Code models](https://www.kimi.com/code/docs/en/kimi-code/models.html) (id, effort), [Claude Code guide](https://www.kimi.com/code/docs/en/third-party-tools/claude-code.html) |
| `glm-5.4` | [model](https://docs.z.ai/guides/llm/glm-5.4), [pricing](https://docs.z.ai/guides/overview/pricing), [API reference](https://docs.z.ai/api-reference/llm/chat-completion) (effort) |
| `MiniMax-M4`, `MiniMax-M4-Highspeed` | [pricing](https://platform.minimax.io/docs/guides/pricing), [model matrix](https://platform.minimax.io/docs/guides/text-models-matrix.md) |
| `qwen4-max` | [model](https://www.alibabacloud.com/help/en/model-studio/qwen4-max), [pricing](https://www.alibabacloud.com/help/en/model-studio/model-pricing) |
| `mistral-5-flash` | [model](https://docs.mistral.ai/models/mistral-5-flash), [pricing](https://docs.mistral.ai/inference/pricing) |
| `mistral-5-nano` | [model](https://docs.mistral.ai/models/mistral-5-nano), [pricing](https://docs.mistral.ai/inference/pricing) |
| `muse-ember-1.1` | [models](https://dev.meta.ai/docs/models), [pricing](https://dev.meta.ai/docs/pricing-rate-limits), [reasoning](https://dev.meta.ai/docs/reasoning) |
| `grok-4.6`, `grok-4.5` | [models and pricing](https://docs.grok.com/docs/models) |
| `qwen/qwen3.8-27b` | [model](https://console.groq.com/docs/model/qwen/qwen3.8-27b) |
| `qwen-3.8-27b` | [model](https://inference-docs.cerebras.ai/models/qwen-3.8-27b.md), [reasoning](https://inference-docs.cerebras.ai/capabilities/reasoning) |
| `inkling-2-small` | [model](https://inference-docs.cerebras.ai/models/inkling-2-small.md), [reasoning](https://inference-docs.cerebras.ai/capabilities/reasoning), [end of the evaluation](https://www.cerebras.ai/pricing) |

**Prices that changed:** Groq `openai/gpt-oss-120b` 0.33 / 0.17 / 0.71 and `openai/gpt-oss-20b` 0.17 / 0.09 / 0.36.

**Retired** (`src/lib/model-retirements.ts`; a stored id stays and its successor runs):

- `gemini-4-argon` ended 2026-12-15 and runs as `gemini-4-carbon`.
- `grok-build-0.1` ended 2026-11-19 and runs as `grok-4.7`. The date comes from a search result, not from an xAI page.
- `codestral-latest` ends 2026-12-31 and runs as `mistral-large-latest`.
- Kimi K2 (`kimi-k2`, `kimi-k2.5`, `kimi-k2.6`, `K2.6-code-preview`, `kimi-k2.7-code`) runs as `k3.1-pro`. Moonshot writes that it plans "to retire all K2 series models by the end of December 2026"; it names no day, so the rows carry no date.

**Marks in the picker names:** `gemini-3.1-flash-lite` ends 2027-05-07. `kimi-code/kimi-for-coding` and `-highspeed` end 2027-01-12. `k3`, `k3[1m]`, `kimi-code/k3` and `kimi-code/k3-256k` are "retiring soon" on the Kimi Code page, without a date.

**CP-1, does the Kimi CLI serve K3.2 Flash? Not listed.** `kimi provider list --json` of Kimi CLI 2.11.1 lists `kimi-for-coding`, `kimi-for-coding-highspeed`, `k3`, `k3-256k`, `k3.1-pro` and `k3.1-pro-highspeed`. `kimi -m kimi-code/k3.2-flash` answers "not configured in config.toml". The CLI on this computer is not signed in, so its list could not refresh. Result: `k3.2-flash` has no native alias, and `kimi-code` and `acp` refuse it.

**CP-2, does the Claude Code route serve K3.2 Flash? Not decided by a request.** One request each for `k3.1-pro`, `k3.2-flash` and a made-up id to `https://api.kimi.com/coding/v1/messages` got the same answer: 403, "Your current subscription does not have access to Kimi Code right now". The refusal concerns the account and says nothing about the model. Kimi's page documents Claude Code with `k3.2-flash[1m]`, so the small tier is `k3.2-flash`, as for a machine without a key.

**Not changed (unverified):** `mistral-small-latest` is `mistral-small-4-0-26-03` on Mistral's page. `grok-build-0.1`, `codestral-latest`, `mistral-large-latest` and `mistral-small-latest` have no price row, because a first row would reprice their stored usage. The K3.1 Pro and K3 prices did not render on Kimi's page and stay as they are.

## Grok 5 beta (PAN-8565)

Read on 2027-01-02 from xAI's [model page](https://docs.grok.com/docs/models/grok-5-beta).
`grok-5-beta` is a closed beta of the xAI API: 576,000 tokens of context, text
and image input, effort `low`, `medium`, `high` and `max`. The beta price is
half the list price: $1.00 / $0.10 cached / $3.00 per 1M tokens, and $2.00 /
$0.20 / $6.00 for every token once a prompt reaches 256,000. Grok 4.x has its
threshold at 200,000.

Grok Build names no Grok 5 model yet. Overdeck invents no CLI id: it lists what
the signed-in CLI reports. No turn with Grok 5 ran during this change, because
there is no beta access.

CLI 2.0.31 keeps its sign-in under the `auth.json` scope `cursor::session` and
reads no 1.x scope, so `readGrokSignIn` follows the installed version. Signed in
(2027-01-02), its `initialize` listed 60 models of several vendors and no
Grok 5, and `grok-4.7` offered `contextWindows` of 256,000 and 500,000 with
256,000 in use. Its turn usage carries no `costUsdTicks`.

**When the beta ends,** check these on xAI's pages and change them:

- **ID.** `grok-5` is expected and `grok-5-beta` may go. Add `grok-5` beside it
  in every list, and retire `grok-5-beta` in `src/lib/model-retirements.ts` once
  xAI switches it off. Drop the access note (`src/lib/xai-model-access.ts` and
  `accessNote` in `modelCatalog.ts`) when every key gets the model.
- **Price.** The announced list price is $2.00 / $0.20 / $6.00, and $4.00 /
  $0.40 / $12.00 from 256,000 prompt tokens on. Give `grok-5` its own row in
  `src/lib/cost.ts` and its tier in `calculateCost`. The `grok-5-beta` row keeps
  the beta price for stored usage.
- **Context.** xAI announced a 1M context after the beta, at three times the
  price. Change the context window and add that tier only when the page gives
  its ID and threshold.

### Defaults changed on 2026-12-30

The operator decided the five proposals of this refresh on 2026-12-30: "yes and we definitely want 6.3 instead of 6.2" (PAN-8148). Prices are input / output in USD per 1M tokens, read 2026-12-29.

| Provider | Slot | Before | Changed on 2026-12-30 to | Difference |
| --- | --- | --- | --- | --- |
| Z.ai | big and middle tier | `glm-5.3`, 1.40 / 4.40 | `glm-5.4`, 1.40 / 4.40 | Same price, newer model. |
| MiniMax | big tier | `MiniMax-M3`, 0.30 / 1.20 | `MiniMax-M4`, 0.80 / 3.10 | About 2.6 times the price. MiniMax lists M3 under "Legacy Models". |
| MiniMax | middle and small tier | `minimax-m2.7` and `minimax-m2.7-highspeed`, 0.30 / 1.20 | `MiniMax-M3.1-Flash`, 0.15 / 0.60 | Half the price. MiniMax's pricing and model pages no longer name M2.7. |
| Alibaba | big tier | `qwen3.8-max`, 2.00 / 6.00 | `qwen4-max`, 1.50 / 4.50 | 25 % less at the list price. See the cached price below. |
| OpenAI preset | `workhorses.expensive` | `gpt-6-astra`, 10.00 / 50.00 | `gpt-6.3-astra`, 8.00 / 40.00 | 20 % less, newer model. |

The before prices of M2.7 are Overdeck's table values, because MiniMax no longer publishes them.

- Only the defaults changed. A model that somebody chose, GPT-6 Astra and GPT-6.2 Astra included, stays.
- The MiniMax-only settings defaults follow the same decision: `MiniMax-M4` in the expensive slot and `MiniMax-M3.1-Flash` in the mid and cheap slots.
- The OpenAI preset is version 3. Under ChatGPT sign-in, `gpt-6.3-astra` needs Codex CLI 0.177.1; `gpt-6-astra` needed no floor. With an older Codex the preset applies when automatic updates can bring Codex up to date at launch, and is otherwise blocked with the required version and the update command.
- CLIProxy 8.0.71 does not serve `gpt-6.3-astra`, so it does not run on the `claude-code` harness. A role with that harness set explicitly needs another model.

**`qwen4-max` cached input, read again 2026-12-30.** Alibaba's pages still print no number. The [model page](https://www.alibabacloud.com/help/en/model-studio/qwen4-max) lists explicit and implicit cache as supported, and the [pricing page](https://www.alibabacloud.com/help/en/model-studio/model-pricing) says "Context cache enjoys discounts". The [explicit cache page for Qwen4](https://www.alibabacloud.com/help/en/model-studio/explicit-cache-qwen4) gives a cache write as about 125 % (5 minutes) or 200 % (1 hour) of the input price and sends the read price to the pricing page. The [context cache page](https://www.alibabacloud.com/help/en/model-studio/context-cache) says `qwen4-max` does not follow the general ratios and refers to the Bailian console, which needs a sign-in. Nous Portal's model list shows an original cached rate of 0.075 for `qwen/qwen4-max`; that is a reseller's figure, so `cost.ts` does not use it and still prices cached input as input. A DashScope session that reuses much context can therefore show a higher cost than the bill.

**Nous Portal, read 2026-12-30.** The [model list](https://inference-api.nousresearch.com/v1/models) answered without a sign-in, with 436 models. It lists `qwen/qwen3.6-plus`, Overdeck's Nous default, at 0.325 input / 0.0325 cached / 1.95 output up to 256K prompt tokens and 1.30 / 0.13 / 3.90 above. It also lists newer Qwen models, among them `qwen/qwen4-max`. No Nous default and no price row changed: the decision does not name Nous, and a first price row would reprice stored usage.
