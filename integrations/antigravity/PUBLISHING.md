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
  `mcp_config.json`. The pin and the manifest
  `version` move after npm has a new version (`docs/RELEASING.md`, "Move the
  plugin pins"), never with the release commit. If the pin is behind the latest
  release, run that step rather than editing it by hand.
- The live checks in [`docs/verification.md`](docs/verification.md) must
  pass.
