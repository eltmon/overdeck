# Verification

Date: 2026-12-06 (22:47 UTC). Claude Code version: `2.1.337 (Claude Code)`.

Every `claude` command ran with `CLAUDE_CONFIG_DIR` set to a throwaway
directory under `.tmp/pan-6235/claude` in the workspace, so the operator's
real Claude Code config was never touched. The connector ran with
`OVERDECK_CONNECTOR_HOME` set to an empty throwaway directory. Both
directories were deleted after the check. The marketplace was added from the
local checkout, before this branch was on GitHub `main`.

In the rows below, `<pin>` stands for 0.94.0, the root package version and
the plugin's pin at the time of the check. The rows write `@overdeck/core@<pin>`
because `sync-core-pins.mjs` rewrites every `@overdeck/core@` followed by a digit
under `integrations/`, and these rows record what was observed.

| Stage | Command | Result |
| --- | --- | --- |
| 1 Validate | `claude plugin validate .` and `claude plugin validate integrations/claude-code` | Passed: each printed `✔ Validation passed`. |
| 2 Install | `claude plugin marketplace add "$PWD"`, then `claude plugin install overdeck@overdeck` | Passed: `✔ Successfully added marketplace: overdeck (declared in user settings)`, then `✔ Successfully installed plugin: overdeck@overdeck (scope: user)`. `claude plugin list` showed `overdeck@overdeck`, `Version: 0.94.0`, `Read from: …/integrations/claude-code`, `Status: ✔ enabled`. |
| 3 Server declared | `claude mcp list` | Passed: `plugin:overdeck:overdeck: npx -y @overdeck/core@<pin> mcp connector serve --stdio - - Not checked (folder not trusted; run \`claude\` here)`. The health check was skipped because the throwaway config has not trusted the folder; the server is declared. |
| 4 Connector starts | `OVERDECK_CONNECTOR_HOME=<empty dir> npx -y @overdeck/core@<pin> mcp connector serve --stdio </dev/null` | Passed: `npm view @overdeck/core@<pin> version` printed `0.94.0`; the published connector printed `Sign in first: pan mcp connector login` on stderr and exited 1, as expected for an unpaired connector. |
| 5 Paired end to end | Stringless connect, approval in Needs you, then `claude -p` calling `list_conversations` | Not run: needs the operator's overdeck.ai sign-in and Needs-you approval. |

## Release boundary

This package is not published to any marketplace. See
[`PUBLISHING.md`](../PUBLISHING.md) for the operator-approved submission
steps.
