# Publishing

Publishing is a separate step the operator approves (PAN-4927 D-5).

## The route for now

OpenAI's plugin directory takes local (stdio) MCP plugins only from "approved
partners" (developers.openai.com/plugins/deploy/desktop-only). So the Git
marketplace in this repository is the route: the root
`.agents/plugins/marketplace.json` lists this plugin, and users install it
with `codex plugin marketplace add eltmon/overdeck` and
`codex plugin add overdeck@overdeck`.

## Before a release

- `npm view @overdeck/core@<pin> version` must print the pin in `mcp.json`.
  `pan release` stamps that pin and the manifest `version`; if the pin names no
  published version yet, wait for the release to publish rather than editing
  it by hand.
- The live checks in [`docs/verification.md`](docs/verification.md) must
  pass.

## After acceptance

Record the listing URL (if any), the tested Codex version, and the release
commit in [`CHANGELOG.md`](CHANGELOG.md).
