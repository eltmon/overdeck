# Model Routing

> **Removed.** The work-type router this page describes was replaced by roles
> and workhorse slots in PAN-1048 (`cfd48b80881`). Nothing picks a model from
> `models.overrides` or a work-type ID any more. Configure models with
> `roles.<role>.model`, `roles.review.sub.<lane>.model`, and `workhorses`; see
> [CONFIGURATION.md](CONFIGURATION.md#removed-presets-work-type-overrides-thinking-levels)
> and [MODEL-CALLS.md](MODEL-CALLS.md). This page is kept for history.
> For one-click provider lineups see
> [configuration/model-presets.mdx](../configuration/model-presets.mdx).
> For the current user-facing guide see [configuration/model-routing.mdx](../configuration/model-routing.mdx).

Overdeck routes LLM models by **work type**. A work type is a canonical routing identifier that represents a specific job slot in the Overdeck workflow (e.g., `issue-agent:implementation`, `review:security`). Every time a workflow step needs to call an LLM, Overdeck looks up which model is assigned to that step's work type.

## Terminology

| Term | What it means | Example |
|------|---------------|---------|
| **Work Type** | Internal routing identifier for a model assignment | `issue-agent:implementation`, `specialist-review-agent` |
| **Override** | Explicit per-work-type model assignment set by you | You assign `k3.1-pro` to the Implementation phase |
| **Smart Selection** | Capability-based automatic model selection when no override exists | Overdeck picks the best model for code generation automatically |
| **Provider** | LLM API provider | Anthropic, OpenAI, Google, Kimi, MiniMax, Z.AI, OpenRouter |
| **Favorite** | A model you've starred in the OpenRouter catalog so it's available for assignment | `qwen/qwen3.6-plus` |

**Important:** The terms "agent type" and "work type" are often confused. An agent type is the runtime process (e.g., the work-agent process), while a work type is the routing slot *within* that workflow. One agent type can have multiple work types — for example, the Issue Agent is a single process but has five work types (Exploration, Implementation, Testing, Documentation, Review Response). Throughout this doc and the UI, the term **work type** is used.

## How Model Resolution Works

When Overdeck needs to make an LLM call, it resolves the model through this chain:

1. **User Override** — If you've explicitly assigned a model to this work type via the dashboard, use it
2. **Smart Selection** — If no override exists, score all enabled provider models against the work type's capability requirements (code-generation, reasoning, speed, etc.) and pick the best match
3. **Provider Fallback** — If the winning model's provider is disabled, fall back to the next best model from an enabled provider
4. **Hard Fallback** — `claude-sonnet-4-6`

**Code path:** `src/lib/work-type-router.ts` → `src/lib/smart-model-selector.ts` → `src/lib/model-capabilities.ts`

## Available Providers

Overdeck supports eight model providers — seven cloud, plus a local one:

| Provider | Auth Method | Notes |
|----------|-------------|-------|
| **Anthropic** | Claude Code subscription login (default, always enabled) | Fable 5.2/5.1/5, Opus 5.6/5.5/5/4.8/4.7/4.6, Sonnet 5.6/5.5/5/4.6, Haiku 5.5/4.5 |
| **OpenAI** | Codex subscription login (via CLIProxyAPI sidecar) or API key | GPT-6.3 Astra, GPT-6.2 Sol and Astra, GPT-6.1 Terra and Sol, GPT-6 Luna; GPT-5.6 Sol and Terra with an API key only |
| **Google** | Google sign-in with the Antigravity CLI (`agy login`), Agent Platform, or API key with `antigravity_auth: api-key` | Gemini 4 Neon, Carbon and Hydrogen, Gemini Helium, 3.8 Flash, 3.6 Flash, 3.1 Pro; antigravity harness only |
| **Kimi (Moonshot)** | API key | K3.1 Pro, K3.2 Flash, K3 (retiring soon) |
| **MiniMax** | API key | M4, M4 Highspeed, M3, M3.1 Flash, M2.7, M2.7 Highspeed |
| **Z.AI** | API key | GLM 5.4, 5.3, 5.3 Flash and FlashX, 5.2, 5.1 |
| **OpenRouter** | API key (optional provider) | 200+ models including Qwen, DeepSeek, Llama |
| **Ollama (local)** | None — a local server, no key | Any pulled tag, addressed as `ollama:<tag>`; claude-code harness only |

### Provider Configuration

Each provider can be toggled on/off from the **Providers** cards in Settings. When a provider is disabled, all its models are excluded from routing and from the model assignment modal.

To configure a provider:
1. Navigate to **Settings → Providers**
2. Toggle the provider on
3. Enter the API key (or use Codex/Claude Code subscription login)
4. Optionally click **Test 2+3** to verify the key works with a simple prompt test

## Ollama (local models)

A model id beginning `ollama:` routes to the local Ollama server instead of any
cloud provider, and that prefix check runs **first** in both
`getProviderForModel` (`src/lib/providers.ts`) and `getModelProvider`
(`src/lib/model-fallback.ts`) — before the `/` catch-all that would otherwise
read an `ollama:hf.co/user/model:Q4` tag as an OpenRouter id.

`apiLaunchModelId` (`src/lib/model-context-windows.ts`) strips the prefix, so
every `--model` flag reaches the server as the bare tag through the one
launch-arg door. `canUseHarness` (`src/lib/harness-policy.ts`) pins these ids to
the `claude-code` harness: Ollama serves the Anthropic Messages API, which no
other harness speaks. The launch env is built by a live preflight in
`src/lib/agents/ollama-launch-env.ts` rather than from a provider API key, and
local runs carry no pricing row, so they record `$0`.

See [Local models (Ollama)](../configuration/local-models.mdx) for setup.

## OpenRouter

OpenRouter is a special provider that routes requests to models from multiple companies (Alibaba/Qwen, DeepSeek, Meta/Llama, Mistral, and more) through a single API key.

### Setup

1. Navigate to **Settings → Providers → OpenRouter**
2. Enter your OpenRouter API key (get one at `openrouter.ai/settings/keys`)
3. Click **Save Key**
4. Toggle the provider **ON**

### Favorites

**To assign an OpenRouter model to any work type, you must first favorite it.**

1. In the OpenRouter section, scroll to the **Model Catalog**
2. Click the star icon on any model to add it to your favorites
3. The model will now appear in the model selection modal for any work type

The note above the catalog reads: *"Must star a model to assign it to an agent via Model Assignments"* — this is enforced by the model chooser: only favorited OpenRouter models will appear in the dropdown.

Favorites are persisted on the server and synced to `~/.overdeck/config.yaml` when you save settings.

### Pricing

OpenRouter models show input/output pricing per million tokens on each model card in the catalog. Use the **free** filter to see zero-cost models. The cheapest models are highlighted with a `FREE` badge.

## Configuring Model Assignments

Model assignments are configured in **Settings → Model Routing**. This section displays all routable work types grouped by agent family:

- **Issue Agent** — Exploration, Implementation, Testing, Documentation, Review Response (5 work types)
- **Specialist Agents** — Review, Test, Merge, Inspect, UAT (5 work types)  
- **Convoy (Parallel Review Panel)** — Security, Performance, Correctness, Synthesis (4 work types)
- **Subagents** — Explore, Plan, Bash, General Purpose (4 work types)
- **Workflow Jobs** — Status Review (1 work type)
- **Planning** — Planning Agent (1 work type)
- **CLI Modes** — Interactive, Quick Command (2 work types)

### Changing a Model Assignment

1. Click any card in the Model Assignments section
2. The **Select Model** modal opens, showing:
   - **Work Type** — which routing slot you're configuring
   - **What this means** — explanation of what this work type does
   - **Required capabilities** — what skills this work type needs from its model
3. Browse models grouped by provider
4. Select a model and click **Apply Selection**
5. Click **Save Changes** in the footer to persist

### Resetting to Smart Selection

If you want Overdeck to automatically pick the best model:
1. Click **Remove Override** in the model modal, or
2. Click **Reset all to smart selection** in the summary bar at the bottom of the section

### Bulk Reset

Click **Optimal Defaults** in the footer to restore research-based optimal assignments across all work types at once.

### Advanced: Work Type Table

Below the card-based view, there's an expandable **Advanced: Work Type Overrides** section that shows all work types in a compact table format with override/preset badges and quick configure/remove actions.

## Configuration File

Model assignments are persisted in your config file (`~/.overdeck/config.yaml`):

```yaml
models:
  providers:
    anthropic: true    # always enabled
    openai: true
    google: false
    openrouter: true
    kimi: true
    minimax: false
    zai: false

  overrides:
    # Agent-specific model assignments
    issue-agent:implementation: k3.1-pro
    specialist-review-agent: claude-opus-4-6
    specialist-uat-agent: claude-opus-4-6
    subagent:explore: claude-haiku-4-5
    status-review: claude-sonnet-4-6

  gemini_thinking_level: 3

  # Anthropic model substituted when a model's provider is disabled and the
  # model has no explicit fallback entry (src/lib/model-fallback.ts).
  # Default: claude-sonnet-5-5 (src/lib/config-yaml/defaults.ts)
  provider_fallback_model: claude-sonnet-5-5
```

For OpenRouter:

```yaml
openrouter:
  favorites:
    - qwen/qwen3.6-plus
    - deepseek/deepseek-chat
```

The `models.overrides` section stores your explicit per-work-type assignments. Any work type not listed uses smart selection.

## Runtime Resolution

### Primary Agents

The `work-agent` (which handles all issue-processing phases) and `planning-agent` resolve models through `determineModel()` in `src/lib/agents.ts:537`:

1. Explicit CLI/API override (`--model` / `options.model`)
2. Explicit work type ID (`options.workType`)
3. Phase-derived work type (`issue-agent:<phase>`)
4. Cloister config default (`model_selection.default_model`)
5. Hard fallback: `claude-sonnet-4-6`

### Specialist Agents

Specialists (`review`, `test`, `merge`, `inspect`, `uat`) resolve through `specialists.ts:722`:

1. Cloister specialist override (`model_selection.specialist_models.<agent_name>`)
2. Work-type router via `specialist-<agent>`
3. Hard fallback: `claude-sonnet-4-6`

### Review Agents

Parallel review lanes are spawned by the review-agent and resolve their models through the same work-type router using their `review:*` work type ID.

### Subagents

Subagents (`explore`, `plan`, `bash`, `general-purpose`) are spawned via the Agent tool and resolve their models through the work-type router using their `subagent:*` work type ID.

### Tiered execution and `roles.work`

With `tiered_execution.enabled`, a planned issue's work agent takes the model of the tier its plan difficulty maps to, not `roles.work.model`. `roles.work` still staffs unplanned issues and any item the tier table cannot place (`resolveStaffing` in `src/lib/agents/staffing.ts`).

A tier `model`, a `distribution[].model` entry, and `supervisor.model` accept the same `workhorse:<slot>` refs as `roles.*`. They resolve through `derefWorkhorse` (`src/lib/config-yaml/roles.ts`), so re-pointing a workhorse slot re-points every tier that uses it:

```yaml
workhorses: { expensive: claude-opus-5-5, mid: claude-opus-5-5, cheap: claude-haiku-5-5 }
tiered_execution:
  enabled: true
  tiers:
    trivial:       { model: workhorse:cheap,     harness: claude-code, difficulties: [trivial] }
    simple-medium: { model: workhorse:mid,       harness: claude-code, difficulties: [simple, medium] }
    complex:       { model: workhorse:expensive, harness: claude-code, difficulties: [complex, expert] }
  supervisor: { model: workhorse:expensive, harness: claude-code, subscribe: flagged }
```

A [model preset](../configuration/model-presets.mdx) sets tier models by band and never creates or deletes tiers. For each existing tier it picks the band from the tier's hardest difficulty: `trivial` → `workhorse:cheap`; `simple` or `medium` → `workhorse:mid`; `complex` or `expert` → `workhorse:expensive`. It also sets the tier's `harness` to the preset's harness and its `effort` to `high` (except on the Anthropic cheap band, which leaves Haiku 5.5 at its default effort). It removes a tier `distribution`, which undo restores. An existing `supervisor` gets `workhorse:expensive` and the preset's harness.

A ref to an undefined slot, or the `parent` sentinel, is invalid. The Settings save refuses it. On config load it disables tiered staffing and reports the reason through `pan doctor`. A Settings save writes the ref back to `config.yaml`, never the model the slot currently holds.

To see the effective model per tier, run `pan admin config tiers`. It prints `roles.work`'s model and each tier's declared ref with its resolved model (`workhorse:mid → claude-opus-5-5`), and marks each tier that `[overrides roles.work]` while tiered execution is on. Settings › Tiered Execution shows the same information: crew labels show the resolved model, and a crew is tagged `overrides roles.work (<model>)` when it launches a different model than `roles.work`.

## Capability classes

Separately from per-skill capability matching, every catalog model also carries a coarse **capability class** — `frontier`, `workhorse`, or `small` — that answers "how strong is this model overall". The class table in `src/lib/model-capability-class.ts` (`MODEL_CAPABILITY_CLASSES`) is the only place model ids are classified; nothing else in the routing stack hardcodes a model's strength. `capabilityClassOf` rates the id that actually launches: literal row first, `MODEL_DEPRECATIONS` hop only for an id with no row of its own, so a still-launchable retired id is judged on its own capability rather than its replacement's. Tiered execution's fitness check reads it to warn when a tier's staffed class does not fit the difficulties the tier owns.

## Model Capability Matching

Each work type declares the capabilities it needs:

| Work Type | Required Capabilities |
|-----------|----------------------|
| `issue-agent:exploration` | reasoning, large-context |
| `issue-agent:implementation` | code, reasoning, agentic |
| `issue-agent:testing` | code, reasoning |
| `specialist-review-agent` | reasoning, code |
| `subagent:explore` | fast, reasoning |
| `subagent:bash` | fast, code |
| `cli:quick-command` | fast |

The smart selector scores each available model's skills against these requirements and picks the highest-scoring model. When you open the model modal, you'll see a match percentage for each model — Green (100%), Amber (50%+), Red (<50%).

## Deprecation and Migration

Older model IDs (e.g., `claude-opus-4-5`, `claude-sonnet-4-5`, `gpt-4o`) are automatically migrated to their current equivalents when you save settings. A deprecation warning banner shows which work types have old model IDs pending migration.

## Full Work Type Registry

The canonical registry of all routable work types lives in `src/lib/work-types.ts`. When adding a new work type, update:

- `src/lib/work-types.ts` — canonical type definition
- `src/lib/settings-api.ts` — optimal defaults
- `src/dashboard/frontend/src/components/Settings/modelDefaults.ts` — UI fallback defaults
- `src/dashboard/frontend/src/components/Settings/AgentCards/ModelOverrideModal.tsx` — capability requirements mapping
- `docs/WORK-TYPES.md` — documented routing slots
- `docs/AGENT_TYPES_INDEX.md` — runtime agent inventory

## Canonical Sources

| Surface | File |
|---------|------|
| Work type registry | `src/lib/work-types.ts` |
| Smart model selector | `src/lib/smart-model-selector.ts` |
| Model capability database | `src/lib/model-capabilities.ts` |
| Work type router | `src/lib/work-type-router.ts` |
| Settings API | `src/lib/settings-api.ts` |
| Agent model resolution | `src/lib/agents.ts:537` |
| Specialist model resolution | `src/lib/cloister/specialists.ts:722` |
| Settings UI (Model Override Modal) | `src/dashboard/frontend/src/components/Settings/AgentCards/ModelOverrideModal.tsx` |
| Settings UI (Main page) | `src/dashboard/frontend/src/components/Settings/SettingsPage.tsx` |
| OpenRouter service | `src/dashboard/server/services/openrouter-service.ts` |
| OpenRouter UI | `src/dashboard/frontend/src/components/Settings/OpenRouterPage.tsx` |
| UI fallback defaults | `src/dashboard/frontend/src/components/Settings/modelDefaults.ts` |
