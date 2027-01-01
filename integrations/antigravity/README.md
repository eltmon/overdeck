# Overdeck for Antigravity CLI

This plugin gives Antigravity CLI (`agy`) the `overdeck` MCP tools and the
`overdeck` skill, so it can see and steer your Overdeck coding agents: read
conversations, see prompts that wait for you, and, with the access you grant,
send messages and answer prompts. The plugin starts the Overdeck connector on
your computer, so it needs no public address and no pasted URL.

## Install

```bash
agy plugin install https://github.com/eltmon/overdeck/tree/main/integrations/antigravity
```

`agy` downloads the files of the Overdeck repository at `main`, about 330 MB,
without its history, and copies this folder into
`~/.gemini/config/plugins/overdeck`. If you already have an Overdeck checkout,
install from it instead: `agy plugin install <checkout>/integrations/antigravity`.
To upgrade, run the install command again; it replaces the installed copy. The
connector needs Node 22.16 or later.

## Connect

Connect once, in a terminal:

```bash
npx -y @overdeck/core@0.104.0 mcp connector connect --name "Antigravity CLI"
```

1. Open the sign-in link it prints and pick your Overdeck machine.
2. Run the command again and follow the `next` text it prints. When it asks,
   approve the request in Overdeck's Needs you. Repeat until it prints
   `ready`.
3. Restart Antigravity CLI.

Do not register the MCP server the command prints. The plugin already
declares it, so a second registration would duplicate it.

## Use

Ask Antigravity CLI about your Overdeck conversations, or ask it to use the
`overdeck` skill: for example, list the prompts that wait for you, or answer
one.

To check that the plugin is loaded, run `agy plugin list --json`. It shows the
`overdeck` plugin with `"mcpServers": ["overdeck"]`.

## On a computer that runs Overdeck

Overdeck runs its own Antigravity agents with a separate Gemini directory
(`--gemini-dir`), so this plugin does not load into them. They already get
Overdeck's own `overdeck` MCP server. This plugin is for `agy` sessions that
you start yourself.

## Version

The plugin pins `@overdeck/core@0.104.0`. The pin and the plugin
version move together, after npm has a new version (about two hours after a
release). The install command above always takes the version on `main`. To
install a fixed release, replace `main` with its tag, for example
`…/tree/v<version>/integrations/antigravity`. The pinned version must be on
npm before the connector can run:

```bash
npm view @overdeck/core@0.104.0 version
```

## Uninstall

```bash
agy plugin uninstall overdeck
```

## More

- What was checked before this release: [`docs/verification.md`](docs/verification.md).
- How the plugin gets published: [`PUBLISHING.md`](PUBLISHING.md).

## License

MIT, see [LICENSE](LICENSE).
