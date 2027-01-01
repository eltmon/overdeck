# Overdeck integrations

Plugins that connect outside chat agents and bots to Overdeck through the
Overdeck MCP server. Each plugin directory is its own package with its
own README, version, changelog and tests. `claude/` is not a plugin: it
holds catalog submission material only. All of it is MIT
licensed (see [LICENSE](LICENSE)).

| Directory | Platform | Plugin format |
| --- | --- | --- |
| `hermes/` | Hermes Agent | Python package with `plugin.yaml` |
| `openclaw/` | OpenClaw | npm package with `openclaw.plugin.json` |
| `grok-build/` | Grok Build, xAI's local coding agent | `.grok-plugin/plugin.json` and `.mcp.json` |
| `grok-bot/` | Grok Bot and the xAI API | `.cursor-plugin/plugin.json` (with an `OVERDECK_MCP_URL` variable and a logo) and an `mcp.json` that points at the public MCP URL |
| `claude-code/` | Claude Code | `.claude-plugin/plugin.json` and `.mcp.json`; listed by the root `.claude-plugin/marketplace.json` |
| `codex/` | Codex | Agent Plugins `plugin.json` and `mcp.json`; listed by the root `.agents/plugins/marketplace.json` |
| `antigravity/` | Antigravity CLI (`agy`) | native `plugin.json` and `mcp_config.json`; installed from its GitHub folder URL, no catalog file |
| `claude/` | Claude directory (claude.ai) | submission material, not a plugin: [`SUBMISSION.md`](claude/SUBMISSION.md) |
| `chatgpt/` | OpenAI's plugin directory (ChatGPT and Codex) | Agent Plugins `plugin.json` and `mcp.json` for the shared address `https://mcp.overdeck.ai/mcp`, its own 48×48 logo, a ZIP builder and [`SUBMISSION.md`](chatgpt/SUBMISSION.md); the earlier [plugin-template request](chatgpt/PLUGIN-TEMPLATE-REQUEST.md) is superseded |
| `shared/` | all of them | the shared skill, the logo and the sync scripts |

## The shared skill and logo

Every plugin bundles the same `overdeck` skill: what Overdeck is, the tool
groups, how to connect, and the safety rules a bot must follow. The source is
[`shared/SKILL.md`](shared/SKILL.md). Edit only that file, then run this
from the repository root:

```bash
node integrations/shared/sync-skill.mjs
```

It writes the copy at `<platform>/skills/overdeck/SKILL.md` for eight
packages: `hermes`, `openclaw`, `grok-build`, `grok-bot`, `claude-code`,
`codex`, `antigravity` and `chatgpt`. It also copies the Overdeck logo, [`shared/logo.svg`](shared/logo.svg),
to `<package>/assets/logo.svg` for `claude-code`, `codex`, `grok-build` and `antigravity`.
`grok-bot/assets/logo.svg` is its own file, the mark on a white plate, because
the grok.com form asks for a logo on a background plate.
`chatgpt/assets/logo.svg` is its own file too, the mark on a 48×48 `viewBox`,
because OpenAI needs a `viewBox` of at least 48×48. Never edit a copy by hand. `node integrations/shared/sync-skill.mjs --check`
covers the skill and the logo: it writes nothing and exits 1 when a copy
differs from its source or is missing; the `integrations` CI job runs that check on every pull request,
and `tests/unit/integrations/sync-skill.test.ts` tests the script against
fixtures and checks the committed copies.

Keep the skill's frontmatter to single-line `name` and `description`
keys, because OpenClaw's parser reads single-line keys only, and keep the
file under 100 lines and 6,000 bytes, because every bot loads it into its
context.

## Core version pins

A plugin that runs the connector through `npx` pins an exact `@overdeck/core`
version. Never type a pin by hand. `node integrations/shared/sync-core-pins.mjs`
asks npm and rewrites every `@overdeck/core@<digits>` and the
`OVERDECK_CORE_VERSION` default in `grok-build/scripts/run-mcp.sh` to the
newest published version that is not newer than the root `package.json`
version. The pins move after npm has a new version, never with the release
commit: npm lists a version about two hours after that commit, and a plugin
must never name a version that npm does not have. The releaser runs the script
again after the clean install check (`docs/RELEASING.md`, "Move the plugin
pins"). `--check` writes nothing and exits 1 when the pins differ, are newer
than the root version, name a version npm does not list, or npm does not
answer; `--check --offline` leaves npm out. The `integrations` CI job runs the
check with npm, and `tests/unit/integrations/sync-core-pins.test.ts` tests the
script against fixtures and checks the committed pins offline. Placeholders such as
`@overdeck/core@<version>` are left alone. Every `@overdeck/core@` followed
by a digit under `integrations/` counts as a pin, so write a historical
version without that prefix.

`sync-core-pins.mjs` also stamps the `version` of `claude-code/.claude-plugin/plugin.json`,
`codex/plugin.json` and `antigravity/plugin.json` with the pinned version, because Claude Code and Codex
cache an installed plugin by its version, and `agy plugin list` shows it: a moved pin
reaches installed users only when the version changes too. Each such version
counts as one pin. The two root marketplace files,
`.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json`,
hold no version and no pin, so the script never has to stamp a file outside
`integrations/`.

## Continuous integration

The `integrations` job in `.github/workflows/ci.yml` runs on every pull
request. It runs the shared skill check
(`node integrations/shared/sync-skill.mjs --check`) and the core pin check
(`node integrations/shared/sync-core-pins.mjs --check`) and the ChatGPT
directory package check (`node integrations/chatgpt/scripts/build-zip.mjs --check`),
installs `hermes/`
on Python 3.11 with its `test` extra and runs `python -m pytest integrations/hermes`,
and runs `npm ci`, `npm run build` and `npm test` in `openclaw/`. The
`test` check requires it, so a red package blocks merge. `grok-build/`,
`grok-bot/`, `claude-code/`, `codex/` and `antigravity/` have no build; their tests are in `tests/unit/integrations/`
and run in the root test shards.

Run the same checks locally from the repository root:

```bash
node integrations/shared/sync-skill.mjs --check
node integrations/shared/sync-core-pins.mjs --check
node integrations/chatgpt/scripts/build-zip.mjs --check
python3.11 -m venv .tmp/hermes-venv
.tmp/hermes-venv/bin/pip install -e 'integrations/hermes[test]'
.tmp/hermes-venv/bin/python -m pytest integrations/hermes
(cd integrations/openclaw && npm ci && npm run build && npm test)
```

## Publishing

Nothing in this directory is published automatically. Publishing a
package to PyPI, npm or a plugin catalog is a separate step the operator
approves (PAN-4927, decision D-5). Each package's `PUBLISHING.md` gives
its steps. [`chatgpt/SUBMISSION.md`](chatgpt/SUBMISSION.md) gives the OpenAI
portal steps for the ChatGPT and Codex plugin directory.
