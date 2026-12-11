# Publishing

Publishing is a separate step the operator approves (PAN-4927 D-5).

## The route for now

The self-hosted marketplace in this repository is the route: the root
`.claude-plugin/marketplace.json` lists this plugin, and users install it with
`claude plugin marketplace add eltmon/overdeck` and
`claude plugin install overdeck@overdeck`.

## Anthropic's plugin directory

Anthropic's directory accepts a plugin that runs a pinned `npx` package for a
reviewer (pre-submission checklist: "Runs a pinned npx or uvx package").

## Before submission

- `claude plugin validate integrations/claude-code --profile directory` must
  pass.
- `npm view @overdeck/core@<pin> version` must print the pin in `.mcp.json`.
  `pan release` stamps that pin and the manifest `version`; if the pin names no
  published version yet, wait for the release to publish rather than editing
  it by hand.
- The live checks in [`docs/verification.md`](docs/verification.md) must
  pass.

## After acceptance

Record the listing URL, the tested Claude Code version, and the release
commit in [`CHANGELOG.md`](CHANGELOG.md).
