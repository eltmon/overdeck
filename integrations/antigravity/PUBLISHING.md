# Publishing

Publishing is a separate step the operator approves (PAN-4927 D-5).

## The route for now

Users install the plugin from this repository's GitHub folder:

```bash
agy plugin install https://github.com/eltmon/overdeck/tree/main/integrations/antigravity
```

## Antigravity's marketplaces

`agy` 1.5.25 (checked 2026-12-07) lists plugins only from Google's own catalogs:

- `https://www.gstatic.com/antigravity/plugins/marketplace.json`
- `https://www.gstatic.com/antigravity/plugins-partners/marketplace.json`

A listing there needs Google's acceptance, and a user cannot add another
catalog.

## Before submission

- `agy plugin validate integrations/antigravity --strict` must pass.
- `npm view @overdeck/core@<pin> version` must print the pin in
  `mcp_config.json`. `pan release` stamps that pin and the manifest `version`;
  if the pin names no published version yet, wait for the release to publish
  rather than editing it by hand.
- The live checks in [`docs/verification.md`](docs/verification.md) must
  pass.
