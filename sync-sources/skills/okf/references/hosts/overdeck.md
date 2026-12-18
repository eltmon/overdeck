# Overdeck

The OKF skill is portable. It may detect Overdeck and use it as feedstock, but the core scripts and workflow must not import Overdeck code.

## Install

Overdeck vendors one eltmon/okf release tag, and `pan sync` installs it into `~/.claude/skills/okf` (Claude Code) and `~/.agents/skills/okf` (Codex, Pi). Do not link a checkout there as well, and do not edit those copies: `pan sync` replaces local edits, and `pan doctor` warns when a copy's version differs from the vendored one.

## Automatic context

Overdeck adds the bundle's concept index to its agents' prompts itself. Do not also add the SessionStart hook or the `AGENTS.md` line from the other host notes for agents Overdeck runs.

## Models

`pan knowledge --model <model>` uses Overdeck model routing: Overdeck picks the harness that serves the model, or rejects it. The `--model` hint in SKILL.md applies only outside `pan knowledge`.

## Detection

Overdeck is available only when:

1. `pan` is on `PATH`.
2. `pan` responds successfully to a lightweight command such as `pan --help` or a specific read command.

Detection is by command execution, never by Python or TypeScript imports.

## OpenKnowledge Viewer Runtime

`/okf open` never takes this path by default: it runs `pan knowledge open --native`. The flow below applies when an operator runs `pan knowledge open` without `--native`.

`pan knowledge open` and the dashboard Knowledge page use an assisted Node.js 24 resolution flow for the OpenKnowledge viewer. Overdeck first reuses a working `ok`, then checks `OVERDECK_OPEN_KNOWLEDGE_NODE`, then searches installed runtimes under nvm, fnm, Volta, mise, and asdf. If a download is required, the operator sees the exact setup steps and must consent before they run; shell profiles and the ambient/default Node.js version remain unchanged. A fresh nvm bootstrap suppresses profile edits and restores or removes the `default` alias to match its pre-setup state.

Set `OVERDECK_OPEN_KNOWLEDGE_NODE=/absolute/path/to/node` to pin the viewer to a specific Node.js 24+ binary. Overdeck rejects relative overrides and resolves the absolute path before writing the shim, so the override affects only the separate `ok` subprocess and cannot drift with `PATH`.

## Standalone Viewer

`pan knowledge open --native` serves the bundle read-only on port 4650 (or a free port; `--port <n>` sets it) until Ctrl-C. Outside Overdeck, `npx @overdeck/okf <bundle path>` runs the same viewer (bin `overdeck-okf`, Node.js 22+). It never writes to the bundle.

`okf.py open` uses this viewer by default: `pan knowledge open --native` when the bundle comes from `.okf.yml` (pan resolves its own bundle and takes no path), otherwise `overdeck-okf` or `npx @overdeck/okf <bundle path>`.

## Optional OpenKnowledge MCP Registration

The dashboard viewer and `pan knowledge open` never register an MCP server. Their unattended initialization always uses `ok init --no-mcp --no-skills`, so opening the viewer cannot change an editor or agent configuration.

MCP registration is a separate, explicit operator action. From the resolved knowledge-bundle root, run:

```bash
ok init --mcp --no-skills --scope user
```

Use `--scope project` for repository-local configuration, or `--scope both` for both locations. OpenKnowledge v0.34 writes the supported native formats:

| Client | User scope | Project scope |
| --- | --- | --- |
| Claude Code | `~/.claude.json` | `.mcp.json` |
| Codex | `~/.codex/config.toml` | `.codex/config.toml` |
| Cursor | `~/.cursor/mcp.json` | `.cursor/mcp.json` |

OpenKnowledge registers only clients it detects. Start or install the intended client, then rerun the explicit command if its config root was previously absent. Review the reported paths before restarting the client; registration is opt-in and Overdeck never performs it automatically.

`/okf init` and `ok init` are different commands: `/okf init` creates or connects an OKF knowledge bundle, while the upstream `ok init` command scaffolds OpenKnowledge's local `.ok/` runtime files and optionally registers MCP clients.

## Retro Feedstock

When Overdeck is detected, `/okf retro` may mine observations for the issue:

```bash
pan memory search --issue <issue-id> "<focus or recent decisions>" --json
```

Observation records are evidence. Concepts created from them must cite the recorded decision, observation text, issue ID, or transcript reference used as source material.

When Overdeck is not detected, `/okf retro` falls back to:

- `git diff` for the implemented change.
- Current transcript or session notes available to the agent.
- Existing bundle concepts found through `/okf extract`.

The fallback path must still create validating concepts and must not require `pan`.

## Write Boundary

Retro follows [ops/retro.md](../ops/retro.md) and ends with `okf.py commit retro "<summary>"`, which follows the bundle's `write_mode`: it commits on the current branch (`direct`), on a new `okf/retro-<date>` branch (`branch`), or pushes that branch and opens a PR only in `write_mode: pr`. Before the commit, run:

```bash
python3 <okf-skill-dir>/scripts/okf.py reindex --bundle <bundle>
python3 <okf-skill-dir>/scripts/okf.py log retro "<entry>" --bundle <bundle>
python3 <okf-skill-dir>/scripts/okf.py validate --bundle <bundle>
python3 <okf-skill-dir>/scripts/okf.py lint --bundle <bundle>
```

If validation fails, fix the bundle first; `okf.py commit` also refuses while `okf.py validate` reports errors.
