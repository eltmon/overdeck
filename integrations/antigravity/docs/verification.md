# Verification

Date: 2026-12-07 (14:37 UTC). Antigravity CLI version: `agy --version` printed
`1.5.25`.

Every `agy` command ran with `HOME` set to a throwaway directory under
`.tmp/pan-6238/` in the workspace (`home-local` for the checkout install,
`home-url` for the GitHub install), so the operator's real `~/.gemini/` was
never touched. The connector ran with `OVERDECK_CONNECTOR_HOME` set to an
empty throwaway directory. All three directories were deleted after the check.

In the rows below, `<pin>` stands for 0.94.2, the root package version and
the plugin's pin at the time of the check. The rows write `@overdeck/core@<pin>`
because `sync-core-pins.mjs` rewrites every `@overdeck/core@` followed by a digit
under `integrations/`, and these rows record what was observed.

| Stage | Command | Result |
| --- | --- | --- |
| 1 Validate | `agy plugin validate integrations/antigravity --strict` and `agy plugin validate --json integrations/antigravity` | Passed: `skills 1 · agents 0 · rules 0 · hooks 0 · mcpServers 1 · sidecars 0`, then `✔ Validation passed`. The JSON had `"agentPluginsSpec": false` and `"findings": []`. |
| 2 Install from the checkout | `HOME=<home-local> agy plugin install integrations/antigravity` | Passed: `[ok]    overdeck`, `✔ skills      : 1 installed (overdeck)`, `✔ mcpServers  : 1 installed (overdeck)`, `Installed to …/home-local/.gemini/config/plugins/overdeck`. |
| 3 Declared | `HOME=<home-local> agy plugin list --json` | Passed: one entry with `"name": "overdeck"`, `"enabled": true`, `"version": "0.94.2"`, `"source": "antigravity"`, `"skills": ["overdeck"]`, `"mcpServers": ["overdeck"]`. The installed `mcp_config.json` held `"command": "npx"` with args `-y @overdeck/core@<pin> mcp connector serve --stdio`, and `assets/logo.svg` was present. |
| 4 Install from GitHub | `HOME=<home-url> agy plugin install https://github.com/eltmon/overdeck/tree/feature/pan-6238/integrations/antigravity`, then `agy plugin list --json` | Passed: `Cloning plugin from https://github.com/eltmon/overdeck.git...`, then the same `[ok]` and `1 installed` lines; the list matched stage 3. The URL named the feature branch because the package was not on `main` yet. |
| 5 Connector starts | `OVERDECK_CONNECTOR_HOME=<empty dir> npx -y @overdeck/core@<published> mcp connector serve --stdio </dev/null` | Passed against the newest published version, not the pin: `npm view @overdeck/core@<pin> version` returned E404 because the 0.94.2 release run (47834724884) failed in its `npm` job, so `<published>` here is 0.94.1. The published connector printed `Sign in first: pan mcp connector login` on stderr and exited 1, as expected for an unpaired connector. Rerun this stage with `<pin>` once 0.94.2 is on npm. |
| 6 Uninstall | `HOME=<home-local> agy plugin uninstall overdeck`, then `agy plugin list --json` | Passed: `Uninstalled plugin "overdeck"`, then `[]`. |
| 7 Session loads the server | An `agy` session calling an `overdeck` tool | Not run: `agy` needs a Google sign-in in the isolated home (D-8). |
| 8 Paired end to end | Stringless connect, approval in Needs you, then an `agy` session calling `list_conversations` | Not run: needs the operator's overdeck.ai sign-in and Needs-you approval. |

## Release boundary

This package is not listed in any marketplace. See
[`PUBLISHING.md`](../PUBLISHING.md).
