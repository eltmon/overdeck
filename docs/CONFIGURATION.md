# Configuration Guide

Complete guide to configuring Overdeck's multi-model routing system.

## Table of Contents

- [Quick Start](#quick-start)
- [Configuration Files](#configuration-files)
- [Permission Mode](#permission-mode)
- [Removed: Presets, Work-Type Overrides, Thinking Levels](#removed-presets-work-type-overrides-thinking-levels)
- [Provider Management](#provider-management)
- [Local Models (Ollama)](#local-models-ollama)
- [Deprecated Model IDs](#deprecated-model-ids)
- [Provider Fallback](#provider-fallback)
- [Advanced Configuration](#advanced-configuration)
- [Using Alternative LLM APIs with Claude Code](#using-alternative-llm-apis-with-claude-code)
- [Getting Help](#getting-help)

---

## Quick Start

1. **Pick your model slots** (optional, in `~/.overdeck/config.yaml`; the built-in defaults work without this):
   ```yaml
   workhorses:
     expensive: claude-opus-5-5
     mid: claude-opus-5-5
     cheap: claude-haiku-5-5
   ```

2. **Add API keys** (in `~/.overdeck.env`):
   ```env
   ANTHROPIC_API_KEY=sk-ant-...
   OPENAI_API_KEY=sk-...
   GOOGLE_API_KEY=...
   ZAI_API_KEY=...
   ```

3. **Start using Overdeck** - it works!

---

## Configuration Files

Overdeck uses two configuration file types:

### Global Configuration: `~/.overdeck/config.yaml`

System-wide defaults applied to all projects.

**Location**: `~/.overdeck/config.yaml`

**Format**: YAML

**Example**:
```yaml
models:
  # Provider enable/disable
  providers:
    anthropic: true   # Always enabled (required)
    openai: true      # Enabled (has API key)
    google: false     # Disabled (no API key or user preference)
    zai: false        # Disabled

# Model slots that roles reference as workhorse:<slot>
workhorses:
  expensive: claude-opus-5-5
  mid: claude-opus-5-5
  cheap: claude-haiku-5-5

# Per-role models (optional; see MODEL-CALLS.md for every role's default)
roles:
  work:
    model: gpt-5.2-codex
  review:
    sub:
      security:
        model: claude-opus-5-5

# Permission mode for spawned Claude Code agents.
# 'auto' (default) — --permission-mode default; Overdeck's auto-approve hook
#                    approves every tool call in sessions Overdeck launches
# 'bypass'         — --permission-mode bypassPermissions
# See the "Permission Mode" section for details and the auto-approve hook
# prereq when using auto.
claude:
  permissionMode: auto
```

### Per-Project Configuration: `.overdeck.yaml`

Project-specific overrides in the project root directory.

**Location**: `.overdeck.yaml` (project root)

**Format**: YAML

**Example**:
```yaml
# Project values win over ~/.overdeck/config.yaml
roles:
  work:
    model: gpt-5.2-codex   # Use Codex for implementation in this codebase
  review:
    mode: full
    sub:
      security:
        model: claude-opus-5-5   # Never compromise on security here
```

A project file cannot set the keys that choose the program a launch runs or its
permission mode: `kimiCode.binaryPath`, `acp.kimi.binaryPath`,
`ui.open_in_editor_command`, `models.providers.<provider>.harness`,
`claude.permissionMode`, `codex.permissionMode` and `acp.permissionMode`. Overdeck
ignores them there and uses the value from `~/.overdeck/config.yaml`, then the
default. The same holds for the `security`, `harnesses`, `computer_use`, `browser`,
`integrations`, `agents.isolation` and `mcp.public` blocks.

### API Keys: `~/.overdeck.env`

Sensitive API keys stored separately from configuration.

**Location**: `~/.overdeck.env`. A dashboard with its own `OVERDECK_HOME` reads another file: see [A second dashboard with its own home](#a-second-dashboard-with-its-own-home).

**Format**: Shell environment variable syntax

**Example**:
```env
# Anthropic (required)
ANTHROPIC_API_KEY=sk-ant-api03-...

# OpenAI (optional - requires router)
OPENAI_API_KEY=sk-...

# Google (optional - used only with antigravity_auth: api-key)
GOOGLE_API_KEY=...

# Z.AI / GLM (optional - direct API, no router)
ZAI_API_KEY=your-zai-key

# Kimi / Moonshot (optional - direct API, no router)
KIMI_API_KEY=sk-kimi-...

# QuantumLlama (fictional benchmark provider, no live endpoint)
QUANTUMLLAMA_API_KEY=ql-...

# Linear (for issue tracking)
LINEAR_API_KEY=lin_api_...

# Hume AI (optional - for EVI voice config management)
HUME_API_KEY=your-hume-api-key
```

**Note**: Direct-compatible providers (Kimi, GLM, MiniMax, MiMo) route through their native Anthropic-compatible endpoints. OpenAI routes through Overdeck's built-in CLIProxy sidecar. Gemini runs only on the Antigravity harness, not through CLIProxy (see [Antigravity CLI](../configuration/harnesses.mdx#antigravity-cli)).

**Note**: `HUME_API_KEY` is only needed if your project uses Hume EVI integration (see [External Service Integrations](#external-service-integrations) below). The key is looked up, in order, in the running process's environment, the project's `workspace.env.secrets_file`, and `~/.overdeck.env`. `~/.overdeck.env` is read fresh each time, so a dashboard started before the key was added still finds it.

### A second dashboard with its own home

You can run a second dashboard on the same computer with `OVERDECK_HOME=<home>`, for example for tests. `<home>` is any folder other than `~/.overdeck`, compared by real path. Such a home has its own access and does not act on the projects of your main dashboard. Nothing in this section changes anything in `~/.overdeck`.

**What it reads.** Its tokens are in its own file, `<home>/.overdeck.env`, in the same format as `~/.overdeck.env`. It takes nothing from you unless its own `<home>/config.yaml` says so:

```yaml
user_access: [glab]
```

| Name | What the home then takes from you |
| --- | --- |
| `env-file` | `~/.overdeck.env`, in place of `<home>/.overdeck.env`. The two files are never mixed. |
| `shell` | The variables below, when the shell that starts the dashboard has them. |
| `github-app` | Your GitHub App in `~/.overdeck/github-app`. |
| `gh` | Your sign-in of the GitHub CLI. |
| `glab` | Your sign-in of the GitLab CLI. |

Without the key, with `[]`, or with a file that cannot be read, the home takes nothing. The key means nothing in `~/.overdeck/config.yaml`. Restart the dashboard after a change.

**Variables that it drops at start.** Without `shell`, the home removes these from its environment and then loads its own file: `GITHUB_TOKEN`, `GH_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`, `GITHUB_REPOS`, `LINEAR_API_KEY`, `GITLAB_TOKEN`, `GITLAB_ACCESS_TOKEN`, `OAUTH_TOKEN`, `RALLY_API_KEY`, `JIRA_API_TOKEN`, `JIRA_EMAIL` and `JIRA_BASE_URL`. It drops them by name, because a process cannot tell a token that it inherited from one that you set on purpose. So put a test token in the file of the home, not in a wrapper script. Variables such as `OVERDECK_DASHBOARD_URL` and provider keys for models stay.

**Sign in to GitHub and GitLab.** Without `gh` and `glab`, the home and its agents use the folders `<home>/gh` and `<home>/glab`. To sign in there, run one of these and restart the dashboard:

```bash
GH_CONFIG_DIR=<home>/gh gh auth login --insecure-storage
GLAB_CONFIG_DIR=<home>/glab glab auth login
```

`--insecure-storage` puts the token into that folder and not into the keyring of your desktop, which agents cannot open. A home without a sign-in sets a placeholder token, so that `gh` and `glab` do not fall back to your keyring.

**Which dashboard is responsible for a project.** Two homes can register the same project: the same folder, GitHub repository or GitLab repository. Then one of them is responsible, and the others only look. They show the project, but they start no agent and no review for it, pass on no CI result or review remark, close, merge and clean up nothing, and write nothing to its tracker. A click of a person is refused too, with the reason.

1. `~/.overdeck` comes first, then the home that was started first, then the order of the paths.
2. Only a home in use counts: its `logs/dashboard.log` was written in the last 30 days.
3. In doubt a home only looks: when it finds the `projects.yaml` of another home in use but cannot read it, or when no project of its own owns the issue.

To move a project to another home, remove it from the `projects.yaml` of the home that is responsible now. There is no command for it. Each home is written down once, in `~/.overdeck/homes/`.

**Where you see it.** The start log says which file the home reads, what it does not take, and which projects it only looks at. `pan doctor` shows the same in the rows `Access` and `Responsible projects`. A home without `user_access` also gets one notice in the activity feed.

**A trial of the first day is not such a home.** "Try the first day" (PAN-8467) starts a second dashboard too, in `<home>/trial`, and Overdeck sets everything for it. `OVERDECK_TRIAL` names that folder; do not set it yourself, because it counts only together with the mark `trial.json` in the folder and with the `OVERDECK_HOME` and the home folder inside it. A trial takes nothing of yours: its environment is a list of what goes in, without any key or token, and `user_access` is not set in it. Three more variables belong to it: `OVERDECK_TRIAL_CLIPROXY_PORT` is the port of its own CLIProxy, `OVERDECK_TRIAL_PARENT` is the address that "End the trial" leads back to, and `OVERDECK_TRIAL_IN_PEER=1` lets a dashboard of a browser test open a trial. See [DASHBOARD-ARCHITECTURE.md](DASHBOARD-ARCHITECTURE.md), "A trial of the first day".

**This is not agent isolation.** `OVERDECK_HOME` separates dashboards. `OVERDECK_ISOLATED=1` marks a sandboxed agent, and only Overdeck's launcher sets it; do not set it yourself to separate a dashboard. See [AGENT-ISOLATION.md](AGENT-ISOLATION.md).

---

## Permission Mode

Every Claude Code agent Overdeck spawns runs autonomously — no human is sitting at the
prompt to click "approve" on each tool call. To make that work, every spawn site passes
permission flags to `claude`. Overdeck ships with two modes for those flags:

| Mode | Flags passed | Behavior |
|------|--------------|----------|
| `auto` (**default for new installations**, PAN-5151) | `--permission-mode default` | Claude Code keeps its normal gating. Overdeck's PreToolUse auto-approve hook approves every tool call except `AskUserQuestion` in sessions Overdeck launches (agent ids starting `agent-`, `planning-`, `flywheel-`, `strike-`, `inspect-`, `sequencer-` or `conv-`). It does not inspect or block commands. A `claude` session you start yourself keeps Claude Code's normal prompts. |
| `bypass` | `--permission-mode bypassPermissions` | Every tool call auto-approved, no gating. Use when you genuinely want zero gating, or when an agent runs against a backend that has no Overdeck hooks (remote Fly agents require this — see Caveats). |

Neither mode is a sandbox. The guardrails that stop specific mistakes (the agent git and gh shims, workspace deny rules, the tmux guard and primary-checkout refusals) apply under both modes; see [Permissions and agent guardrails](../configuration/permissions.mdx).

### Prereq for `auto` mode

`pan sync` registers Overdeck's hook program in `~/.claude/settings.json`; its `PreToolUse`
entry approves the calls. `pan doctor` reports a `Claude Permission Mode` row that is `error` when resolved
mode is `auto` and the hook is not registered. Every local Claude Code launch site runs a
launch guard (`ensureAutoApproveHookReady`, `src/lib/agents/hook-readiness.ts`) that
registers the hook on demand or refuses the launch — rather than spawning an agent that
prompts on every tool call with nobody watching.

### Setting the mode

**1. Dashboard Settings → Permissions** (easiest). Two radio options: Auto / Bypass.
Saves to `~/.overdeck/config.yaml` automatically.

**2. Persist directly in `~/.overdeck/config.yaml`:**

```yaml
claude:
  permissionMode: auto    # or 'bypass'
```

A per-project `.pan.yaml` (or `.overdeck.yaml`) cannot set this key; Overdeck ignores it
there.

**3. Override per-invocation with `--yolo` or `PAN_YOLO`:**

```bash
pan up                     # uses config (default: auto)
pan up --yolo=false        # force auto for this invocation
pan up --yolo              # force bypass (yolo mode!)
pan up --yolo=true         # same as --yolo
pan up --no-yolo           # force auto

PAN_YOLO=false pan up      # env-var equivalent (works for child processes)
PAN_YOLO=true pan up       # env-var equivalent
```

The flag works in **any argv position** relative to the subcommand:

```bash
pan --yolo=false up        # before subcommand
pan up --yolo=false        # after subcommand
```

### Precedence

Highest wins:

1. **`PAN_YOLO` env var** (`true`/`yes`/`on`/`1` → bypass; `false`/`no`/`off`/`0` → auto)
2. **`--yolo` CLI flag** (normalized into `PAN_YOLO` before commander parses)
3. **`claude.permissionMode` in config** (`~/.overdeck/config.yaml` only; a project file cannot set it)
4. **Default**: `auto` (new installations)

### Existing installations

Flipping the default would silently change behavior for every installation that
already resolved `bypass` under the old default. So the first run of the Overdeck
version that made `auto` the default checks each home once: if `~/.overdeck/config.yaml`,
`config.toml`, or `overdeck.db` already existed and `claude.permissionMode` was absent or
held an unrecognized value, it writes `claude.permissionMode: bypass` into
`~/.overdeck/config.yaml` explicitly. The decision is recorded in
`~/.overdeck/.claude-permission-mode-pin.json` and never repeats. Delete the
`claude.permissionMode` key afterward (or set it to `auto` in Settings → Permissions) to
opt an existing installation into `auto`.

### Caveats

- **CLIProxy-routed OpenAI subscription** honors the config — `claude` is still the binary, only `ANTHROPIC_BASE_URL` points at the local sidecar.
- **Remote Fly agents require `bypass`.** A Fly VM carries no Overdeck hooks, so `auto` there would prompt forever on a machine nobody is watching; a remote launch under `auto` is refused with an error naming `bypass` or `PAN_YOLO=true`.
- Settings on **`~/.claude/settings.json`** are per-user, not per-project. `pan sync` registers the auto-approve hook for the current user; it is not shared across machines.

### When to switch to `bypass`

For sessions Overdeck launches, Auto and Bypass both run without stopping for routine approval, so the choice rarely changes what an agent may do. Choose Bypass when:

- An agent runs on a backend with no Overdeck hooks. Remote Fly agents require it; a remote launch under `auto` is refused.
- Overdeck's hook cannot be registered, so every local launch under `auto` is refused.
- An Overdeck-launched session has no recognized agent id and would otherwise stop at Claude Code's prompts.

---

## Removed: Presets, Work-Type Overrides, Thinking Levels

These `models:` keys belonged to the old work-type router. Presets went first
(`60033c12674`), and PAN-1048 (`cfd48b80881`) deleted the router itself in
favour of roles and workhorse slots. Nothing picks a model from these keys. A config file that still carries them loads without error, and the
keys do nothing.

The retired `models.preset` key is unrelated to the provider presets added in
PAN-4400. Those presets write explicit values into `config.yaml` once and are
never a live key; see [Model presets](../configuration/model-presets.mdx).

| Key | What it did | Where the job went |
|---|---|---|
| `models.preset` (`premium` / `balanced` / `budget`) | Picked a curated model per work type | `workhorses.expensive` / `mid` / `cheap`, which the role defaults reference as `workhorse:<slot>` |
| `models.overrides` (`issue-agent:*`, `review:*`, `specialist-*`, `subagent:*`, `cli:*` keys) | Pinned a model to one work type | `roles.<role>.model`, and `roles.review.sub.<lane>.model` for review lanes (see [Review Mode and Reviewer Models](#review-mode-and-reviewer-models)) |
| `models.thinking` | Set a Gemini thinking level per work type | dropped; see [Reasoning effort](../configuration/effort.mdx) for `roles.<role>.effort` and the rest of the precedence chain |

Nothing reads `models.overrides` (#4131). If your config still carries it,
config load ignores it and logs one warning per process. Loading never rewrites
`config.yaml`. Saving from the Settings page drops the key from the file. The
Command Deck status review runs on `models.status_review_model` (see
[MODEL-CALLS.md](MODEL-CALLS.md)).

---

## Review Mode and Reviewer Models

Review is configured under `roles.review` in `~/.overdeck/config.yaml`, and for
one project in the `.pan.yaml` of its registered folder, which wins. The server
reads that file by the issue's project, never from its own working directory
(`issueReviewConfig` in `src/lib/cloister/review-settings.ts`); see
[Review model and effort for one project](../configuration/model-routing.mdx#review-model-and-effort-for-one-project).
`roles.review.mode` chooses how an issue is reviewed (`resolveReviewMode` in the
same file):

| Mode | Behavior |
|---|---|
| `quick` (default) | One review agent does a combined correctness, security, performance, and requirements pass. |
| `full` | Four parallel reviewer lanes (`correctness`, `security`, `performance`, `requirements`) plus a review parent that writes the synthesis. |
| `none` | No AI review. The verification quality floor still applies. |

Each lane's model is `roles.review.sub.<lane>.model` (`reviewerSettings` in
`src/lib/cloister/review-settings.ts`, which also gives its effort). The built-in defaults give every lane its own
model (`security` on `workhorse:expensive`, the other three on
`workhorse:mid`), so setting `roles.review.model` alone does not change the
lanes. A lane uses `roles.review.model` only when its model is set to `parent`. The review parent, which writes the synthesis
in `full` mode and does the whole review in `quick` mode, uses
`roles.review.model`. See [MODEL-CALLS.md](MODEL-CALLS.md) for the defaults.

`roles.review.sub.synthesis` is retired (#4131). No spawn ever read it, because
synthesis runs on the review parent. Config load drops the key
(`RETIRED_SUB_ROLES` in `src/lib/config-yaml/roles.ts`), the Settings API
accepts it without error, and the Roles panel no longer shows it. To change the
synthesis model, set `roles.review.model`.

```yaml
roles:
  review:
    mode: full
    sub:
      security:
        model: claude-opus-5-5
      correctness:
        model: claude-sonnet-4-6
```

`roles.review.stallMinutes` (a positive integer, default 15) is how long a
dispatched reviewer may stay silent — no transcript write and no report since
its dispatch — before deacon-lite recovers it (`reviewStallMs` in
`src/lib/config-yaml/roles.ts`). After one period the reviewer's pane is closed
and it is re-dispatched once. If the re-dispatched reviewer is still silent, or
has died without a report, one more period later, the issue surfaces as
needs-you and the reviewer is not re-dispatched again for that run. Config load
and the Settings API reject `0`, negative, and non-integer values. See
"Deacon-lite: nine routines" in [PIPELINE-GATES.md](PIPELINE-GATES.md).

```yaml
roles:
  review:
    stallMinutes: 10
```

**Removed:** the `[[specialists.review_agents]]` list in `cloister.toml`
(`name`, `model`, `focus`, `enabled`). Nothing reads it. The reviewer lanes are
fixed: a lane's model comes from `roles.review.sub.<lane>.model`, and whether
the lanes run at all comes from `roles.review.mode`. Reviewer dispatch does not
consult `review:*` keys in `models.overrides`; that map is retired (see
[Removed: Presets, Work-Type Overrides, Thinking Levels](#removed-presets-work-type-overrides-thinking-levels)).

### Plan critic model

A flagged plan (issue label `architecture`, `substrate-improvement` or
`security`, or `pan plan finalize --critic`) gets one independent critique
before finalize promotes it (PAN-4341; see the "Plan critique" step in
[XBRIEF.md](XBRIEF.md)). The critic's model is `roles.plan.sub.critic.model`.
It accepts a model id or a `workhorse:` ref.

```yaml
roles:
  plan:
    sub:
      critic:
        model: gpt-5.5
```

The critic lists the behavior that the request leads to before it gets the
draft, and then compares the two (PAN-7863). Finalize records its list in the
plan and stops once, with exit code 5, for each new behavior without an owner.

The critic must be from a different model family than the planner. The family
is `familyOf(model)` in `src/lib/planning/plan-critic-model.ts`: `claude`,
`gpt`, `gemini`, `kimi`, `minimax`, `glm` or `mimo` from the model id, else
`provider:<provider>`. The critic's harness is the provider default for its
model, the same rule as every other role.

There is no default. `resolveModel` would fall back to `roles.plan.model`, and
every default workhorse is a Claude model, so any default would put the critic
in the planner's family. When the setting is unset, or names a model in the
planner's family, `pan plan finalize` refuses a flagged plan with exit code 5
and a message that names the setting and both families.

---

## Provider Management

Enable or disable entire model families.

### Provider Configuration

```yaml
models:
  providers:
    anthropic: true   # Always enabled (Overdeck requires Claude)
    openai: true      # Enable OpenAI models (gpt-*, o3-*)
    google: true      # Enable Google models (gemini-*)
    zai: false        # Disable Z.AI models (glm-*)
```

### When Providers are Disabled

Disabling a provider does not reroute role agents. `determineModel`
(`src/lib/agents/provider-env.ts`) resolves a role's model with `resolveModel`
(`src/lib/config-yaml/roles.ts`) and never checks `models.providers`. If
`roles.work.model` names a model whose provider is disabled, the agent still
launches on that model. Nothing substitutes an Anthropic model. `pan doctor` flags a tiered-execution
crew model, or `roles.work.model` when tiering is off, whose provider is not
enabled (`provider-not-enabled` in `src/lib/agents/tier-fitness.ts`).

To move a role off a provider, change its model: `roles.<role>.model`,
`roles.review.sub.<lane>.model`, or the `workhorses` slot it references.

---

## Local Models (Ollama)

Models served by a local Ollama (0.14.0 or newer) are addressed as
`ollama:<tag>` — for example `ollama:gemma4:12b` — and run on the `claude-code`
harness, which speaks the Anthropic Messages API that Ollama serves natively.
Local runs record `$0`.

The optional top-level `ollama:` block tunes the endpoint:

```yaml
ollama:
  base_url: http://localhost:11434   # default
  context_length: 65536              # default
```

| Key | Default | Meaning |
| --- | --- | --- |
| `base_url` | `http://localhost:11434` | Where the Ollama server listens; a URL with no port gets `11434`. **Must be a localhost address** (`localhost`, `127.x.x.x`, or `[::1]` — bracketed, since a bare `::1` is not a parseable URL); anything else is a config-load error, because the point of a local model is that no prompt leaves the machine. A trailing slash is stripped. No `/v1` suffix — Claude Code appends `/v1/messages` itself. |
| `context_length` | `65536` | The window Overdeck asks for as `OLLAMA_CONTEXT_LENGTH` when **it** starts `ollama serve`. It cannot change a server someone else started — set `OLLAMA_CONTEXT_LENGTH` on that server yourself and let `pan doctor` check it. Must be an integer of at least 2048. |

The server, not this setting, is the authority on the window. Overdeck warm-loads the
model and pins Claude Code to the window `/api/ps` reports, so the harness's own
compaction matches what the server will actually serve. Getting the window wrong is
quiet: Ollama truncates a prompt past it rather than erroring, or rejects the turn
with `Prompt is too long`.

Full setup — GPU requirements, installing Ollama, pulling a model, and setting
`OLLAMA_CONTEXT_LENGTH` on a server Overdeck does not own — is in
[configuration/local-models.mdx](../configuration/local-models.mdx).

---

## Deprecated Model IDs

`src/lib/model-deprecations.ts` maps retired model IDs to their replacements
(for example `claude-sonnet-4-5` → `claude-sonnet-4-6`). Overdeck resolves a
deprecated ID to its replacement in memory whenever it reads a model reference
(`resolveModelId` in `src/lib/model-capabilities.ts`). It never rewrites
`~/.overdeck/config.yaml` and never writes a `config.yaml.bak`.

When you save settings with a deprecated ID under `roles` or `workhorses`, the
Settings API returns a warning naming the replacement. The save still goes
through. To stop the warning, replace the ID in your config.

Mappings are single-hop: when a model is retired, every older ID that pointed
at it is re-pointed straight at its replacement.

---

## Provider Fallback

Provider fallback applies to one caller: conversation enrichment
(`resolveEnrichmentModel` in `src/lib/conversations/enrichment/enrich-session.ts`).
When the enrichment model's provider is disabled, `applyFallback`
(`src/lib/model-fallback.ts`) substitutes an Anthropic model:

1. the model's entry in `FALLBACK_MAP` in `src/lib/model-fallback.ts`, if it
   has one;
2. otherwise `models.provider_fallback_model` (default `claude-sonnet-5-5`, set
   in `src/lib/config-yaml/defaults.ts`).

If Anthropic is also disabled, it keeps the original model. Each substitution
logs a warning. Role agents never fall back (see
[When Providers are Disabled](#when-providers-are-disabled)).

```yaml
models:
  provider_fallback_model: claude-sonnet-5-5
```

See [MODEL-CALLS.md](MODEL-CALLS.md) ("Provider-disabled substitute") for where
this model is recorded.

---

## Advanced Configuration

### Debugging Model Resolution

`GET /api/models/resolve` on the dashboard returns the model each role and
review lane resolves to under the current config (`resolveModel` in
`src/lib/config-yaml/roles.ts`).

### Migration from settings.json

If you have an existing `~/.overdeck/settings.json`:

```bash
# Automatic migration (coming soon in PAN-118-6)
pan migrate-config

# Manual migration: convert complexity levels to work types
# Old: complexity.medium → New: issue-agent:* work types
```

---

## Using Alternative LLM APIs with Claude Code

When working on Overdeck, you can configure Claude Code itself to use third-party LLM APIs like Kimi instead of Anthropic's API. This is separate from Overdeck's multi-model routing and affects the Claude Code CLI tool you use to interact with Overdeck.

### API Compatibility Levels

Different LLM providers have different compatibility with Claude Code's API format:

**✅ Direct API Compatible** (No router needed):
- **Kimi/Moonshot** - Implements Anthropic-compatible API ✅ Tested
- **GLM (Z.AI)** - Implements Anthropic-compatible API ✅ Tested

**🔄 Requires CLIProxy** (Anthropic-compatible sidecar):
- **OpenAI** - Subscription auth via Codex CLI / CLIProxy sidecar

**Not available in Claude Code:** Google Gemini. Overdeck runs Gemini models only on the Antigravity harness.

### Why Use Alternative APIs?

- **Cost savings**: Kimi and other providers may offer lower API costs
- **API limits**: Continue working when Anthropic credits are exhausted
- **Model access**: Use alternative models like Kimi K2, GLM, GPT

### Configuring Direct-Compatible APIs (Kimi, GLM)

**CRITICAL**: Use `ANTHROPIC_AUTH_TOKEN` (not `ANTHROPIC_API_KEY`):

**Kimi API:**
```bash
# Option 1: Kimi coding endpoint
export ANTHROPIC_BASE_URL=https://api.kimi.com/coding/
export ANTHROPIC_AUTH_TOKEN=sk-kimi-YOUR_KEY_HERE
claude

# Option 2: Moonshot/Kimi K2 endpoint
export ANTHROPIC_BASE_URL=https://api.moonshot.ai/anthropic
export ANTHROPIC_AUTH_TOKEN=sk-kimi-YOUR_KEY_HERE
claude
```

**GLM (Z.AI) API:**
```bash
# GLM/Z.AI endpoint (Anthropic-compatible)
export ANTHROPIC_BASE_URL=https://api.z.ai/api/anthropic
export ANTHROPIC_AUTH_TOKEN=your-zai-api-key
export API_TIMEOUT_MS=300000  # Optional: increase timeout
claude
```

**Alternative (China mainland):**
```bash
export ANTHROPIC_BASE_URL=https://open.bigmodel.cn/api/anthropic
```

### Getting a Kimi API Key

1. **Register**: Sign up at [platform.moonshot.ai](https://platform.moonshot.ai/) (Google account recommended)
2. **Create key**: Console → API Keys → "Create New Key"
3. **Copy immediately**: Key is shown only once for security
4. **Add credits**: Navigate to Billing tab and purchase credits for API access

### Persistent Configuration

Add to your shell profile (`~/.bashrc` or `~/.zshrc`):

```bash
# Kimi API configuration for Claude Code
export ANTHROPIC_BASE_URL=https://api.kimi.com/coding/
export ANTHROPIC_AUTH_TOKEN=sk-kimi-YOUR_KEY_HERE
```

Then reload your shell:
```bash
source ~/.bashrc  # or source ~/.zshrc
```

### Verification

Check your Claude Code configuration:
```bash
claude /status
```

You should see the custom API endpoint listed in the status output.

### CLIProxy Sidecar (OpenAI)

OpenAI's API differs from Anthropic's format, so for GPT models Overdeck
runs a local CLIProxy sidecar that translates requests. The sidecar starts
automatically with the dashboard — no manual installation needed.

**Architecture Decision**:
- **Direct APIs** (Kimi, GLM, MiniMax, MiMo): Use `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` ← Simpler, less overhead
- **Incompatible APIs** (OpenAI): Use CLIProxy sidecar ← Handles auth bridging and API translation

#### CLIProxy configuration (v8)

Overdeck pins CLIProxy `v8.0.71` and writes `~/.overdeck/cliproxy/config.yaml` in
the v8 layout (`config-version: 8`) on every start. Overdeck owns that file and
keeps it at mode 0600, so put your own settings in
`~/.overdeck/cliproxy/config.extra.yaml` instead.

- **Your additions:** Overdeck parses `config.extra.yaml` as YAML and deep-merges it
  over the generated config. Your values win on conflicts, except that Overdeck's
  own client key, read from `~/.overdeck/cliproxy/client-key`, always stays in
  `access.api-keys`, and the retired shared client key that older releases used
  is removed if you list it. Legacy v7 keys are converted
  in memory, and your file is never edited: `host`/`port` → `server.*`,
  `remote-management` → `management`, a list-shaped `api-keys` → `access.api-keys`,
  `request-retry`/`max-retry-interval` → `routing.retry.*`, `debug` →
  `observability.logs.debug`, `proxy-url` → `requests.proxy-url`, `auth-dir`,
  `oauth-model-alias` and `oauth-excluded-models` → `oauth.auth-dir`,
  `oauth.model-alias` and `oauth.excluded-models`. If the file is not valid YAML,
  or is not a mapping, Overdeck logs a warning, ignores it, and starts the proxy
  anyway.
- **Management API:** on, localhost only (`management.allow-remote: false`). The
  plaintext key is in `~/.overdeck/cliproxy/management-key` (mode 0600). Overdeck
  creates the file with a random key when it is missing. CLIProxy replaces the
  plaintext key in `config.yaml` with a bcrypt hash when it starts, so read the
  key from `management-key`, not from `config.yaml`.
- **Client key:** the key that clients send to the proxy is random and unique to
  each install. It lives in `~/.overdeck/cliproxy/client-key` (mode 0600), and
  Overdeck creates it on first use. Overdeck's agents and memory extraction send
  it on every request; a request without it is refused.
- **WebSocket auth:** the generated config sets `ws-auth: true`, so the `/v1/ws`
  route needs the client key too. Setting `ws-auth: false` in
  `config.extra.yaml` lets `/v1/ws` accept connections without a key.
- **Session affinity:** on, with a 1-hour TTL (`routing.session-affinity`,
  `routing.session-affinity-ttl`), so a conversation stays on one account.
- **Claude accounts never serve Codex aliases:** Overdeck adds every alias under
  `oauth.model-alias.codex` to `oauth.excluded-models.claude`, so a name such as
  `claude-opus-4-6` that you aliased to a Codex model always goes to Codex. To let
  a Claude account serve one of those names, remove that alias from
  `config.extra.yaml`.

**Upgrading:** run `pan restart --cliproxy` once after you update Overdeck. A
dashboard reload does not restart a running proxy, so an older proxy keeps
running until you do. Then list the models the proxy serves:

```bash
curl -s -H "Authorization: Bearer $(cat ~/.overdeck/cliproxy/client-key)" http://127.0.0.1:8317/v1/models
```

v8 hides an alias whose upstream model is not in the account's catalog. If an
alias you rely on is missing, point it at a listed model in `config.extra.yaml`.

**Rotating the management key:** set `management.secret-key` in
`config.extra.yaml`, or delete `~/.overdeck/cliproxy/management-key` and run
`pan restart --cliproxy` so Overdeck generates a new key. Editing `management-key`
by hand does not take effect while `config.yaml` holds the hash of the old key.

**Rotating the client key:** delete `~/.overdeck/cliproxy/client-key` and run
`pan restart --cliproxy`, so Overdeck generates a new key and lists it in
`config.yaml`. If you copied the old key into `access.api-keys` in
`config.extra.yaml`, remove it there first: Overdeck keeps the keys you list, so
the old key would stay accepted. Then restart every agent that routes through CLIProxy (GPT
models on the Claude Code harness): a running agent keeps sending the old
key until it restarts.

**Adding a Claude account:** run the command below, open the printed URL in a
browser on the same machine, and finish the sign-in.

```bash
~/.overdeck/bin/cliproxy -config ~/.overdeck/cliproxy/config.yaml -claude-login -no-browser
```

#### Account pool and reset-first routing

A provider can have several accounts in CLIProxy's auth dir
(`~/.overdeck/cliproxy/auth/`), for example two ChatGPT logins. CLIProxy picks
from the highest-priority tier of a provider's accounts. When an account's
weekly window resets, any quota it has not used is lost, so the host dashboard
sets each account's `priority` so that **the account whose weekly quota resets
soonest gets the highest priority**:

- Ranking covers `codex` and `claude` accounts only, per provider, and runs
  only when a provider has 2 or more eligible accounts (enabled, usage read
  without error, weekly window known). With one account, nothing is written.
- Eligible accounts that are not exhausted get priorities `n × 10` down to `10`
  in order of the soonest weekly reset. Ties go to the lower weekly used
  percent, then to the lower `auth_index`. Exhausted accounts get `0`, so
  CLIProxy uses them only when nothing else is available.
- Overdeck owns `priority` on eligible accounts. The dashboard's plan-usage
  service (PAN-6054) reads the pool when it starts and then every
  `usage.refresh_minutes` (5 by default) while anyone is looking or an agent
  runs, and applies reset-first priorities from that same read; it replaced the
  separate routing controller. Accounts it cannot read, and disabled accounts,
  keep whatever priority they have.
- **A pinned account ranks first (PAN-6058).** Clicking an account in the usage
  drill-in saves it in `usage.preferred_accounts.<provider>` (an unmasked
  account key) and re-reads the pool at once. The pinned eligible account gets
  the top priority; the rest stay reset-first. A pinned account that is
  exhausted still gets `0`. Pinning `codex:native` pins its CLIProxy copy
  `codex-primary.json`; `claude:native` has no pool copy, so choosing it clears
  the Claude pin. Routing cannot be turned off; pin an account to rank it
  first, or choose Use automatic order.
- **To take an account out of rotation,** set `"disabled": true` in its auth
  file. The Codex auth bridge keeps `disabled`, `priority` and `weight` when it
  rewrites `codex-primary.json` from `~/.codex/auth.json`.
- Session affinity (above) still holds: a running conversation stays on its
  account even when priorities change. Priority decides only new sessions,
  requests without a session, and failover.

Overdeck reads usage through the localhost management API (the key in
`management-key`), sending each provider's usage request with that account's
own token. Reset credits: Overdeck redeems a Codex reset credit only for the
native Codex sign-in and only on the operator's confirmed click in the usage
drill-in; it only shows Claude reset credits, because
Claude documents no request that redeems one. Settings → Providers → **CLIProxy
accounts** shows each account's windows, reset times, rank and state;
`GET /api/cliproxy/accounts` returns the same snapshot (`?refresh=1` forces a
fresh read). The same readings feed the plan-usage widget; its server settings
live in `config.yaml`:

```yaml
usage:
  claude_polling: true   # false: no server poll of Anthropic for the native Claude login
  refresh_minutes: 5     # 5 | 15: how often the plan-usage service reads every account (5 is the minimum)
  zai_site: z.ai         # z.ai | bigmodel: the host the z.ai GLM Coding Plan reader uses (PAN-6055)
  access:                # per-agent usage access, allowed | denied; absent = the default (PAN-6055)
    copilot: allowed
    kimi: denied
  sources:               # CLIProxy hubs and HTTP quota sources (PAN-6055)
    - id: 3f9c2a1b       # 8 hex chars, assigned when the source is added
      kind: hub          # hub | http
      url: https://hub.example.ts.net:8318
      label: Home hub    # optional
  preferred_accounts:    # PAN-6058: the pinned account per provider, written by the usage drill-in
    codex: codex:pool:work.json   # or codex:native; remove the line for automatic order
    claude: null
```

`zai_site` is a settings field. `access` and `sources` are written only by the
plan-usage admin routes (`src/lib/plan-usage/config-write.ts`, inside the
settings write queue); a settings PUT that carries them is refused. Keys and
source secrets never go in `config.yaml`: they live in the usage credential
store, one 0600 file per credential under `~/.overdeck/secrets/plan-usage/`.
The z.ai and MiniMax readers also use `api_keys.zai` and `api_keys.minimax`
read-only. See `features/usage.mdx` for the widget, the data sources and the
backoff rules.

`preferred_accounts` is not part of `GET /api/settings` (it names CLIProxy auth
files); a Settings save keeps it.

Your `routing:` and `management:` values in `config.extra.yaml` are deep-merged
over the generated ones, so they win on conflicts. If the panel says "CLIProxy
management API is off" after a key change, delete both `management-key` and
`config.yaml` in `~/.overdeck/cliproxy/`, then run `pan restart --cliproxy`;
Overdeck generates a new key and config on start.

### Important Notes

- This configures **Claude Code** (the CLI tool), not Overdeck's agent routing
- Overdeck agents spawned via `pan work issue` will inherit this configuration
- All Claude Code sessions in the terminal will use the configured endpoint
- To switch back to Anthropic, unset the environment variables
- For Overdeck multi-model routing (mixing providers in one workflow), see PAN-78

### Resources

- [Kimi Third-Party Agents Documentation](https://www.kimi.com/code/docs/en/more/third-party-agents.html)
- [Setup Guide (Medium)](https://guozheng-ge.medium.com/set-up-claude-code-using-third-party-coding-models-glm-4-7-minimax-2-1-kimi-k2-5a3cdf38c261)
- [Kimi API Documentation](https://platform.moonshot.ai/docs)

---

## External Service Integrations

Overdeck can manage external service configurations as part of the workspace lifecycle. These are configured per-project in `~/.overdeck/projects.yaml` under the `workspace` section.

## Project Registry Source Of Truth

The runtime project registry is `~/.overdeck/projects.yaml`; `PROJECTS_CONFIG_FILE` resolves to that file and the dashboard reads it directly. Change it there, and restart or reload the dashboard when the behavior of a gate command changes.

No workspace gets a copy of it. A workspace of Overdeck itself gets a `.overdeck/projects.yaml` that names only Overdeck, and a `.overdeck/config.yaml` without keys (PAN-8064). Both are for tests: git ignores them, and no Overdeck code reads them. See [What a workspace contains](../configuration/agent-isolation.mdx#what-a-workspace-contains).

### Change-Scoped Verification Gates

The default `quality_gates.test` command is change-scoped:

```yaml
quality_gates:
  test:
    command: npx vitest run --changed {{CHANGED_BASE}}
    required: true
```

A project with extra test roots (e.g. overdeck's `src/dashboard/frontend`) appends them in its own explicit `quality_gates.test` (`… && cd src/dashboard/frontend && npx vitest run --changed {{CHANGED_BASE}}`). The generic default stays single-root so it works for any project.

`{{CHANGED_BASE}}` is injected as `origin/<target-branch>` after the verification runner merges the target branch, or as the merge base commit when the runner verifies the PR head without that merge ([PAN-6113](PIPELINE-GATES.md#verifying-the-pr-head-without-a-merge-commit-pan-6113)). This keeps unrelated pre-existing failures from failing every work agent gate. Vitest's `--changed` graph follows static imports; dynamic imports, fixtures, generated files, and environment-driven branches may need explicit tests because they can be invisible to the changed-file graph.

Gate commands do not inherit the dashboard's `OVERDECK_*` environment (PAN-3902). Variables such as `OVERDECK_NO_RESUME` or `OVERDECK_TERMINAL_BACKEND` describe how the host booted, and a gate that saw them would pass or fail by boot state instead of by the diff. Only `OVERDECK_HOME` passes through. A gate that needs another `OVERDECK_*` value sets it in its `env:` map. The dashboard's `API_PORT`, `PORT`, and `DASHBOARD_URL` are dropped the same way.

A gate's `env:` values take the same `{{...}}` placeholders as `command`, including `{{FEATURE_IDENT}}` — see the [dbt and data projects](https://github.com/eltmon/overdeck/blob/main/configuration/projects.mdx#dbt-and-data-projects) recipe for a worked example.

Keep e2e, Playwright, and other heavy browser tests out of the local per-change gate. Put them in CI-only jobs or an explicit `@slow` tier so local agent verification stays fast and targeted.

### Tests on CI (`verification.tests`)

A project with CI does not run its `quality_gates.test` gate on the host at all (PAN-3965): the verification gate runs the project's declared non-`test` gates (see [What a verification run does](https://github.com/eltmon/overdeck/blob/main/docs/PIPELINE-GATES.md#what-a-verification-run-does)), and the CI test job on the PR head is the test gate. One full-suite run per push, on CI.

```yaml
verification:
  tests: ci      # ci | local
```

| Value | Behavior |
| --- | --- |
| `ci` | Skip the local `test` gate. Merge readiness requires the PR checks green; a red CI job named `test` (or `tests`, `test (22)`, …) **or a commit status recognized as a test check** (Dagger Cloud: any check path with a test segment) is journaled as `verification.failed { failedCheck: 'test' }` and sent to the work agent as verification feedback. |
| `local` | Run `quality_gates.test` on the host during verification, as before. |
| unset | `ci` when the project has `github_repo` and a GitHub Actions workflow that runs on pull requests and defines a job named `test`/`tests`/`test-*`/`test (…)`, else `local`. The verification artifact's `testsMode` records the mode and the reason. Commit-status CI such as Dagger Cloud is never auto-detected — set `ci` explicitly. |

Agent feedback for a red CI test job comes from the GitHub webhooks, so a GitLab project that sets `ci` gets the pipeline merge gate but no automatic feedback message. See [PIPELINE-GATES.md](PIPELINE-GATES.md#one-full-suite-run-per-push-on-ci-pan-3965).

**`verification.max_commits_behind`** (default `50`). When GitHub Actions tests a single-repo project's PR merged with its target, verification does not merge the target into a branch that merges cleanly and is at most this many commits behind. The push before review then does not restart CI. `0` merges whenever the branch is behind. See [PIPELINE-GATES.md](PIPELINE-GATES.md#verifying-the-pr-head-without-a-merge-commit-pan-6113).

**Dagger Cloud.** Dagger Cloud posts its checks as commit statuses (no `name`,
only a `context` check path and a `dagger.cloud` `target_url`), which
auto-detection cannot see. Set the mode explicitly:

```yaml
verification:
  tests: ci
```

See [Dagger Cloud checks](PIPELINE-GATES.md#dagger-cloud-checks-pan-4589) for
the check-path matching rule and the feedback it produces.

### Acceptance checks (`verification.acceptance`)

Off by default (PAN-6513). When on, every passed verification run (merge-verify
included) evaluates each protected scenario the issue's plan references against
the candidate commit with a separate evaluator process, and stores an immutable
receipt under `~/.overdeck/acceptance/receipts/`. The results never change the
verification outcome or block review.

```yaml
verification:
  acceptance:
    enabled: true          # default false
    timeout_seconds: 300   # per evaluation; default 300, clamped to 10-1800
    merge: observe         # or enforce; unset = observe when enabled, otherwise disabled
```

`verification.acceptance.merge` (PAN-6514) decides what the merge gate does
with the receipts: `observe` reports, `enforce` refuses a merge unless every
required scenario passed at the reviewed head. See
[Acceptance evidence at merge](PIPELINE-GATES.md#acceptance-evidence-at-merge-pan-6514).

`pan acceptance run|list|replay|follow-up|answer <id>` runs, lists and replays them by hand, adds a follow-up and records an answer. See
[Independent acceptance checks](PIPELINE-GATES.md#independent-acceptance-checks-pan-6513)
for the evaluator contract, outcomes, bounds and limitations.

### Release verification (`verification.release`)

Off by default (PAN-6518). When on, Overdeck records each GitHub deployment of
the project's configured environments, ties it to the exact commit and the
merged changes it carries, runs the read-only checks below, and on a failure
holds automatic merges, writes a regression draft and notifies you. It
creates no deployment, and a rollback from here is not built yet. Only single-repository projects
with `github_repo` are supported.

```yaml
verification:
  release:
    enabled: true            # default false
    hold: true               # default true: a failed release holds automatic promotion
    environments:
      production:
        recovery_url: https://wiki.example.com/runbooks/rollback   # https only
        settle_seconds: 30   # wait after the success status before checking; default 0, clamped 0-600
        checks:
          - id: health                    # /^[a-z0-9][a-z0-9-]{0,39}$/, unique per environment
            url: https://app.example.com/healthz
            method: GET                   # GET (default) or HEAD
            expect_status: 200            # default 200; integer 100-599
            expect_body: '"ok"'           # optional substring, at most 200 characters, GET only
            revision_header: x-app-revision   # optional
            timeout_seconds: 10           # default 10, clamped 1-60
```

To deliver deployment events, subscribe the GitHub App or the repository
webhook (pointed at `POST /api/webhooks/github`) to **Deployment statuses**.
Without that subscription, run `pan rollout sync <projectKey>` by hand or from
a schedule; it reads the newest deployments of each environment from GitHub.
`pan rollout deployments|show|issue|holds|regression|recheck|clear-hold|sync`
inspect and act on the records. See
[Deployed revision verification](PIPELINE-GATES.md#deployed-revision-verification-pan-6518).

### Cloudflare Tunnels

Automatically creates/deletes Cloudflare tunnel ingress routes so workspaces are accessible via public URLs (e.g., `api-feature-min-123.mindyournow.com`).

**Config** (in `projects.yaml`):
```yaml
workspace:
  tunnel:
    provider: cloudflare
    tunnel_id: "your-tunnel-id"
    account_id: "your-account-id"
    zone_id: "your-zone-id"
    credentials_file: ~/.cloudflared/cert.pem
    service_target: "https://localhost"
    hostnames:
      - pattern: "api-{{FEATURE_FOLDER}}.yourdomain.com"
        http_host_header: "api-{{FEATURE_FOLDER}}.yourdomain.localhost"
        no_tls_verify: true
```

**Lifecycle**: Created during `pan workspace create`, deleted during `pan workspace remove` and deep-wipe.

**Module**: `src/lib/tunnel.ts`

### Hume EVI (Voice AI)

Automatically creates/deletes per-workspace Hume EVI configs for BYOLLM (Bring Your Own LLM). Each workspace gets its own Hume config with a workspace-specific callback URL, cloned from a production template config.

**Prerequisites**: `HUME_API_KEY` in `~/.overdeck.env` or in the project's `workspace.env.secrets_file`

**Config** (in `projects.yaml`):
```yaml
workspace:
  hume:
    template_config_id: "your-production-config-id"
    name_pattern: "kaia-{{FEATURE_FOLDER}}"
    byollm_url_pattern: "https://api-{{FEATURE_FOLDER}}.yourdomain.com/api/v1/ai/hume/chat/completions"
```

| Field | Description |
|-------|-------------|
| `template_config_id` | Hume EVI config ID to clone from (production config) |
| `name_pattern` | Name for workspace configs (supports `{{FEATURE_FOLDER}}`, `{{FEATURE_NAME}}` placeholders) |
| `byollm_url_pattern` | BYOLLM callback URL pattern (Hume calls this for LLM completions) |
| `api_key_env` | Env var name for Hume API key (default: `HUME_API_KEY`) |

**Key lookup**: the Hume step looks for the key named by `api_key_env`, in order, in the running process's environment, the project's `workspace.env.secrets_file`, and `~/.overdeck.env` (read fresh each time). The key is passed to the Hume API as a value; it is never written into the process environment, so one project's secrets do not reach another project's agents. Workspace removal uses the same lookup.

**When the Hume step fails**: workspace creation fails, and the error carries the failing step line, for example `Hume EVI config setup failed: [hume] API key not found: HUME_API_KEY is not set in the process environment, /home/you/.myn/.env, /home/you/.overdeck.env`. The workspace stays marked unfinished, so the next `pan plan` or `pan start` for that issue re-runs the Hume step and writes `.hume-config`. While the Hume step keeps failing, every `pan plan`/`pan start` for that issue fails at the same step: fix the key (or the Hume config), or remove the project's `hume:` block to create workspaces without it.

**Lifecycle**:
- **Create**: Clones template config with workspace-specific BYOLLM URL, writes `.hume-config` env file (`HUME_CONFIG_ID`, `VITE_HUME_CONFIG_ID`) to workspace root
- **Remove/Deep-wipe**: Deletes workspace-specific Hume config via API

**Docker integration**: Add `.hume-config` as optional `env_file` in your docker-compose template:
```yaml
env_file:
  - path: ../.hume-config
    required: false
```

**Module**: `src/lib/hume.ts`

### Adding New Integrations

External service integrations follow a common pattern (see `tunnel.ts` and `hume.ts`):

1. Define a config interface in `workspace-config.ts`
2. Create a module with `create*()` and `delete*()` functions
3. Wire into `createWorkspace()` (before Docker start) and `removeWorkspace()`
4. Wire into the deep-wipe endpoint in `dashboard/server/index.ts`
5. Add to `projects.yaml` schema

---

## Getting Help

- **Configuration issues**: `pan config validate`
- **Full documentation**: [WORK-TYPES.md](./WORK-TYPES.md)
- **GitHub issues**: [overdeck/issues](https://github.com/eltmon/overdeck/issues)
- **Tracking issue**: [PAN-118](https://github.com/eltmon/overdeck/issues/118)
