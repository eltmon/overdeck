# Browser host architecture

The browser host (`src/lib/browser/`, PAN-6037, pillar P1 of the browser epic PAN-6035) owns one Chromium engine on the Overdeck server. It launches Chromium through `playwright-core`, opens tabs that belong to a conversation, an issue workspace or nobody, and keeps them alive across crashes, sleep and server restarts. P1 has no dashboard UI; viewers arrive in P2.

User docs: [configuration/browser.mdx](../configuration/browser.mdx). PRD: `.pan/drafts/pan-6037.md`. Ported files and their upstream commits: [research/browser/UPSTREAM.md](research/browser/UPSTREAM.md).

## Module map

| File | What it owns |
| --- | --- |
| `packages/contracts/src/browser.ts` | Wire schemas: tab owner, nav status, lifecycle, snapshot, tab events, engine failure reasons, host status. Port of t3code `preview.ts` (subset). |
| `src/lib/config-yaml/browser.ts`, `src/lib/browser/config.ts` | The `browser:` config block (global layer only) and `readBrowserConfig()`. |
| `src/lib/browser/engine.ts` | Engine resolution (`bundled` then `external`), the ten failure reasons, the engine version, the CPU and memory gate for a cold launch, launch-error classification. |
| `src/lib/browser/host-lock.ts` | `~/.overdeck/browser/host.lock` and reaping Chromium left on the profile by a dead server. |
| `src/lib/browser/preview-browser-host.ts`, `host-process.ts` | Linux host checks (sandbox, libraries) and `diagnoseLaunchFailure`. Port of t3code `PreviewBrowserHost.ts`. |
| `src/lib/browser/server-browser-contexts.ts` | The Playwright launch and the persistent context per profile. Port of t3code `ServerBrowserContexts.ts`. |
| `src/lib/browser/tab-manager.ts` | Tab snapshots, the revision counter, the server epoch and the tab event `PubSub`. Port of t3code `Manager.ts`. |
| `src/lib/browser/server-browser.ts` | The `ServerBrowser` Effect service: engine start, tabs, navigation, history, load, viewers and protections, the restore list, shutdown. Port (split) of t3code `ServerBrowser.ts`. |
| `src/lib/browser/host-types.ts` | `ServerTab` and the internals and hooks the modules below receive. A leaf module, so none of them imports the host. |
| `src/lib/browser/tab-page.ts` | Page event wiring, status reports, `readTabState`. |
| `src/lib/browser/popups.ts` | Popup adoption and denied schemes. |
| `src/lib/browser/recovery.ts` | Crash replacement, engine loss, wake validation. |
| `src/lib/browser/memory-saver.ts` | The host side of Memory Saver: protocol mapping, protection probes, `freeTab`. |
| `src/lib/browser/lifecycle/*` | Pure Orca ports: Memory Saver policy, idle and urgent discard, the awake clock, page recovery state machine, system resume. |
| `src/lib/browser/restored-history.ts` | Walking saved back/forward entries after a restore. |
| `src/lib/browser/stored-tabs.ts`, `tab-store.ts` | The restore list row shape and its `overdeck.db` store. |
| `src/lib/browser/net-errors.ts`, `preview-url.ts` | Chromium net error codes and URL normalization (t3code ports). |
| `src/lib/browser/setup.ts` | `pan browser setup`. Port of t3code `cli/browser.ts`. |
| `src/dashboard/server/routes/browser.ts` | The nine routes. |
| `src/cli/commands/browser.ts` | The `pan browser` verbs. |

## Engine order and start

`browser.engine: auto` uses Playwright's Chromium (`chromium.executablePath()` from `playwright-core` 1.63.0) when it exists, else `browser.executable`. `bundled` and `external` force one. The engine starts lazily, on the first operation that needs a page: building the host never launches Chromium and never fails, because the host is part of the dashboard's required layer graph. A start is single-flight. It resolves the engine, takes the profile lock (a live holder refuses with `profile_in_use`; a stale one has its Chromium reaped first), checks CPU and memory pressure (a cold start only, `force` overrides), launches one persistent context for profile `default`, and remembers the last failure so `GET /api/browser/status` can report it.

## Restart semantics

Chromium is a child of the dashboard server. A frontend reload changes nothing. A server restart stops Chromium: `stopServerBrowser()` (called from `main.ts` shutdown) saves each live tab's URL, title, history and scroll (2 s budget), closes the contexts and releases `host.lock`. The next server lists every saved tab as `Unloaded{restored}` and loads it on first use. Tab ids are stable `randomUUID()` values across restarts; clients detect a restart by a changed `serverEpoch`.

## Lifecycle states

| State | Meaning | Leaves it |
| --- | --- | --- |
| `Live` | A Playwright page backs the tab. | Free, crash loop, engine loss, close. |
| `Unloaded{restored}` | No page since a server restart or an engine loss. | `loadTab` (or any operation that needs the page). |
| `Unloaded{freed}` | Memory Saver closed the page; history and scroll are kept. | `loadTab`. |
| `Crashed{url, crashCount}` | Three renderer crashes within 5 minutes, or a recovery that failed. | `loadTab`. |
| `Unavailable{reason, message, fixCommand?}` | Three engine starts failed within 10 minutes after an engine loss. | A manual `loadTab` that starts the engine. |

The nav status (`Idle`, `Loading`, `Success`, `LoadFailed{code, description}`) is separate. Main-frame failures set `LoadFailed` with the code from `parseNetError`; `ERR_ABORTED` and Chromium's own `chrome-error://` page never replace a status. A crash first reports `LoadFailed{-1, "Page crashed"}`, then a fresh page in the same tab loads the crashed URL.

## Restore list schema

`overdeck.db` table `browser_tabs`, created lazily by `tab-store.ts` (with `runSchemaTopUp`, since `infra.ts` is at its size cap):

```sql
CREATE TABLE IF NOT EXISTS `browser_tabs` (`tab_id` text PRIMARY KEY NOT NULL, `owner_kind` text NOT NULL, `owner_ref` text, `profile_id` text NOT NULL, `url` text, `title` text NOT NULL DEFAULT '', `history_json` text, `scroll_json` text, `viewport_json` text NOT NULL, `hidden` integer NOT NULL DEFAULT 0, `opener_tab_id` text, `position` integer NOT NULL, `created_at` integer NOT NULL, `updated_at` integer NOT NULL)
```

Writes: insert on open and on popup adoption; `url`, `title` and `history_json` 1 s after a navigation settles; `history_json` and `scroll_json` on a free and on a graceful stop; delete on close. Rows decode one at a time; a damaged row is skipped with one warning.

## Memory Saver and restored history

`memory-saver.ts` drives Orca's idle-discard scheduler (`lifecycle/browser-page-idle-discard.ts`) directly instead of through an Electron renderer: `pageId` is the tab id, `guestId` the tab's page generation, `rendererId` 0. A page reports hidden when it goes live, visible while a viewer is attached, and visible-then-hidden on each view, which restarts its idle time. Idle time runs on the awake clock (`lifecycle/awake-clock.ts`): a 20 s heartbeat, and a gap of 60 s or more means the process did not run, so sleep is excluded. The host reads the clock every 60 s while it has live tabs, which keeps the heartbeat, and with it wake detection, running.

A due tab is admitted, then probed for protection: a main-frame POST and `protect()` holds come from host state. Input comes from a listener for trusted `input` and `change` events that `createTab` installs in an isolated world (`Page.addScriptToEvaluateOnNewDocument` with `runImmediately`), so it covers form fields, contenteditable and rich-text editors, and a script-prefilled field does not count. The probe reads that flag, unmuted media and a PDF in the same world in every frame (`Page.createIsolatedWorld`), so page script cannot redefine what it reads. A failed probe or one over 2 s counts as protected. A free saves `Page.getNavigationHistory` and the scroll position, closes the page and sets `Unloaded{freed}`.

Chromium cannot inject history entries over CDP, so a reloaded tab has one real entry. `restored-history.ts` keeps the saved `{ entries, index }`; back and forward past the real history run `location.replace(entry)` through `Runtime.evaluate`, so Chromium's own history stays at one entry, and a new real navigation drops the saved forward entries.

## Routes

| Method and path | Scope | Answer |
| --- | --- | --- |
| `GET /api/browser/status` | `read:state` | `BrowserHostStatus` (no URLs) |
| `GET /api/browser/tabs` | `admin` | `{ serverEpoch, revision, tabs }`; `?conversation=`, `?issue=`, `?floating=1`, `&hidden=1` |
| `POST /api/browser/tabs` | `admin` | 201 snapshot; 400 `invalid_url` or `invalid_owner`, 404 `owner_not_found`, 409 `tab_limit_reached`, 503 `browser_unavailable` |
| `GET /api/browser/tabs/:tabId` | `admin` | snapshot (counts as a view); 404 `tab_not_found` |
| `DELETE /api/browser/tabs/:tabId` | `admin` | 204; 404 |
| `POST /api/browser/tabs/:tabId/navigate` | `admin` | snapshot; 400, 404, 503 |
| `POST /api/browser/tabs/:tabId/reload` | `admin` | snapshot; 404, 503 |
| `POST /api/browser/tabs/:tabId/history` | `admin` | snapshot; 400, 404, 409 `no_history` |
| `POST /api/browser/tabs/:tabId/load` | `admin` | snapshot; 404, 503 |

Every mutation calls the dashboard mutation guard. The routes fail closed: an agent token cannot reach a tab route until P6 adds agent browser access and lowers those rows.

## Seams for later pillars

- **P2 (stream viewer):** `ServerBrowser.attachViewer(tabId)` returns a release; while any viewer is attached the tab is never freed. Tab events (`opened`, `navigated`, `failed`, `closed`, `lifecycle`, `popupBlocked`, each with `revision` and `serverEpoch`) are on `ServerBrowser.events`; P2 carries them to viewers.
- **P6 (agent access):** `ServerBrowser.protect(tabId, reason)` keeps a live tab from being freed (protection reason `agent`). P6 also lowers the `admin` route rows.
- **P8 (profiles):** every tab has a `profileId`, fixed at open; P1 only uses `default`, and the contexts port already keys contexts by profile.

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

## P8 checkpoint results

PAN-6044 (PRD `.pan/drafts/PAN-6044.md` §8) named three live checks for the site guards. They run as `src/lib/browser/__tests__/site-guards.slow.test.ts` (`VITEST_INCLUDE_SLOW=1`, after `pan browser setup`). They were run on 2026-12-05 on Linux x64 with `playwright-core` 1.63.0 and Chromium 153.0.8010.12 (revision 1243), new headless, sandbox on. All three passed; no PRD fallback was taken.

| Checkpoint | Check | Result |
| --- | --- | --- |
| CP-A navigation gate | (a) `page.goto` through the `Fetch` gate resolves | Pass. The host-opened page also read the standard brands (no "Google Chrome") and its site's stored appearance in its first script. |
| CP-A | (b) a link click to another site applies that site's appearance before its first script | **Partial.** The page gets the site's appearance at commit (CSS and later `matchMedia` reads are right), but a first-script read saw the previous site's value in most runs. See below. |
| CP-A | (c) a redirect chain completes | Pass. 302 → 302 → a cross-site page loaded and got the destination's display. |
| CP-B permission shim | an allowed `notifications` request resolves `granted`; a blocked request is denied | Pass. `Notification.requestPermission()` resolved `granted` after Allow; a blocked `getCurrentPosition` failed with `PERMISSION_DENIED`. |
| CP-B | the shim runs in a same-origin iframe | Pass. A `clipboard.readText()` call in an iframe published a `clipboard-read` request on the tab. `getDisplayMedia` rejected `NotAllowedError`. |
| CP-C certificate override | the `certificateError` event fires on the tab's own session while Playwright also has a session | Pass. A self-signed `https://localhost` page failed with `net::ERR_CERT_AUTHORITY_INVALID` and the probe's fingerprint. |
| CP-C | trust, then load succeeds; forget plus a partition restart makes the next load fail | Pass. |

**Why CP-A (b) is partial.** While a navigation is in flight, Chromium holds renderer-bound `Emulation` commands (`setEmulatedMedia`, `setUserAgentOverride`, `setDeviceMetricsOverride`) sent on the page's CDP session until the new document commits. They then reach that document around its first scripts. Awaiting their answers before `Fetch.continueRequest` deadlocks the navigation. So the gate sends the settings, continues the request, then awaits the answers, and `framenavigated` applies the display again. Settings sent before a navigation starts do persist into the next document, across sites too. So the host calls `tab.guards.prepare(url)` before every navigation it starts itself (`openTab`, `navigate`, `loadTab`), and those pages see their site's settings from the first script. Request headers are rewritten in the gate either way, so the server always sees the right identity. Only a page script that reads `prefers-color-scheme`, `navigator.userAgentData` or the zoom once, at startup, after a link click or redirect to another site, can see the previous site's value.
