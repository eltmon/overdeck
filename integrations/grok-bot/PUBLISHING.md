# Publishing

Publishing is a separate step the operator approves (PAN-4927 D-5).

## Before submission

- The logo is `assets/logo.svg`; the grok.com form asks for its URL:
  `https://raw.githubusercontent.com/eltmon/overdeck/main/integrations/grok-bot/assets/logo.svg`.
- The submission form is xAI's "Submit a plugin" form,
  https://x.ai/bot/marketplace/submit-a-plugin (it redirects to
  https://grok.com/marketplace/submit-a-plugin). It asks for a name, a work
  email, the organization and handle, an "MCP server URL or public GitHub
  repository", the logo URL, an optional website, what the plugin does, where
  it is listed (Grok Bot), and how to test it. Pressing Submit accepts xAI's
  Publisher Terms, so the operator decides that step.
- Grok's plugin reference still names Cursor's publish form; the grok.com form
  above is the one for Grok Bot.
- The repository must be public. `eltmon/overdeck` is MIT and public; this
  package is a subdirectory of it, so give the subdirectory URL or publish it
  as its own repository (for example with
  `git subtree split --prefix integrations/grok-bot`).
- `mcp.json` reads the address from `${OVERDECK_MCP_URL}`. Whether Grok Bot
  expands a variable inside `url` is not verified yet
  ([`docs/url-variable-checkpoint.md`](docs/url-variable-checkpoint.md)), so
  check that result before submitting.
- Until a listing exists, users add their relay URL in Grok Bot → Connect apps
  → Add a custom connector. That path needs no catalog approval; it was
  verified live on 2026-12-06 (see [`docs/verification.md`](docs/verification.md)).
- State explicitly that the destination is Grok Bot's **Plugins catalog**.
  **Do not submit this package to the Grok Build marketplace** — its
  `.grok-plugin` index is a different product.
- Run the live checks in [`docs/verification.md`](docs/verification.md)
  first.

## After acceptance

Record the listing URL, the tested Grok Bot version, and the release commit
in [`CHANGELOG.md`](CHANGELOG.md).
