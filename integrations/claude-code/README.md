# Overdeck for Claude Code

This plugin gives Claude Code the `overdeck` MCP tools and the `overdeck`
skill, so it can see and steer your Overdeck coding agents: read
conversations, see prompts that wait for you, and, with the access you
grant, send messages and answer prompts. The plugin starts the Overdeck
connector on your computer, so it needs no public address and no pasted URL.

## Install

```bash
claude plugin marketplace add eltmon/overdeck
claude plugin install overdeck@overdeck
```

Adding the marketplace clones the Overdeck repository (about 1.1 GB), because
the plugin lives in its `integrations/claude-code/` folder. The connector
needs Node 22.16 or later.

## Connect

Connect once, in a terminal:

```bash
npx -y @overdeck/core@0.104.0 mcp connector connect --name "Claude Code"
```

1. Open the sign-in link it prints and pick your Overdeck machine.
2. Run the command again and follow the `next` text it prints. When it asks,
   approve the request in Overdeck's Needs you. Repeat until it prints
   `ready`.
3. Restart Claude Code, or reconnect the server with `/mcp`.

Do not register the MCP server the command prints. The plugin already
declares it, so a second registration would duplicate it.

## Use

- `/overdeck:overdeck status`: the machines and conversations you can reach.
- `/overdeck:overdeck pending`: a numbered list of prompts that wait for you,
  or that nothing waits.
- `/overdeck:overdeck answer N CHOICE`: answers item `N` of the last
  `pending` list with `CHOICE`.

You can also ask about your Overdeck conversations in words.

## On a computer that runs Overdeck

Overdeck's own agents and conversations already get an `overdeck` MCP server,
so this plugin is for Claude Code sessions that Overdeck did not start. A
user-scope install also loads the plugin's server into Overdeck-managed
Claude Code sessions on that computer. There, an unpaired connector fails to
start, and the session keeps Overdeck's own server.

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
