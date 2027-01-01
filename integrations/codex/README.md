# Overdeck for Codex

This plugin gives Codex the `overdeck` MCP tools and the `overdeck` skill, so
it can see and steer your Overdeck coding agents: read conversations, see
prompts that wait for you, and, with the access you grant, send messages and
answer prompts. The plugin starts the Overdeck connector on your computer, so
it needs no public address and no pasted URL.

## Install

```bash
codex plugin marketplace add eltmon/overdeck
codex plugin add overdeck@overdeck
```

Adding the marketplace clones the Overdeck repository (about 1.1 GB), because
the plugin lives in its `integrations/codex/` folder. The connector needs
Node 22.16 or later.

## Connect

Connect once, in a terminal:

```bash
npx -y @overdeck/core@0.104.0 mcp connector connect --name "Codex"
```

1. Open the sign-in link it prints and pick your Overdeck machine.
2. Run the command again and follow the `next` text it prints. When it asks,
   approve the request in Overdeck's Needs you. Repeat until it prints
   `ready`.
3. Restart Codex.

Do not register the MCP server the command prints. The plugin already
declares it, so a second registration would duplicate it.

## Use

Ask Codex about your Overdeck conversations or the prompts that wait for you,
or name the `overdeck` skill.

## On a computer that runs Overdeck

Overdeck's own Codex agents already get an `overdeck` MCP server
(`mcp_servers.overdeck`), so this plugin is for Codex sessions that Overdeck
did not start.

## Version

The plugin pins `@overdeck/core@0.104.0`. The pin and the plugin
version move together, after npm has a new version (about two hours after a
release), so the pin names a version that npm serves:

```bash
npm view @overdeck/core@0.104.0 version
```

## More

- What was checked before this release: [`docs/verification.md`](docs/verification.md).
- How the plugin gets published: [`PUBLISHING.md`](PUBLISHING.md).

## License

MIT, see [LICENSE](LICENSE).
