# Publishing

Publishing is a separate step the operator approves (PAN-4927 D-5).

## Before submission

- The logo is `assets/logo.svg`; the grok.com form asks for its URL:
  `https://raw.githubusercontent.com/eltmon/overdeck/main/integrations/grok-bot/assets/logo.svg`.
- The submission form is https://grok.com/marketplace/submit-a-plugin. It
  asks for a name, a work email, the organization and handle, an "MCP server
  URL or public GitHub repository", the logo URL, an optional website, what
  the plugin does, where it is listed (Grok Bot), and how to test it.
- Grok's plugin reference still names https://cursor.com/marketplace/publish;
  the grok.com form above is the one for Grok Bot.
- The repository must be public. `eltmon/overdeck` is MIT and public; this
  package is a subdirectory of it, so give the subdirectory URL or publish it
  as its own repository (for example with
  `git subtree split --prefix integrations/grok-bot`).
- State explicitly that the destination is Grok Bot's **Plugins catalog**.
  **Do not submit this package to the Grok Build marketplace** — its
  `.grok-plugin` index is a different product.
- Run the live checks in [`docs/verification.md`](docs/verification.md)
  first.

## After acceptance

Record the listing URL, the tested Grok Bot version, and the release commit
in [`CHANGELOG.md`](CHANGELOG.md).
