# Overdeck for OpenAI's plugin directory

This package is the Overdeck plugin for OpenAI's plugin directory, which
ChatGPT and Codex users install plugins from. It connects through the shared
address `https://mcp.overdeck.ai/mcp` and gives the assistant the `overdeck`
MCP tools and the `overdeck` skill, so it can see and steer your Overdeck
coding agents.

## What a user needs

- An overdeck.ai account with the relay add-on.
- Public MCP through overdeck.ai turned on, on the Overdeck machine.
- "Reachable through mcp.overdeck.ai" turned on in Settings → Anywhere on that
  machine.

overdeck.ai can read the MCP traffic that goes through the shared address; a
machine's own address stays encrypted end to end.

Until the listing is published, a user can add `https://mcp.overdeck.ai/mcp`
as a custom MCP server instead
([ChatGPT setup](https://docs.overdeck.ai/configuration/bots#chatgpt)).

## Files

| File | Purpose |
| --- | --- |
| `plugin.json` | The Agent Plugins manifest with the OpenAI extension: listing fields, review test cases and release notes. |
| `mcp.json` | The one MCP server, `https://mcp.overdeck.ai/mcp`, with OAuth and dynamic client registration. |
| `skills/overdeck/SKILL.md` | The shared `overdeck` skill, copied from `integrations/shared/SKILL.md` by `node integrations/shared/sync-skill.mjs`. Do not edit the copy. |
| `assets/logo.svg` | The Overdeck mark on a 48×48 `viewBox`. OpenAI needs at least 48×48, so this file is not the shared 32×32 logo. |
| `scripts/build-zip.mjs` | Validates the package and writes the ZIP the portal takes. |
| `SUBMISSION.md` | The portal steps and values for the operator. It is never in the ZIP. |
| `CHANGELOG.md` | One entry per package version. |
| `PLUGIN-TEMPLATE-REQUEST.md` | The earlier plugin-template request, superseded by the shared address. |

## Build the ZIP

From the repository root:

```bash
node integrations/chatgpt/scripts/build-zip.mjs
```

It writes `integrations/chatgpt/dist/overdeck-chatgpt-<version>.zip` with
exactly `plugin.json`, `mcp.json`, `skills/overdeck/SKILL.md` and
`assets/logo.svg`. Two builds of the same files are byte-identical.

To validate without writing anything (CI runs this):

```bash
node integrations/chatgpt/scripts/build-zip.mjs --check
```

## Version

The package has its own version in `plugin.json`, bumped by hand when the
package changes and recorded in `CHANGELOG.md`. The Overdeck release does not
stamp it. Tool changes reach the listing through OpenAI's daily rescan without
a new ZIP.

## Submitting

`SUBMISSION.md` holds the portal steps: prerequisites, upload, the MCP server
connection, domain verification, the listing fields, the test cases, the demo
video, the release notes and reviewer access. Submitting is the operator's
step.
