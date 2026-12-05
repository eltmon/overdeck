# Browser host architecture

The browser host (`src/lib/browser/`, PAN-6037, pillar P1 of the browser epic PAN-6035) owns one Chromium engine on the Overdeck server. It launches Chromium through `playwright-core`, opens tabs that belong to a conversation, an issue workspace or nobody, and keeps them alive across crashes, sleep and server restarts. P1 has no dashboard UI; viewers arrive in P2.

## CP-1 result

Checkpoint CP-1 (PRD `.pan/drafts/pan-6037.md` §7) asked whether Playwright's full Chromium, launched with the contexts module's options, runs in new headless mode and supports what later pillars need. It was run on 2026-12-05 on Linux x64 (Ubuntu, `kernel.apparmor_restrict_unprivileged_userns = 0`) with `playwright-core` 1.63.0 and its Chromium revision 1243, using a persistent context with `headless: true`, `channel: 'chromium'`, `chromiumSandbox: true`, the contexts module's `--disable-gpu`, `--force-device-scale-factor=2` and `--disable-blink-features=AutomationControlled` arguments, and an unpacked MV3 extension passed with `--load-extension`.

| Check | Result |
| --- | --- |
| (a) The engine runs from Playwright's `chromium` directory in new headless mode | Pass. The browser process was `~/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome`, not `chromium_headless_shell-1243`, with no `--no-sandbox` flag. |
| (b) An MV3 extension registers a service worker | Pass. `context.serviceWorkers()` held 1 worker. |
| (c) A WebGL canvas returns a context | Pass, with `--disable-gpu` (software rendering). |
| (d) Text renders with non-zero width | Pass. A 16 px sans-serif span measured 98.7 px. |

`Browser.getVersion` reported:

- product: `Chrome/153.0.8010.12`
- userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/153.0.0.0 Safari/537.36`

New headless Chromium reports the product as `Chrome/<version>`, and its user agent carries a reduced `HeadlessChrome/<major>.0.0.0` token. The headless shell that t3code launches reports `HeadlessChrome/<full version>` in both places. The ported `presentAsChrome` handles both forms.

**P1 ships `headless: true` with `channel: 'chromium'`.** The PRD's fallback (`headless: false` plus `--headless=new`) was not needed. Playwright's own default arguments include `--disable-extensions`; P12, which loads extensions, must drop it through `ignoreDefaultArgs`, as the probe did.
