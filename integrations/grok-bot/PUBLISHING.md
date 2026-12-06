# Publishing

Publishing is a separate step the operator approves (PAN-4927 D-5).

## Before submission

- Add a square PNG logo at `assets/logo.png` and a `"logo": "assets/logo.png"`
  key in `.cursor-plugin/plugin.json`. This package ships without one (D-7).
- The form that lists a plugin in Grok Bot is xAI's "Submit a plugin" form,
  https://x.ai/bot/marketplace/submit-a-plugin (it redirects to
  `grok.com/marketplace/submit-a-plugin`). It asks for an MCP server URL or a
  public GitHub repository, a logo URL, a description, test steps, and a box
  saying the plugin was tested locally and in the app. Pressing Submit accepts
  xAI's Publisher Terms, so the operator decides that step. This package is a
  subdirectory of `eltmon/overdeck`, so the operator either publishes it as its
  own public repository (for example with
  `git subtree split --prefix integrations/grok-bot`) or asks xAI whether a
  subdirectory URL is accepted.
- `mcp.json` holds the connector route, which fails in Grok Bot's sandbox
  (`no-webrtc-egress`, [PAN-5242](https://github.com/eltmon/overdeck/issues/5242)).
  A listed plugin must not ship it, so the operator decides what `mcp.json`
  holds before submitting.
- There is no single URL to list, because each machine has its own
  `https://<label>.mcp.overdeck.ai/mcp`. The operator chooses between two
  routes:
  - **A. List the repository.** The plugin carries the skill and the
    instructions, and the user adds their own relay URL as a custom MCP
    server.
  - **B. One fixed address** for everyone. overdeck.ai would have to end TLS
    and see the MCP traffic, an architecture change that needs its own PRD.
- Until a listing exists, users add the relay URL in Grok Bot → Connect apps →
  Add a custom connector. That path needs no catalog approval.
- State explicitly that the destination is Grok Bot's **Plugins catalog**.
  **Do not submit this package to the Grok Build marketplace** — its
  `.grok-plugin` index is a different product.
- Check the CP-1 result in [`docs/verification.md`](docs/verification.md)
  first.

## After acceptance

Record the listing URL, the tested Grok Bot version, and the release commit
in [`CHANGELOG.md`](CHANGELOG.md).
