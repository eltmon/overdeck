# Verification

Date: 2026-12-06 (22:49 UTC). Codex version: `codex-cli 0.174.0`.

Every `codex` command ran with `CODEX_HOME` set to a throwaway directory
under `.tmp/pan-6235/codex` in the workspace, so the operator's real Codex
config was never touched. The connector ran with `OVERDECK_CONNECTOR_HOME`
set to an empty throwaway directory. Both directories were deleted after the
check. The marketplace was added from the local checkout, before this branch
was on GitHub `main`. The checkout also holds the Claude Code catalog
`.claude-plugin/marketplace.json`, which Codex reads as a legacy location;
stage 1 shows that Codex resolved the Agent Plugins catalog instead.

In the rows below, `<pin>` stands for 0.94.0, the root package version and
the plugin's pin at the time of the check. The rows write `@overdeck/core@<pin>`
because `sync-core-pins.mjs` rewrites every `@overdeck/core@` followed by a digit
under `integrations/`, and these rows record what was observed.

| Stage | Command | Result |
| --- | --- | --- |
| 1 Catalog | `codex plugin marketplace add "$PWD"` | Passed: ``Added marketplace `overdeck` from <checkout>.``; `codex plugin list` then named the catalog `<checkout>/.agents/plugins/marketplace.json` (not `.claude-plugin/marketplace.json`). |
| 2 One entry | `codex plugin list` | Passed: exactly one row, `overdeck@overdeck  not installed  <checkout>/integrations/codex`. |
| 3 Install | `codex plugin add overdeck@overdeck` | Passed: ``Added plugin `overdeck` from marketplace `overdeck`.`` and `Installed plugin root: <CODEX_HOME>/plugins/cache/overdeck/overdeck/0.94.0`, which contains `skills/overdeck/SKILL.md`. `codex plugin list` then showed `overdeck@overdeck  installed, enabled  0.94.0`. |
| 4 Server declared | `codex mcp list` | Passed: `overdeck  npx  -y @overdeck/core@<pin> mcp connector serve --stdio  PLUGIN_DATA=*****, PLUGIN_ROOT=*****  <CODEX_HOME>/plugins/cache/overdeck/overdeck/0.94.0  enabled  Unsupported`. |
| 5 Connector starts | `OVERDECK_CONNECTOR_HOME=<empty dir> npx -y @overdeck/core@<pin> mcp connector serve --stdio </dev/null` | Passed: the published connector printed `Sign in first: pan mcp connector login` on stderr and exited 1, as expected for an unpaired connector. |
| 6 Paired end to end | Stringless connect, approval in Needs you, then a Codex session calling `list_conversations` | Not run: needs the operator's overdeck.ai sign-in and Needs-you approval. |

## Release boundary

This package is not published to any marketplace. See
[`PUBLISHING.md`](../PUBLISHING.md) for the operator-approved submission
steps.
