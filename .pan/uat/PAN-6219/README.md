# PAN-6219 browser UAT (2026-12-06)

Isolated Playwright profile (fresh `userDataDir`, playwright-core 1.63.0, bundled chromium-1243)
against this workspace's own dashboard, `https://feature-pan-6219.overdeck.localhost`.
Script: `node .pan/uat/PAN-6219/uat.mjs <fixtureUrl> <dashboardOrigin> [outDir]`. The fixture ran inside the server container:
`node tests/fixtures/browser/pan-6219-handoff-fixture.mjs https://feature-pan-6219.overdeck.localhost`.

| AC | Result | Evidence |
| --- | --- | --- |
| ac1: click `#handoff`, prompt shows, tab stays | pass: dialog "This page links to Overdeck's Bots page", `/bots?connect=hermes`, caption "It opens in your dashboard, not in this tab."; tab address still `127.0.0.1:37763` | `01-prompt.png` |
| ac3: click `#blocked`, no prompt, blocked message | pass: no dialog; tab shows "Can't reach feature-pan-6219.overdeck.localhost / Overdeck blocks this address in its browser." | `02-blocked.png` |
| ac2: Open, dashboard address is `/bots?connect=hermes` | pass: `https://feature-pan-6219.overdeck.localhost/bots?connect=hermes` | `03-after-open.png` |

PAN-6218 (the Bots page) has not merged, so the SPA has no `/bots` route yet and draws the Home
page at that address. The Hermes flow after Open is pending PAN-6218 (PRD hazard H-2).

## Environment setup the workspace needed

The workspace server container is Alpine (musl). Playwright ships no Chromium for musl, so its
browser engine reported `unsupported_platform`. For this UAT, inside the server container only:

1. `apk add chromium font-liberation fontconfig` (as root; Chromium 158.0.8127.107).
2. Appended to the container's `~/.overdeck/config.yaml`:

   ```yaml
   browser:
     engine: external
     executable: /usr/lib/chromium/chromium
     sandbox: false
   ```

3. Restarted the server through compose. `/api/browser/status` then reported `engine.ok: true`.

A container recreate drops both changes; repeat them before re-running this UAT.
