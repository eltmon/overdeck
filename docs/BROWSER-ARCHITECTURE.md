# Browser host architecture

The browser host (`src/lib/browser/`, PAN-6037, pillar P1 of the browser epic PAN-6035) owns one Chromium engine on the Overdeck server. It launches Chromium through `playwright-core`, opens tabs that belong to a conversation, an issue workspace or nobody, and keeps them alive across crashes, sleep and server restarts. P2 (PAN-6038) streams a tab to the dashboard over `/ws/browser`, gives each tab one controller, and draws page prompts the stream cannot show.

User docs: [configuration/browser.mdx](../configuration/browser.mdx), [features/browser.mdx](../features/browser.mdx). PRDs: `.pan/drafts/pan-6037.md` (host), `.pan/drafts/PAN-6038.md` (stream and pane). Ported files and their upstream commits: [research/browser/UPSTREAM.md](research/browser/UPSTREAM.md).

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
| `packages/contracts/src/browser-stream.ts` | `/ws/browser` wire schemas (`BrowserStreamInput`, `BrowserViewerOutput`, `BrowserStreamDialog`) and constants (close codes, text, select and upload limits). Port of t3code `serverBrowserStream.ts` and `ServerBrowser.ts` types. |
| `src/lib/browser/session-control.ts` | The per-tab controller and ordered work queue (`human`, `agent`, `system`, `observe` lanes, `generation`). Port of t3code `SessionControl.ts`. |
| `src/lib/browser/frame-window.ts` | Frame flow control for one viewer. Port of t3code `PreviewFrameWindow.ts`. |
| `src/lib/browser/viewer.ts` | One viewer: its CDP session, the screencast, Chromium ack pacing, motion quality, stills, the output queue, tab events as outputs. |
| `src/lib/browser/tab-control.ts` | `control` messages, take/release/disconnect, auto-take, `claimForAgent`, re-offering prompts on a handoff, `runOnSystemLane`. |
| `src/lib/browser/viewer-input.ts` | Viewer input dispatch through the tab's `human` lane; Fill resize. |
| `src/lib/browser/select-menu.ts`, `page-dialogs.ts`, `document-fetch.ts`, `file-chooser.ts`, `external-app.ts` | Page prompts: `<select>` menus, JS dialogs, HTTP auth, file choosers, external-app links. |
| `src/dashboard/server/routes/browser-stream.ts` | `GET /ws/browser` and the file-chooser upload route. Port of t3code `ServerBrowserStream.ts`. |
| `src/dashboard/frontend/src/lib/browserStream.ts` | The dashboard stream client and frame painter. |
| `src/dashboard/frontend/src/components/Stage/panes/BrowserPane.tsx`, `panes/browser/*` | The pane: tab binding (`useBrowserTab`), stream view and input mapping, toolbar, control strip, prompts, select menu, messages. |
| `packages/contracts/src/browser-design.ts` | Design Mode wire and note schemas: `BROWSER_DESIGN_LIMITS`, the ten `design*` inputs, `designState`/`designGrab`/`designMenu`/`designPicked`, `BrowserElementContext`, `BrowserNote`, `BrowserNoteCreate` (PAN-6040). |
| `packages/contracts/src/browser-note-format.ts` | Grab text and notes Markdown (Orca port). |
| `src/dashboard/frontend/src/browser-page/overlay/*` | The in-page overlay: host, hit-testing, selection and labels, Region, Erase, Grab, DOM navigation, style tweaks (t3code and Orca ports). |
| `src/dashboard/frontend/src/browser-page/element-context/index.ts`, `page-world/index.ts` | Isolated-world element context (Orca port) and the page-world react-grab + fiber walk. |
| `scripts/build-browser-page-scripts.mjs`, `scripts/check-browser-page-scripts.mjs`, `src/lib/browser/design/*.generated.ts` | Bundles the three in-page scripts into committed strings; `lint:browser-page-scripts` fails when they are stale. |
| `src/lib/browser/design/design-session.ts` | Design Mode sessions: start and refusals, the binding, commands on the `human` lane, lifecycle. |
| `src/lib/browser/design/element-capture.ts`, `grab-payload.ts` | Element context across worlds (D-6) and its server clamp and redaction (Orca port). |
| `src/lib/browser/design/screenshot.ts` | Selection crops and the clean viewport capture (t3code and Orca ports). |
| `src/lib/browser/design/note-store.ts`, `notes.ts` | The `browser_notes` table and files; note creation, deletion and tab cleanup. |
| `src/dashboard/server/routes/browser-design.ts` | The seven Design Mode routes. |
| `src/dashboard/frontend/src/components/Stage/panes/browser/design/*`, `src/dashboard/frontend/src/lib/browserNotes.ts`, `src/dashboard/frontend/src/lib/markup/*` | The pane's Design Mode UI (palette, editor, Style panel, tray and pins, Grab, Draw, dictation), its REST client and the markup model (Orca port). |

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
| `GET /ws/browser?tabId=` | `admin` | WebSocket stream (see [Stream protocol](#stream-protocol)); 400 without `tabId`, 404 to a plain GET |
| `POST /api/browser/tabs/:tabId/file-chooser/:chooserId` | `admin` | multipart upload answering the page's file chooser: 204 (an empty form cancels), 404 `tab_not_found`, 409 `chooser_gone`, 413 `upload_too_large` (over 20 files or 100 MiB) |
| `POST /api/browser/tabs/:tabId/design/capture` | `admin` | `{ target: 'elements', ids }` or `{ target: 'viewport' }` → 200 `image/png`; 400, 404, 409 `design_inactive`, `selection_gone`, 503 `capture_failed` |
| `GET /api/browser/tabs/:tabId/notes` | `admin` | `{ notes }` oldest first; 404 |
| `POST /api/browser/tabs/:tabId/notes` | `admin` | multipart `note` (`BrowserNoteCreate` JSON) and optional `markup` PNG (≤ 8 MiB) → 201 `BrowserNote`; 400, 404, 409 `notes_full`, `selection_gone`, `design_inactive`, 413 |
| `DELETE /api/browser/tabs/:tabId/notes` | `admin` | 204 (deletes every note of the tab) |
| `DELETE /api/browser/tabs/:tabId/notes/:noteId` | `admin` | 204; 404 `note_not_found` |
| `GET /api/browser/tabs/:tabId/notes/:noteId/screenshot` | `admin` | 200 `image/png`; 404 |
| `POST /api/browser/tabs/:tabId/note-images` | `admin` | multipart, one PNG, JPEG, GIF or WebP image (≤ 10 MiB) → 201 `{ id, name, path, mimeType }`; 400, 413 |

Every mutation calls the dashboard mutation guard. The routes fail closed: an agent token cannot reach a tab route until P6 adds agent browser access and lowers those rows.

## Seams for later pillars

- **P2 (stream viewer, done in PAN-6038):** `ServerBrowser.attachViewer({ tabId, canOperate, maxWidth, maxHeight, quality })` returns a scoped `BrowserViewer { output, input }`; while any viewer is attached the tab is never freed. Tab events reach viewers as `tab`, `popup` and `gone` outputs.
- **P6 (agent browser tools):** `ServerBrowser.claimForAgent(tabId, { agentId, label })` makes an agent the controller (refused with `BrowserControlBusyError` while a viewer controls) and returns the release; agent tools queue on the tab's `agent` lane.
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

## Stream protocol

`GET /ws/browser?tabId=<id>&maxWidth=&maxHeight=&quality=` (defaults 1280, 800, 70; caps 7680, 4320, 100). Binary messages are frames: raw JPEG bytes from `Page.startScreencast`, or a 0-byte latency probe. Text messages are JSON with a `type`, decoded on both ends with the schemas in `packages/contracts/src/browser-stream.ts`; the server drops any client message that fails to decode.

| Viewer → server | Fields |
| --- | --- |
| `ack` | sent for every binary message |
| `takeControl`, `releaseControl`, `stopLoading` | — |
| `dialog` | `accept`, `promptText?` (≤ 4000), `authChallengeId?`, `username?`, `password?` |
| `mouse` | `action` move/down/up, `x`, `y` (page CSS px), `button`, `buttons`, `clickCount` 0..3, `modifiers` 0..15 |
| `wheel` | `x`, `y`, `deltaX`, `deltaY`, `modifiers` |
| `key` | `action` down/up, `key`, `code`, `keyCode?`, `text?`, `modifiers` |
| `text` | `text` (1..10 000 chars: IME commit or paste) |
| `resize` | `width`, `height` (Fill; clamped to 240..3840 and the contract's area) |
| `navigate`, `history`, `reload` | `url`; `delta` −1/1; `ignoreCache?` |
| `selectMenu`, `externalApp` | `id`, `index`; `id`, `open` |
| `designStart`, `designTool`, `designTheme` | `tool` and `theme`; `tool`; `theme` (Design Mode, PAN-6040) |
| `designStop`, `designClear`, `designStyleReset` | — |
| `designNav`, `designDeselect` | `direction` parent/child/previous/next; `id` |
| `designStyle`, `designGrab` | `property` (15 Style panel properties), `value` (≤ 200 chars or null); `ids` (1..32) |

| Server → viewer | When |
| --- | --- |
| `tab{snapshot}` | on attach and after each `navigated`, `failed` or `lifecycle` event of the tab |
| `viewport{width,height}` | on attach and after a controller resize |
| `control{canOperate, controller, agent, generation, dialog}` | on attach and on every control or dialog change; `controller` is `you`, `another-viewer`, `agent` or `unclaimed` from this viewer's side |
| `fileChooser`/`fileChooserClosed`, `selectMenu`/`selectMenuClosed`, `externalApp`/`externalAppClosed` | controller only |
| `popup{tabId}` | the tab adopted a popup |
| `stats{latencyMs}` | after a probe round trip, at most once a second and only on a change of 5 ms or more |
| `unavailable{reason, message, fixCommand, libraries?}` | once, before close 4503 |
| `designState{active, tool, documentId, hover, selection, region, regions, held, anchors, styleChanges, styleSeed, unsupported, ended}` | controller only; the latest survives a full queue (compacted like `control`); an end goes to every viewer |
| `designGrab{ids, label, text}`, `designMenu{id, label, x, y}`, `designPicked{id, label}` | controller only |

| Close code | Meaning | Client |
| --- | --- | --- |
| 4404 | The tab does not exist or closed (`BROWSER_STREAM_CLOSE.tabGone`) | stops; a popup returns to its opener |
| 4503 | The engine cannot run | stops and shows the `unavailable` message |
| 1012 | The page was replaced (crash recovery, engine loss) | reconnects at once |
| 4401 | The credential was revoked | refreshes the session and retries; stops after three refusals |
| other | — | reconnects after `min(500 · 2ⁿ, 10 000)` ms |

**Stopped tabs.** Viewing never relaunches a `Crashed` or `Unavailable` tab (FR-12): `attachViewer` refuses it with `BrowserTabNotLiveError`, and the route sends the tab's snapshot (the pane draws the notice with Reload and Close tab) and keeps the socket until the tab's next lifecycle change, which closes 1012 so the viewer reconnects to the reloaded page, or its close (4404). `Unloaded` tabs load on attach.

**Frames.** Each viewer has its own CDP session and screencast (JPEG, quality from the query). Chromium's `Page.screencastFrameAck` calls are spaced at least 33 ms apart. Four frames within 300 ms of a wheel restart the screencast at half scale and quality ≤ 50; 200 ms without frames restore it and push a still. A still (`Page.captureScreenshot`) is pushed on attach when no frame arrives first. The frame window (`frame-window.ts`) keeps one frame on the wire, up to six on a link measured as fast, and only the newest waiting frame; a replaced frame is still acked to Chromium. A socket whose buffered bytes plus the next write pass 8 MiB is destroyed. The viewer's output queue holds 64 items; when full, frames are dropped (and acked) and the backlog compacts to the latest `control`, `viewport` and `tab`.

**CP-A (Effect beta.73).** The route is an Effect route because it needs the `ServerBrowser` service. Effect beta.73 has no `socket.reader`; the read loop is `socket.runRaw`, which also performs the handshake (writes wait for it). The route test proved binary writes arrive as binary, `Socket.CloseEvent` closes with its code, and the raw socket's `writableLength` bounds the buffer. The raw `ws` fallback was not needed.

## Control and lanes

Every live tab has a `SessionControl` (`session-control.ts`). Its controller is a viewer id, or nobody; an agent assigned with `setAgent` acts while no viewer controls the tab. Every handoff bumps `generation`, and work queued under an older generation fails with `BrowserControlInterrupted`.

- **Lanes (D-5):** viewer input runs on `human`; P6 agent tools will run on `agent`; REST and CLI mutations (`navigate`, `reload`, `history`, `load` of a live tab) run on `system` through `runOnSystemLane`, so they never overtake viewer input queued before them (FR-14); reads use `observe` and skip the queue. Hover moves and same-direction wheel ticks waiting in the queue merge (`humanLatest`).
- **Auto-take (D-6):** the first operating viewer of an unclaimed tab takes control on attach; later viewers watch. Any viewer may take control from another viewer or an agent (last taker wins; t3code refuses a takeover from another viewer). A controller that disconnects leaves the tab unclaimed, after its held keys and buttons are lifted.
- **Agents (D-7):** `claimForAgent` sets the agent and its label and broadcasts `controller: 'agent'` with `agent: {id, label}`; it is refused with `BrowserControlBusyError` while a viewer controls the tab.

## Page prompts

Prompts are held on the server and offered to the controller; a handoff re-offers a pending file chooser or external-app prompt with a new id, so the previous controller's answer no longer applies.

- **JS dialogs (`page-dialogs.ts`):** `page.on('dialog')` holds `alert`, `confirm`, `prompt` and `beforeunload` as the tab's one dialog, shown in every viewer's `control` with the page origin. Only the controller's `dialog` input answers it, outside the queue, because queued input may wait on the dialog. A closing tab accepts `beforeunload` at once.
- **HTTP auth (`document-fetch.ts`):** `Fetch.enable` on the tab's CDP session for document requests with `handleAuthRequests`; every paused request is continued. A challenge becomes an `auth` dialog ("<origin> asks you to sign in. It says: <realm>") answered with `ProvideCredentials` or `CancelAuth`; a second challenge while a dialog is pending is cancelled; a new main-frame navigation abandons it. Navigations wait with `settleOnAuth`, so a sign-in prompt ends the wait. Credentials go to Chromium only. **CP-B:** `document-fetch.slow.test.ts` proved `Fetch.authRequired` fires on the tab's own session while ordinary pages still load; the dedicated-session fallback was not needed.
- **File chooser (`file-chooser.ts`):** a chooser that opens while a viewer controls the tab is offered to it (`accept` cut to 1024 chars); the upload route streams parts under `~/.overdeck/tmp/browser-uploads/<random>/`, hands them to the page as buffers and removes the directory. A chooser that opens with no controller is dropped, which leaves the input doing nothing, as in headless Chromium.
- **`<select>` (`select-menu.ts`):** a controller's left press on a dropdown select is guarded (page handlers run, the native popup does not open); on release the visible options and the select's box go to that viewer as `selectMenu`. Multiple, list-box, disabled, customizable and over-10 000-option selects keep the real press. A main-frame navigation, release or handoff withdraws the menu.
- **External apps (`external-app.ts`):** `Page.frameRequestedNavigation` on the main frame to a scheme other than `http`, `https`, `about`, `data` becomes an `externalApp` prompt; `DENIED_POPUP_SCHEMES` and `blob:` never prompt. Open makes the client call `window.open` on the viewer's device (D-14). **CP-C:** `external-app.slow.test.ts` proved the event fires in headless Chromium 153 for a `mailto:` link click and for `location.href = 'slack://open'`; the isolated-world fallback was not needed. Chromium emits a main-frame `request` for such a URL, so `tab-page.ts` ignores requests to schemes a tab cannot load, and the tab stays on its page.

## CP-2 result

Checkpoint CP-2 (epic PRD, PAN-6038 D-15) measures input-to-frame latency of `/ws/browser` on a localhost viewer at 1920×1080: the real route, host and Chromium, a page whose `mousemove` handler repaints the whole viewport, 20 samples of "send `mouse move` → first frame that arrives after it". Run on 2026-12-05 on Linux x64 with Chromium 153 (`src/lib/browser/__tests__/browser-stream.slow.test.ts`):

| p50 | p95 | min | max |
| --- | --- | --- | --- |
| 61.6 ms | 76.3 ms | 50.7 ms | 92.6 ms |

p95 is under the 100 ms budget, so P2 ships the JPEG stream and no WebRTC/H.264 follow-up was filed.

## Design Mode

Design Mode (PAN-6040, P4) runs in the page on the host; the dashboard draws the palette, editor,
tray and Draw. Nothing is injected into a tab until Design Mode starts on it.

- **Overlay world.** `startDesign` refuses with `designState.unsupported` (`no-control`, `not-live`,
  `blank`, `pdf`, `error-page`, `injection-failed`), else enables `Runtime`, adds the binding
  `__overdeckDesign` (once per tab CDP session, `executionContextName: 'overdeck-design'`), creates
  that isolated world for the main frame with `Page.createIsolatedWorld` and evaluates
  `OVERLAY_SOURCE` there. The overlay host is a `popover` div with a closed shadow root and
  constructed sheets, re-shown above page popovers and modal dialogs. Window-capture listeners
  cancel every press and click while a picking tool is on; `wheel` passes. Only trusted events
  change the selection.
- **Reports.** The overlay sends one JSON batch per animation frame through the binding: the full
  state snapshot plus ordered `picked`/`menu` events. The host validates every batch against the
  contract and pushes `designState`, `designPicked` and `designMenu` to the controller; a malformed
  batch is dropped. `drain()` returns the same batch (the CP-D pull fallback).
- **Commands.** Pointer input stays ordinary `mouse` input (D-1); the `design*` commands join the
  same `human` lane, so a command never overtakes an earlier click. The `<select>` guard is skipped
  while Design Mode is on.
- **Lifecycle (FR-14).** The controller's disconnect starts a 30 s grace; a viewer that takes control
  during it resumes Design Mode with the selection and receives the current state. Another viewer
  taking control ends it (`control-lost-viewer`), as do an agent's claim (`control-lost-agent`), the
  controller's release (`released`) and the grace running out (`disconnected`). A main-frame
  navigation re-injects the overlay only when its context is gone (a new document gets a new
  `documentId` and an empty selection); `pushState` and hash changes keep it. A crash replacement or
  close drops the session.
- **Element context (D-6).** The isolated-world context (`ELEMENT_CONTEXT_SOURCE` on
  `elementFor(id)`) is merged with the page world's React data: the overlay world's handle →
  `DOM.describeNode` → `backendNodeId` → `DOM.resolveNode` (the frame's default, main world) →
  `Runtime.callFunctionOn(PAGE_WORLD_FUNCTION)`, under a 5 s timeout. `clampGrabPayload` re-clamps
  and redacts the result on the server.
- **Crops.** Only overlay selection ids are cropped (NFR-3): the union, padded 20 px and clamped to
  the viewport, with only the hover outline hidden; 3 attempts 1 s apart; a PNG over 2 MiB is
  retaken at smaller scales. Draw's frozen frame hides the whole overlay.
- **Notes.** `browser_notes` in `overdeck.db` (created with `runSchemaTopUp`), PNGs and pasted images
  under `~/.overdeck/browser/notes/<tabId>/`, at most 20 per page, deleted with the tab. `listNotes`
  is the seam P5 reads.

## CP-3 result

Run on 2026-12-05 against a React 19.3.1 development build in Chromium 153
(`src/lib/browser/__tests__/page-world.slow.test.ts`). Without a document-start hook react-grab
returns no component name and no stack: bippy learns React's renderers only through the devtools hook
it installs, which must exist before React loads. So the PRD's fallback ships, with one addition:
`design-session.ts` registers `PAGE_WORLD_INSTALL` with `Page.addScriptToEvaluateOnNewDocument` on the
first Design Mode start of a tab, and the page-world bundle keeps one persistent, non-enumerable
`__overdeckPageWorld` instance, because only the instance that installed the hook knows the renderers.
After a reload react-grab names `CheckoutButton` and returns the component stack (`button`,
`CheckoutButton`, `main`, `Cart`) without file names; `source` stays null on React 19, as expected. A
page that loaded before the first start still gets the component name, from the nearest component on
the fiber chain (`nearestComponentName`), so the PRD's "Reload the page to capture React components."
hint is not needed and is not shown.

## CP-D result

Passed (`design-session.slow.test.ts`, 2026-12-05): `Runtime.addBinding` with
`executionContextName: 'overdeck-design'` reaches the overlay's isolated world. A pointer move over a
button came back through the binding as `hover.label` `button#pay.btn.primary`, a click selected it,
and the page's own click listener did not run. The `drain()` pull fallback is not used.

## CP-E result

Passed (`screenshot.slow.test.ts`, 2026-12-05): `Page.captureScreenshot`'s `clip` is in document
coordinates. On a page scrolled 600 px, the crop of a box at viewport y 100 (clip y = 100 − 20 + 600)
is 240×80 and its centre pixel is the box's red. `CLIP_IN_DOCUMENT_COORDINATES` stays `true`.

## CP-F result

Passed (`page-world.slow.test.ts`, 2026-12-05): the object `DOM.resolveNode` returns for the main
world sees React's `__reactFiber$` expandos, both with the tracked main-world `executionContextId` and
without one (the path `element-capture.ts` ships); the isolated world's object does not.

## CP-G result

`npm run build:browser-page-scripts` run twice gave byte-identical files, so
`check-browser-page-scripts.mjs` compares raw bytes with no `//#region` normalisation.
