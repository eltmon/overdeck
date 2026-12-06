# t3code Built-in Browser ("Preview") — Complete Feature Catalog

Source: `/home/eltmon/Projects/t3code` at `f3e735b5cf` (vendored `.repos/` ignored).
Purpose: a spec another team can use to rebuild every user-facing and agent-facing feature of t3code's in-app browser.

Confidence tags:
- Untagged statements were read in source.
- **[docs]** comes only from `docs/user/*.md`.
- **[inferred]** is a reasonable reading of names, constants, or comments whose full flow was not traced.

---

## 0. Architecture: runtimes, rendering, and who can automate what

### Two `runtime` values on a session

1. **`runtime: "server"` (the default whenever the environment supports the server browser).**
   - The t3 **server** owns the tab in `ServerBrowser.ts`, with Playwright as the engine. It is the only tab type agents can automate. The broker's only registered automation host is `ServerBrowser`, which has `clientId "server-browser"`, is `preferred`, and supports all operations.
   - Where it renders:
     - **Natively in the desktop app's `<webview>`:** when the server is the desktop's own local backend (the desktop passes `desktopBrowserFd` and `desktopBrowserControlFd` to the backend it spawns, which makes `DesktopBrowserChannel.available` true) and the tab is not `headless`. The desktop renderer then shows it as a real webview (`rendersServerTabNatively`: Electron, `runtime === "server"`, `!headless`, environment is the primary one). The desktop creates the tab with `createTab(tabId, {serverTab:{threadId,tabId}})` and attaches its debugger to `DesktopBrowserHost`. The server waits up to 10 s for `attached`, then Playwright connects over the CDP relay (`connectDesktopPage` → `chromium.connectOverCDP`). **The agent and the desktop user drive the same visible page.**
     - **Otherwise in headless `chrome-headless-shell` on the host:** web, mobile, remote environments, or a desktop that never attached. The session is marked `headless: true` and "stays headless until it closes" [verified comment; the exact fallback trigger is inferred]. Every client sees it as a JPEG screencast over WebSocket `/api/preview-stream`, and can take control.
2. **`runtime: "desktop"` or undefined: a client-local desktop tab.**
   - Rendered only by that desktop app's `<webview>`. The server just records its snapshot (`preview.reportStatus`). **Agents cannot automate it.** `t3_preview_list` tells the agent never to pass such a `tabId` to `preview_*` tools and to tell the user the tab lives on their local desktop.
   - Used when the environment has no server browser, and for a **remote** environment whose localhost this desktop loads itself through the **preview tunnel** (`previewRuntimeFor` returns undefined for a non-primary environment when `desktopLoadsLoopback`).
   - `alternatePreviewRuntime` lets the user flip a remote tab between the server (streamed from the environment, agent-drivable) and the desktop (tunnelled locally, annotatable). The menu labels are "Open on this computer" and "Open in <env>'s browser" [inferred mapping].

**Consequences for reimplementation:**
- Annotation, element picking, user screenshots, user recording, find in page, and DevTools need a native desktop webview: a server tab rendered natively for the local environment, or a desktop or tunnel tab.
- Agent tools need a server-runtime tab, whether native or headless.

Code map:
- Contracts: `packages/contracts/src/{preview,previewAutomation,previewCapture,desktopBrowser,browserImport,browserProfile,ipc,composerContext,settings,managedPolicy}.ts`
- Desktop main: `apps/desktop/src/preview/**`, `apps/desktop/src/ipc/methods/preview.ts`, `apps/desktop/src/window/DesktopWindow.ts` (`will-attach-webview`, context menu)
- Guest preloads: `apps/desktop/src/preview-pick-preload.ts` (loads `preview/PickPreload.ts` and `PageWorldBridge.ts`), `apps/desktop/src/preview-pip-preload.ts`
- Server: `apps/server/src/preview/**`, `apps/server/src/mcp/PreviewAutomationBroker.ts`, `apps/server/src/mcp/toolkits/preview{,Controls}/**`, `apps/server/src/mcp/McpHttpServer.ts` (`preview_snapshot` registration), `apps/server/src/cli/browser.ts`
- Web renderer: `apps/web/src/components/preview/**`, `apps/web/src/browser/**`, `apps/web/src/{previewStateStore,previewMiniPlayerStore,browserHistoryStore,browserFaviconStore}.ts`, `apps/web/src/lib/previewAnnotation.ts`, `apps/web/src/lib/composerContextRecords.ts`
- Shared: `packages/client-runtime/src/preview/serverBrowserStream.ts`, `packages/shared/src/{preview,previewViewport,composerContextReferences}.ts`
- Mobile: `apps/mobile/src/features/browser/**`, `apps/mobile/modules/t3-preview-tunnel/**` (Expo module, iOS Swift and Android Kotlin)
- Native helper: `native/browser-secret/main.c`. Build scripts: `apps/desktop/scripts/build-browser-secret.mjs`, `apps/desktop/scripts/build-preview-annotation-css.mjs`
- Docs: `docs/user/browser.md`, `browser-import.md`, `default-browser.md`, `remote-access.md` ("Browser on a remote environment", "Browser host setup"), `keybindings.md`, `composer.md`, `cli.md`, `managed-policy.md`

---

## A. Core browsing

### T3-1 Browser panel with per-thread tabs
- **What:** Each thread has a right-panel **Browser** surface with multiple tabs. Tabs belong to the thread and are shared by every client that views it. A tab can float over the chat (T3-28), pop out (T3-27), or move between the panel and the float.
  - **Reopen [docs]:** `mod+shift+t` reopens the last closed panel tab; a browser tab comes back as a fresh session.
  - **Close [docs]:** `mod+w` closes the active or selected right-panel tabs on desktop.
- **How:**
  - **Session state:** server `preview/Manager.ts` publishes `opened`, `navigated`, `resized`, `failed`, and `closed` events, each with a monotonic `revision` and a `serverEpoch` so clients can reset safely.
  - **RPCs:** `preview.open/list/close/resize/adjust/reportStatus/reportProfiles/clearProfile/stopLocalServer`.
  - **Snapshot fields:** `navStatus` (Idle/Loading/Success/LoadFailed), `canGoBack/Forward`, `viewport`, `colorScheme`, `zoomFactor`, `profileId` (fixed at open), `runtime`, `headless`, `automationOwner`, `reveal`, `revealRequest{id,force}`, `updatedAt`.
  - **Tab IDs:** ≤128 characters. Server tab IDs get an `_<serverEpoch>` suffix so persisted client surfaces never bind to a different tab after a restart.
  - **Web state:** `previewStateStore.ts`.
  - **Desktop rendering:** `ElectronBrowserHost.tsx` renders every native session as a `<webview>` in a fixed, non-display DOM order, because Electron destroys a guest whose webview moves. `BrowserSurfaceSlot.tsx` positions that fixed layer over the panel slot (with `aria-owns`).
- **Files:** `packages/contracts/src/preview.ts`, `apps/server/src/preview/Manager.ts`, `apps/web/src/browser/ElectronBrowserHost.tsx`
- **Platforms:** All. Native rendering on desktop; streamed elsewhere.

### T3-2 Address bar, navigation, and search
- **What:**
  - URL or search box ("Search or enter URL"), back, forward, refresh, stop, and hard reload (in the ⋮ menu).
  - `mod+L` (`preview.focusUrl`, when `previewFocus`) focuses the URL. `preview.refresh` reloads. `preview.toggle` opens or closes the panel.
  - Non-URL input is searched with the configured engine: duckduckgo (default), google, bing, brave, kagi, ecosia, or a custom template containing `%s`.
  - A schemeless host becomes http for loopback and https otherwise.
  - URLs are ≤2048 characters. Titles are ≤512 (cut so a surrogate pair or a flag emoji is never split).
- **How:**
  - **Desktop main:** `navigate/goBack/goForward/refresh/stopLoading/hardReload` on `webContents`. In the guest, `Cmd/Ctrl+R` reloads the tab, not the app.
  - **Streamed tabs:** inputs `navigate`, `history ±1`, `reload{ignoreCache}`, `stopLoading`.
- **Files:** `apps/web/src/components/preview/PreviewChromeRow.tsx`, `apps/desktop/src/preview/Manager.ts`, `packages/shared/src/preview.ts`
- **Platforms:** All. Mobile uses `BrowserBar.tsx`, a Safari-like bar that collapses on scroll.

### T3-3 Empty state: local servers and recent URLs
- **What:** A blank tab lists discovered dev servers (`PreviewLocalServerCard`) and recent URLs (`PreviewRecentUrlCard`).
- **Files:** `apps/web/src/components/preview/PreviewEmptyState.tsx`, `previewEmptyStateLogic.ts`, `useDiscoveredLocalServers.ts`

### T3-4 Local dev-server discovery and Stop server
- **What:**
  - The host lists loopback and wildcard TCP listeners opened by the thread's terminals and agents as `http://localhost:<port>`, with process name, PID, owning terminal, and owning agent thread.
  - Shown in the thread **Servers** list, the browser empty state, and the command palette.
  - A script's **Preview URL** overrides the URL for HTTPS or a subpath [docs].
  - **Stop:** signals the server's process group. It refuses (`shared-group`) when the group includes T3, an agent CLI, or a terminal shell. Other errors: `not-found`, `unsupported`, `signal-failed`.
  - Disable discovery with `T3CODE_PORT_DISCOVERY=0` [docs].
- **How:** Linux reads `/proc/net/tcp*` and maps inodes to PIDs. macOS uses `lsof -F pcn`. Windows uses its own listener probe.
- **Files:** `apps/server/src/preview/PortScanner.ts`, `packages/contracts/src/preview.ts` (`DiscoveredLocalServer`, `PreviewStopLocalServerError`), `apps/web/src/components/preview/openDiscoveredPort.ts`
- **Platforms:** Server side on Linux, macOS, and Windows.

### T3-5 Opening the browser from elsewhere
- **Terminal links:** `openTerminalLinkInPreview.ts`.
- **Project files:** `.html`, `.htm`, and `.pdf` open in a tab through an asset URL (`openFileInPreview.ts`, `isBrowserPreviewFile`).
- **Chat links:** the **Open links in** setting (`browserLinkTarget`: `system` (default) or `app`) (`useOpenLink.ts`, `browserLinkTarget.ts`).
- **External browser:** **Open in system browser**, **Open on this computer**, and **Open in <env>'s browser** resolve a URL the external browser can reach. Another machine's loopback needs a desktop port forward or the environment's private address, or the open is refused (`useOpenInSystemBrowser.ts`, `browserTargetResolver.ts`).
- **macOS default browser [docs]:** a link opens as a new tab in the active thread's open browser panel, or in a new no-project thread with the browser maximized. Pull-request links and `app.t3.codes` prompt links are routed elsewhere. See `docs/user/default-browser.md`.
- **Agent-opened tabs:** see T3-28 and T3-35.

### T3-6 Find in page
- **What:** `mod+F` (`preview.find`) shows a find bar with previous, next, a match count, and close.
  - It is a "page-first" shortcut: if the page handles `mod+F` itself, the page keeps it, and Find is still in the ⋮ menu.
  - Not available on web or streamed tabs [docs: keybindings.md].
- **How:** `webContents.findInPage` / `stopFindInPage`. Every partial `found-in-page` update is forwarded.
- **Files:** `apps/web/src/components/preview/PreviewFindBar.tsx`, `apps/desktop/src/preview/Manager.ts`

### T3-7 Zoom, appearance, and audio
- **Zoom:** 17 fixed steps from 0.25 to 5.0 (the same steps as Chromium). Zoom in, out, and reset (⋮ menu and `preview.zoomIn/zoomOut/resetZoom`). Configurable default. The webview uses `zoomMode: "isolated"` so each tab keeps its own zoom across navigations.
- **Appearance:** `prefers-color-scheme` set to `system`, `light`, or `dark` per tab, with a configurable default. Desktop uses CDP `Emulation.setEmulatedMedia`. Streamed tabs use `preview.adjust`, which needs no control. Agents use `preview_set_appearance`. Zoom and scheme are passed at tab creation to avoid a first-frame flash.
- **Audio:** per-tab mute (`setAudioMuted`) plus an `audible` indicator (desktop).
- **Files:** `apps/desktop/src/preview/Manager.ts` (`applyColorScheme`, `nextZoomLevel`), `apps/web/src/components/preview/PreviewMoreMenu.tsx`, `apps/desktop/src/window/DesktopWindow.ts`

### T3-8 Device toolbar and viewport emulation
- **What:** Viewport modes are `fill` (default), `freeform` (W×H, each 240–3840 px, area ≤3840×2160), and `preset` with portrait or landscape.
  - **17 presets:** iPhone SE, iPhone XR, iPhone 12 Pro, iPhone 14 Pro Max, Pixel 7, Galaxy S8+, Galaxy S20 Ultra, Galaxy A51/71, Galaxy Z Fold 5, iPad mini, iPad Air, iPad Pro, Surface Pro 7, Surface Duo, Asus Zenbook Fold, Nest Hub, Nest Hub Max.
  - **Toolbar:** width and height fields, aspect lock, rotate, drag handles.
  - Only the CSS size changes; the UA is not changed. Configurable default.
- **Files:** `apps/web/src/browser/BrowserDeviceToolbar.tsx`, `useBrowserViewportResize.ts`, `packages/shared/src/previewViewport.ts`

### T3-9 ⋮ More menu and the page context menu
- **⋮ menu** (`PreviewMoreMenu.tsx`): Find on page, Hard reload, **Open DevTools** (desktop; it takes the single debugger, so the server is told `detached` and automation stops while DevTools is open), Open or close a separate preview window, move tab (panel or float), Show or hide the device toolbar, Appearance, Zoom (− / % / + / reset), "Profile: <name>", **Clear cookies**, **Clear cache**.
- **Right-click in a desktop guest** (`DesktopWindow.ts`): Reload, spelling suggestions or "No suggestions", Copy Link, Copy Email Address, Copy Image, Cut, Copy, Paste, Select All.

### T3-10 Popups, new tabs, and OAuth (desktop native)
- **New tabs:** `target=_blank` and middle-click open a new panel tab. It opens in the background on `background-tab`, or when the agent led the page in the last 5 s and the guest has no focused frame.
- **Popups:** `window.open` with `new-window` creates a real sandboxed, context-isolated popup `BrowserWindow` so OAuth openers survive. Nested popups are denied.
- **Denied in place:** `about:`, `chrome:`, `data:`, `devtools:`, `file:`, `filesystem:`, `javascript:`, `view-source:`.
- **App schemes:** non-http(s) schemes navigate in place and go through the session's **openExternal** confirmation prompt.
- **Form POSTs:** reloaded in place with their body.
- **Headless:** `page.on("popup")` → `adoptPopup` turns popups into tabs (with `openerTabId`).
- **Files:** `apps/desktop/src/preview/Manager.ts` (`previewWindowOpenAction`), `apps/desktop/src/preview/BrowserSession.ts`, `apps/server/src/preview/ServerBrowser.ts`

### T3-11 Downloads
- **Desktop, human-started:** if no agent input arrived in the last 5 s, the file is copied to `~/Downloads` with `name (n).ext` de-duplication and revealed in the file manager.
- **Desktop, agent-started:** saved to the directory Playwright sets through `Browser.setDownloadBehavior`. The relay maps it to `Page.setDownloadBehavior` and re-emits `Page.download*` events as `Browser.download*`.
- **Headless:** ≤20 downloads per tab, ≤1 GiB each, listed in `preview_status.downloads`. Viewers get an authenticated `/download?threadId&tabId&id` URL (mobile shows a "Downloaded <file>" share sheet).
- **Files:** `apps/desktop/src/preview/Manager.ts` (`placeServerDownloads`, `copyToDownloads`), `apps/desktop/src/preview/DesktopBrowserHost.ts`, `apps/server/src/preview/ServerBrowser.ts`

### T3-12 Dialogs, HTTP auth, file chooser, and `<select>` (server tabs)
- **JS dialogs:** alert, confirm, prompt, and beforeunload are held and surfaced to viewers (Accept or Dismiss, plus prompt text) and to agents (`preview_status.dialog` → `preview_dialog`). An agent action returns as soon as a dialog opens.
- **HTTP auth:** `Fetch.authRequired` shows a username and password form **to humans only**. An agent can only dismiss it by `authChallengeId`.
- **File chooser:** offered to the controlling viewer ("The page asks for a file/files" → native picker → multipart POST to `uploadUrl`; an empty form cancels). Agents answer with `preview_act upload` and absolute `paths`.
- **Native `<select>`:** its popup is outside the page, so the screencast cannot show it. A press is guarded, and the viewer gets a `selectMenu` (options plus box) and answers with an index (≤10 000 options, labels ≤150 characters).
- **Files:** `apps/server/src/preview/ServerBrowser.ts`, `packages/client-runtime/src/preview/serverBrowserStream.ts`, `apps/mobile/src/features/browser/PreviewStreamWebView.tsx`
- **Platforms:** All clients. On a desktop-native tab, Chromium shows its own UI for these.

### T3-13 Shortcut forwarding, editing keys, and mouse thumb buttons (desktop)
- **App shortcuts:** they keep working while the guest has focus. `before-input-event` matches the user's keybindings and sends `MENU_ACTION_CHANNEL` to the host. For focus-moving commands it first refocuses the host.
- **Page-first commands** (`preview.find`, `zoomIn`, `zoomOut`, `resetZoom`) are forwarded only if the page did not `preventDefault`. The preload reports them on `preview:page-unhandled-shortcut` after a 0 ms task.
- **Editing keys:** select-all, copy, cut, paste, paste-and-match-style, undo, and redo stay with the page (`isPreviewEditingShortcut`, per platform).
- **Thumb buttons:** back and forward drive the guest's history, not the app's, and are replayed to the page (`preview:thumb-press`).
- **Linux:** middle-click PRIMARY paste is suppressed when the OS disables it (`--t3code-preview-primary-paste-disabled`).
- **Files:** `apps/desktop/src/preview/Manager.ts`, `apps/desktop/src/preview/PickPreload.ts`, `apps/desktop/src/preview-pick-preload.ts`

### T3-14 Favicons
- **What:** a favicon per page for tabs and history, stored per origin and project.
- **How:** constants are verified; the flow is [inferred]. `page-favicon-updated` supplies candidates (≤8). Each is fetched (≤100 KB, ≤1 Mpx source) and rasterized to PNG in an isolated world (id 1001) with a 5 s capture timeout and a 1 s raster timeout. The result is published as `DesktopPreviewTabState.favicon{dataUrl ≤8192 characters, pageUrl, capturedAt}`. The web `browserFaviconStore.ts` keeps one per origin and per project and holds captures until the thread's project is known.
- **Files:** `apps/desktop/src/preview/FaviconCapture.ts`, `apps/web/src/browserFaviconStore.ts`, `apps/web/src/components/preview/PreviewFaviconIcon.tsx`

### T3-15 Browser history
- **What:** per-project visit history for address-bar suggestions and recent cards.
- **How:** IndexedDB with a localStorage fallback, then memory. Synced across windows with BroadcastChannel. Migrates legacy localStorage.
- **File:** `apps/web/src/browserHistoryStore.ts`

### T3-16 Load errors, unreachable servers, and crashes
- **Load failures:** `LoadFailed{code, description, download?}` shows `PreviewUnreachable.tsx`.
- **Tunnel refusals:** distinguished by `x-t3-tunnel-port-refused` (nothing listening) and `x-t3-tunnel-disabled`.
- **Early failures:** the desktop reports a first-load failure to the server (`loadFailed` event), because the load can start before the server connects.
- **Crashes:** headless tabs remember a renderer crash and reload the crashed URL.
- **Files:** `apps/web/src/components/preview/PreviewUnreachable.tsx`, `errorCodeMessages.ts`, `apps/server/src/preview/PreviewTunnel.ts`

### T3-17 PDFs
- **Desktop:** Chromium's PDF viewer. Annotation adds a transparent input layer and starts on the Region tool.
- **Headless shell:** it cannot render PDFs. `PdfDocumentNavigation.ts` intercepts PDF responses (`Fetch.requestPaused`) and commits a stub document so Back and Forward work. The client renders the PDF itself (mobile `PdfPreview`). PDFs cannot appear in the server's PiP video.
- **File:** `apps/server/src/preview/PdfDocumentNavigation.ts`

---

## B. Annotation and element picking (desktop native webview only)

### T3-18 Annotation overlay ("Annotate preview")
- **Entry and lifecycle:**
  - Toolbar button: "Annotate elements, regions, and drawings". The renderer calls `bridge.pickElement(tabId, voice?)` over IPC to main `Manager.pickElement`.
  - Main cancels any earlier pick atomically, focuses the guest, and sends `preview:start-pick(theme, sendEnabled, voiceConfig)`.
  - The call resolves to `PreviewAnnotationSubmissionResult | null`. A main-frame navigation or a destroyed guest resolves `null`. Remote CDP input is refused while the user annotates ("This page is being annotated in the desktop app…").
- **Overlay construction** (in the guest, `PickPreload.ts`, isolated world):
  - A `popover="manual"` host `<div data-t3code-annotation-ui>` with a **closed** shadow root, `position:fixed; inset:0; z-index:2147483646`.
  - CSS comes from an adopted constructed stylesheet, which is exempt from the page's CSP `style-src`. A document-level adopted sheet forces `cursor: crosshair` on the page.
  - **Top layer:** the overlay re-parents into the top-most open modal `<dialog>` and calls `showPopover()` again on every page toggle event and on detach (MutationObserver), so it stays above page top-layer content and outside `inert`.
  - **Event isolation:** `pointerdown`, `focusin`, `focusout`, `wheel`, `touchstart`, and `touchmove` stop at the host, so Radix and react-remove-scroll dialogs do not react. Keys typed in the overlay are stopped before page capture listeners, which are registered later.
- **Tools** (floating toolbar, top center):
  - **Select (V):** hover outline, click to select, Shift-click toggles additively. Hit-testing descends into **open** shadow roots (`PickTarget.ts`).
  - **Region (R):** marquee drag. Elements whose center is inside are selected: leaf nodes, buttons, links, or `role=button`, smallest first, at most 20. If none qualify, a **region** rectangle (≥3×3) is recorded.
  - **Draw (D):** freehand SVG strokes in the theme primary color, width 4, quadratic-smoothed. A new `<path>` starts every 100 segments (`AnnotationStroke.ts`).
  - **Erase (E):** click removes the top element, region, or stroke under the pointer.
- **Selection labels:** each selected element shows a `tag#id.cls1.cls2` label and an outline clipped by overflow ancestors, kept in place on scroll and resize.
- **Keyboard model** (`AnnotationKeyboard.ts`, trusted events only):
  - **Esc** cancels.
  - **V, R, D, E** switch tools (ignored while an overlay field has focus).
  - In the comment box, **Enter** = **Attach** and **Cmd/Ctrl+Enter** = **Send** (only when sending is enabled).
  - **Shift+Enter** inserts a newline. IME composition is ignored.
- **Editor popover:** textarea "Describe the change…" plus **Attach** ("Attach annotation and screenshot (Enter). Send with Cmd/Ctrl+Enter."). It is placed beside the targets' union on the side that overflows least, and can be dragged when expanded.
- **Teardown:** restores every inline style it changed and removes all listeners.
- **Files:** `apps/desktop/src/preview/PickPreload.ts`, `apps/desktop/src/preview/Manager.ts` (`pickElement`), `apps/desktop/src/preview/{PickTarget,AnnotationStroke,AnnotationKeyboard,AnnotationIds,GuestProtocol}.ts`
- **Platforms:** Desktop app only, on a native webview (local server tab, or a desktop or tunnel tab). Not on headless streamed tabs, web, or mobile (`onPickElement` is passed only when `!isServerTab`). "Page didn't load. Pick is unavailable until the page renders."

### T3-19 Live style-tweak panel ("Expand annotation editor")
- **What:** Expanding the editor with elements selected shows controls that apply live inline `!important` styles to every selected element. Each change is recorded as `styleChange{targetId, selector (filled in after context capture), property, previousValue (computed style), value}`.
- **Controls:**
  - Font family (inherit, system-ui, sans-serif, serif, monospace), font size (px), font weight (300–900), line height.
  - Text color and background color (color picker plus text input), opacity slider.
  - Border radius, border color, border width (also sets `border-style: solid`).
  - Width and height with aspect lock; padding, margin, and gap.
  - Seeded from the first selected element's computed style.
- **File:** `apps/desktop/src/preview/PickPreload.ts` (`setStyleForSelected`, `syncStyleControls`)

### T3-20 Element context capture (selector, HTML, styles, React component and source)
- **How:**
  - The guest preload runs in an isolated world. React fibers and `navigator.credentials` exist only in the page's main world, so `PageWorldBridge.ts` installs `installPageWorld` there through `contextBridge.executeInMainWorld` before any page script runs.
  - That function bundles **`react-grab/primitives` `getElementContext(element)`**. The Rolldown plugin `pageWorldFunction` in `apps/desktop/vite.config.ts` inlines it as an IIFE.
  - It returns `selector`, `htmlPreview`, `componentName`, `styles`, and `stack[]` frames `{functionName, fileName, lineNumber, columnNumber}`. `source` is `stack[0]`.
  - All of it is page-controlled data, so each field is type-checked.
  - The lookup times out at 5 s. On timeout or error the fallback is the first 500 characters of `outerHTML` (surrogate-safe), with null selector and component and empty styles.
- **`PickedElementPayload`:**
  ```ts
  { pageUrl: string; pageTitle: string|null; tagName: string; selector: string|null;
    htmlPreview: string; componentName: string|null;
    source: {functionName,fileName,lineNumber,columnNumber /* each |null */} | null;
    stack: Array<same frame>; styles: string; pickedAt: string /* ISO */ }
  ```
- **`PreviewAnnotationPayload`:**
  ```ts
  { id; pageUrl; pageTitle|null; comment;
    elements: Array<{ id; element: PickedElementPayload; rect:{x,y,width,height} /* CSS px, viewport */ }>;
    regions:  Array<{ id; rect }>;
    strokes:  Array<{ id; color; width; points:{x,y}[]; bounds: rect }>;
    styleChanges: Array<{ targetId; selector|null; property; previousValue; value }>;
    screenshot: { dataUrl /* PNG */; width; height; cropRect } | null;   // set by main
    createdAt }
  ```
  IDs are `<prefix>_<per-page-load nonce>_<seq>` (`AnnotationIds.ts`). Main validates the shape (`PickedElementPayload.ts`) before trusting it.
- **Files:** `apps/desktop/src/preview/PageWorld.ts`, `apps/desktop/src/preview/PageWorldBridge.ts`, `packages/contracts/src/ipc.ts` (≈L792–971)

### T3-21 Screenshot crop (drawings are baked into the image)
- **How:**
  - On submit, the guest hides **only** the editor, toolbar, and hover outline. Selection outlines and labels, region boxes, and **SVG strokes stay on screen**.
  - It sends `preview:element-picked(annotation, unionRect padded by 20px, submission, devicePixelRatio)`.
  - Main runs `capturePageWithRetry` (3 attempts, 1 s each), then `cropAnnotationScreenshot`, which scales CSS px by DPR (zoom included) and clamps to the viewport. **So the agent sees the user's drawings and boxes as pixels in the screenshot** [inferred from what is hidden versus kept].
  - If no target is inside the captured viewport, the result is `null` rather than an unrelated strip.
  - A failed capture still delivers the annotation with `screenshotFailed: true` (toast: "The annotation was kept without the screenshot.").
  - Main then sends `preview:annotation-captured`, and the overlay tears down.
- **Files:** `apps/desktop/src/preview/Manager.ts` (`cropAnnotationScreenshot`, `normalizeCaptureRect`), `apps/web/src/lib/previewAnnotation.ts`

### T3-22 Attach vs Send, and how it reaches the agent
- **Attach:** `PreviewView.tsx` calls `composerDraftStore.addPreviewAnnotation(threadRef, annotation)`, plus a `ComposerImageAttachment` when a screenshot exists. The PNG is decoded from the data URL locally, because fetching a `data:` URL would violate the desktop's `connect-src`. The composer shows inline **context chips**.
- **Send:** allowed only after `setAnnotationSendEnabled(tabId, true)`, meaning the chat can send right now. It attaches and then calls `onSendAnnotation(annotation, image)` to submit the turn.
- **Serialization:**
  - The draft becomes a `PreviewAnnotationContextRecord` with: `annotationId`, `pageUrl`, `pageTitle`, `comment`, `targetSummary` ("N selected element(s), N marked region(s), N drawing(s)"), `styleChanges[]` as `"prop: old → new"` (or `(unset) → new`), `elements[]` (≤50 ElementContextDetails), `elementIds`, `regionCount`, `strokeCount`, `styleChangeDetails`, `screenshotContextId`.
  - **Stroke points and region or element rectangles are NOT sent as text.** The agent gets counts plus the cropped screenshot.
- **Prompt text** (`projectComposerContextForProvider`):
  - The chip becomes an inline marker `[Preview annotation: <label>; ref=<contextId>]`.
  - The message ends with:
    ```
    <t3_context version="1">
    <context kind="preview-annotation" id="<contextId>">
    page: <title or url>
    url: <pageUrl>
    comment: <comment>
    targets: 2 selected elements, 1 drawing
    requested visual changes:
    - color: rgb(0, 0, 0) → #ff0000
    screenshot: ref=<image context id>
    element 1:
      url: …
      tag: button
      title: …
      selector: …
      component: SubmitButton
      source: src/Form.tsx:42:7
      html:
        <button …>
      styles:
        …
    </context>
    <context kind="image" id="…">
    name / mimeType / sizeBytes / attachmentId
    </context>
    </t3_context>
    ```
  - A missing record renders as `<context kind=… id=… unavailable="true"/>`. Envelope tags inside a payload are escaped to `&lt;`.
- **Element-only chips:** `kind: "element"` (`ElementContextRecord`) uses the same `formatElementDetails`.
- **Files:** `apps/web/src/components/preview/PreviewView.tsx` (≈L766–864), `apps/web/src/lib/composerContextRecords.ts` (`previewAnnotationContextRecord`), `packages/shared/src/composerContextReferences.ts` (`formatEnvelopeEntry`, `formatElementDetails`)

### T3-23 Voice dictation in the annotation editor
- **What:** a mic button plus the user's `composer.dictation` chord, with a waveform, elapsed time, Cancel, Finish, and "Skip transcript cleanup" during post-processing. Submitting while recording stops the recording and submits once the text arrives.
- **How:** the guest only draws controls and forwards **trusted** gestures and keys (`preview:annotation-voice-event`). Main forwards them to the renderer, which owns mic consent, recording, and transcription (`PreviewAnnotationSpeech.tsx`). The renderer mirrors `DesktopPreviewAnnotationVoiceState` back (phase idle, preparing, recording, transcribing, post-processing, or error; level; draft text and cursor; `freezesEditor`; `blocksSubmission`). Each session is bound to a `sessionId`.
- **Files:** `apps/web/src/components/preview/PreviewAnnotationSpeech.tsx`, `apps/desktop/src/preview/PickPreload.ts`, `packages/contracts/src/ipc.ts`

### T3-24 Annotation theming and CSS build
- **Theme:** 16 `--t3-*` variables come from `DesktopPreviewAnnotationTheme` (`setAnnotationTheme`), with a light default in main.
- **CSS build:** `build-preview-annotation-css.mjs` compiles `Annotation.css` with Tailwind v4 against the class tokens found in `PickPreload.ts`, unwraps the `@property` fallbacks (shadow roots cannot register them), and emits the string module `AnnotationStyles.generated.ts`.
- **Files:** `apps/desktop/src/preview/Annotation.css`, `apps/desktop/scripts/build-preview-annotation-css.mjs`, `apps/web/src/browser/annotationTheme.ts`

---

## C. Captures, recording, and floating views

### T3-25 Screenshot (user, desktop native only)
- **What:** toolbar "Capture screenshot". **Shift-click records instead** ("Screenshot · Shift-click to record").
- **How:**
  - `captureStillImage`: a frame-capture lease, then a CDP paint probe (two `requestAnimationFrame`s in an isolated world, using only an existing debugger session), a warm-up `capturePage`, and the final `capturePage`.
  - Saved as PNG to `browserArtifactsDir` as `browser-screenshot-<site>-<ts>-<uuid8>.png`.
  - Toast "Screenshot saved" offers **Attach to chat** (checks the composer's size limits), **Copy path**, and reveal in folder.
  - Errors map to `PreviewCaptureFailure`: renderer-unavailable, capture-unavailable (locked screen, display off, or minimized window), capture-timeout, recording-conflict, capture-failed.
- **Files:** `apps/desktop/src/preview/Manager.ts`, `apps/desktop/src/preview/captureErrors.ts`, `packages/contracts/src/previewCapture.ts`
- **Note:** agents capture any automatable tab with `preview_snapshot` (T3-31).

### T3-26 Screen recording
- **User recording (desktop native tabs only; the Capture/Record button is not offered on headless streamed tabs):**
  - Saves an mp4 or webm artifact with the same toast actions as screenshots. One tab records at a time. Frame rate 30 or 60. Optional key-press and mouse-press overlays.
  - Flow:
    1. Main `startRecording` arms that tab for 10 s.
    2. `session.setDisplayMediaRequestHandler` grants **only** the armed request from the host frame, with `{video: guest.mainFrame}`. Pages can never capture by themselves.
    3. Main calls `window.__t3DesktopPreviewRecordingCapture(tabId)` in the renderer.
    4. The renderer calls `getDisplayMedia`, composites onto a canvas (`recordingCompositor.ts`) with cursor, click, and key decorations from `DesktopPreviewRecordingInput` events, and runs `MediaRecorder` with the first supported of avc1 mp4 or vp9/vp8 webm, at about 0.05 bits per pixel per frame.
    5. The bytes are saved through `recording.save`.
  - **In-guest cursor** (`RecordingCursor.ts`): a synthetic cursor (native cursor hidden) and a separate **agent cursor**, both as top-layer popovers. Key labels use ⌘⌥⇧⌃ glyphs. **Key overlays are suppressed when focus is in a password field, an iframe, or a custom element** (`recordingKeysAreSensitive`).
- **Agent recording (all automatable tabs):** `preview_recording_start` / `_stop`. On headless tabs the server feeds CDP screencast JPEGs (q90) into an offscreen "encoder page" running `MediaRecorder` (`recordingEncoderScript`). Limit 50 MiB; stop deadline 120 s.
- **Files:** `apps/desktop/src/preview/Manager.ts` (`startRecording`, `armPendingRecording`, `installDisplayMediaRequestHandler`), `apps/web/src/browser/browserRecording.ts`, `apps/web/src/browser/recordingCompositor.ts`, `apps/desktop/src/preview/RecordingCursor.ts`, `apps/desktop/src/preview/RecordingInput.ts`, `apps/server/src/preview/ServerBrowserPage.ts` (`recordingEncoderScript`)

### T3-27 Picture-in-picture and separate window
- **Desktop native tab** ("Open separate preview window"):
  - An always-on-top `BrowserWindow`, 480×320 (minimum 240×160). On macOS it is `type:"panel"`, visible on all workspaces and over fullscreen. It skips the taskbar and loads a data-URL page plus `preview-pip-preload.ts`.
  - Main captures `capturePage` at about 12 fps, skips unchanged frames by a CRC32 fingerprint, and sends JPEG q80 base64 frames over IPC. The window follows the page's aspect ratio.
  - **View-only:** the preload exposes only `onFrame`.
- **Streamed tab** ("Pop into separate window", web and desktop): canvas → `captureStream()` → `<video>` → `requestPictureInPicture()`. It must start inside a user gesture, owns its stream outside React, and survives panel unmounts.
- **Mobile:** the same canvas-to-video PiP inside the stream WebView (`togglePictureInPicture`).
- **Files:** `apps/desktop/src/preview/Manager.ts` (`openPictureInPicture`, `capturePreviewFrame`), `apps/desktop/src/preview-pip-preload.ts`, `apps/web/src/browser/serverPictureInPicture.ts` (+ `apps/mobile/src/features/browser/preview-stream.browser.ts`)

### T3-28 Floating mini player over chat
- **What:** a draggable, resizable floating browser over the chat ("Floating browser preview"). Agent-opened tabs float by default, and closing the right panel floats its active browser tab. Actions: "Open preview in right panel", "Close floating preview", "Pop into separate window". The same player hosts device (simulator) streams. Controlled by **Auto-show floating preview** (`browserAutoShowFloatingPreview`).
- **Files:** `apps/web/src/components/preview/ThreadPreviewMiniPlayer.tsx`, `previewMiniPlayerLayout.ts`, `previewMiniPlayerGesture.ts`, `apps/web/src/previewMiniPlayerStore.ts`, `agentOpenedPreviews.ts`. Mobile: `apps/mobile/src/features/browser/ThreadBrowserFloat.tsx`.

### T3-29 Capture artifact storage
- Screenshots and recordings live in `browserArtifactsDir`. `readArtifact` refuses paths outside it and enforces `maxBytes`. Retention is `browserArtifactsAfterDays` (Settings → Storage, kind `browser-artifacts`). A desktop recording made by an agent is transferred to the agent's environment and must be ≤50 MiB; older desktops get `PreviewAutomationRecordingDesktopUpdateRequiredError`.

---

## D. Agent-facing browser control

### T3-30 MCP `preview_*` toolkit
Built into the t3 server's MCP server and hidden from outside MCP clients (`hiddenFromOutsideClients`). Every page tool takes an optional `tabId`, which defaults to the caller's current or assigned tab. Only **server-runtime** tabs can be targeted.

| Tool | Purpose / key params |
|---|---|
| `preview_status` | `available`, `visible` (a client shows it), `tabId`, `url`, `title`, `loading`, `loadError`, `control{owner: agent\|human\|unclaimed, ownedByCaller, generation}`, `dialog{type, message, defaultValue, authChallengeId?}`, `viewportSetting`, `viewport`, `fileChooser{multiple, accept}`, `downloads[]`, `tabs[]` (with `openerTabId`, `owner`, `visible`, `profileId`), `profiles[]`, `defaultProfileId` |
| `preview_open` | `url`, or `target:{kind:'environment-port', port, protocol?, path?}`. `open` (show; default true; `show` is an alias), `reuseExistingTab` (default true; parallel subagents must pass false and keep their own `tabId`), `profileId` (id or name) |
| `preview_navigate` | Exactly one of `url` or `target`. `readiness` is `load` (default), `domContentLoaded`, or `none`. `timeoutMs` ≤60 000 (default 15 000) |
| `preview_snapshot` | See T3-31. `includeImage` (default false), `save` (writes a PNG and returns `screenshotPath` so the agent can embed `![alt](path)`). Description tells the agent to use it only on explicit browser requests |
| `preview_act` | `action` is one of: `click` (`button`, `clickCount` 1–3); `type` (`text`, `clear`); `hover`; `select` (`values` by value or label in a native select); `drag` (`source` → `target` locators); `upload` (`paths` ≤20; `[]` cancels; or a `locator` on an `input[type=file]`); `press` (`key` plus `modifiers` sent to the focused element); `scroll` (`deltaX`/`deltaY`, the page or a container locator). Targets: `locator` (`aria-ref=<ref>` or a Playwright role/text selector), `selector` (CSS), or `x`,`y` |
| `preview_evaluate` | JavaScript expression ≤64 000 characters, `awaitPromise` (default true). Returns `{value}` ≤64 KB. Requires your own tab or an unclaimed one with no human control |
| `preview_wait_for` | All of `locator`/`selector`, `text` (case-sensitive), and `urlIncludes` must match |
| `preview_resize` | `{mode:'fill'}`, `{mode:'freeform',width,height}`, or `{mode:'preset',preset,orientation}`. Returns the measured viewport |
| `preview_set_appearance` | `colorScheme`: dark, light, or system (system clears the override) |
| `preview_dialog` | `accept`, `promptText`. `authChallengeId` can only be used to dismiss |
| `preview_recording_start` / `_stop` | start returns `maxSizeBytes`. stop returns `{id, tabId, path, mimeType, sizeBytes, createdAt}` (≤50 MiB) |
| `t3_preview_list` | Paginated thread tabs (`cursor`, `limit` ≤50). Only `runtime:'server'` entries can be automated |
| `t3_preview_close` | Close a tab this thread owns |

- **Errors:** typed `PreviewAutomation*Error`s carry guidance for the agent, for example stale refs ("take a fresh snapshot"), `humanControl`, `tabRequired`, `dialogPending`, `tabLimit` ("Close one with t3_preview_close"), or "host may be starting; retry preview_status".
- **Broker:** `PreviewAutomationBroker.ts` routes each request to a registered host connection and pins a thread's interactions to one host. Hosts advertise `supportedOperations`. The protocol allows several hosts and a V1-only legacy client. In this tree only `ServerBrowser` registers.
- **Timeouts:** the first `open` may wait about 11 min while Chromium installs.
- **Files:** `apps/server/src/mcp/toolkits/preview/tools.ts`, `apps/server/src/mcp/toolkits/previewControls/tools.ts`, `packages/contracts/src/previewAutomation.ts` (+ `apps/server/src/mcp/PreviewAutomationBroker.ts`)

### T3-31 `preview_snapshot` internals
- **Returns:**
  - `url`, `title`, `loading`, `loadError`.
  - `visibleText`: `document.body.innerText`, ≤20 000 characters.
  - `accessibilityTree`: Playwright **`page.ariaSnapshot({mode:"ai", boxes:true})`**, ≤20 000 characters, with refs rewritten to `t3-<generation>-<nativeRef>`. Refs work inside iframes.
  - `consoleEntries[]{level, text, timestamp, source}` and `networkEntries[]{url, method, status, failed, errorText}`: ring buffers of 200.
  - `actionTimeline[]`: ≤50 entries; running, succeeded, failed, or interrupted.
  - `screenshot`: PNG downscaled to ≤1280 px wide from a 2× render. Optional `fullScreenshot`.
- **Ref lifetime:** refs die on navigation, a dialog, a new snapshot, or a control handoff.
- **Privacy:** password values are read before and after the tree is taken and **masked** in the tree and the text. `data:` payloads are redacted. If values changed mid-capture, the snapshot retries.
- **Timeouts:** errors list the pending stages: metrics, frames, page state, screenshot, accessibility tree.
- **File:** `apps/server/src/preview/ServerBrowserPage.ts` (`capture`, plus action implementations `click`, `type`, `hover`, `select`, `drag`, `setInputFiles`, `press`, `scroll`, `evaluate`, `waitFor`)

### T3-32 Control and ownership ("Take control")
- **Owners:** each server tab has one owner: `agent` (a specific agent session), `human` (a viewer), or `unclaimed`. Agents act on their own tabs, or on unclaimed tabs that no human controls.
  - `status`, `snapshot`, and `waitFor` are read operations allowed during human control. `evaluate` and input need control.
- **Viewer UI:** "You have control", "Agent has control", "Another viewer has control", "Watching", or "Read-only", plus **Take control** / **Release control**.
  - A handoff bumps `generation` and drains in-flight work first (`SessionControl.ts`). The agent then gets `interrupted` and must re-snapshot.
- **Desktop-native tabs:** trusted local input marks `controller:"human"` for 750 ms per event (`preview:human-input`).
- **Limits:** 8 agent tabs and 32 server tabs. Idle agent tabs close after 30 min (swept every minute).
- **Files:** `apps/server/src/preview/SessionControl.ts`, `apps/server/src/preview/ServerBrowser.ts`, `packages/client-runtime/src/preview/serverBrowserStream.ts`

### T3-33 CDP relay: the agent drives the desktop's visible page
Applies to server-runtime tabs rendered natively by the desktop app (local environment).
1. The renderer mounts the `<webview>`. Main attaches **the single allowed `webContents.debugger`** (`ensureControlSession`) and calls `DesktopBrowserHost.attach(serverTab, debuggee)`.
2. `DesktopBrowserHost` publishes NDJSON `DesktopBrowserEvent`s over the backend child's inherited fds: `attached`, `detached` (closed, crashed, swapped, or DevTools took the debugger), `cdp`, `loadFailed`, `shown`. The server sends back `DesktopBrowserCommand`s: `cdp`, `release`, `pointer`, `viewerSize`, `turn`.
3. The server's `DesktopBrowserChannel` serves a **secret loopback WebSocket** per tab that looks like a Chrome browser endpoint. Playwright calls `chromium.connectOverCDP(endpoint, {isLocal:true})`.
4. `createCdpRelayConnection` (desktop) fakes the browser-level domain:
   - `Browser.getVersion` reports product "Electron".
   - `Target.getTargets`, `attachToTarget`, and `setAutoAttach` announce one page session `t3-preview-page`.
   - `Browser.setDownloadBehavior` is mapped onto the page.
   - `Runtime.enable` is reset once per connection.
   - Page and child-frame sessions are forwarded to the real debugger.
   - Payloads are capped at 64 MiB: an oversized reply becomes an error, and an oversized event closes the relay.
   - Screencast frames are fanned out to several page sessions (viewers and recordings) with per-session ack pacing.
5. `GuestInput.ts` [partly inferred]: input to a hidden or unfocused guest goes straight to the right frame session, so agent typing never lands in the app UI. It handles cross-site focused frames ("Click the field first"), IME, and editing commands (select-all, undo, redo) without touching the user's clipboard.
6. **Focus and paint:** while the agent drives a tab or a viewer streams one that the panel hides, focus emulation is on and "paint nudges" keep the hidden guest painting (250 ms rising to 2 s). The server's `turn` command keeps an agent's tab focused between tool calls (`PreviewAgentActivity.ts`). A streamed viewer's `viewerSize` applies only while no desktop window shows the tab.
7. **Annotation:** relayed `Input.*` is refused while the local user annotates.
- **Files:** `apps/desktop/src/preview/CdpRelay.ts`, `apps/desktop/src/preview/DesktopBrowserHost.ts`, `apps/server/src/preview/DesktopBrowserChannel.ts` (+ `ServerBrowser.ts` `desktopRenders`/`connectDesktop`, `ServerBrowserContexts.ts` `connectDesktopPage`, `GuestInput.ts`)

### T3-34 Headless server browser host
- **Binary:** `chrome-headless-shell` **158.0.8127.88** (Chrome for Testing), about 120 MB, downloaded on first use with pinned sizes and SHA-256 per platform (linux64/arm64, mac arm64/x64, win32/64). Shared with HTML renders.
- **Launch:** Playwright `launch` for a shared context, or `launchPersistentContext` per persistent profile, with `--disable-gpu` (SwiftShader WebGL remains). Service workers get a `setAppBadge` stub because the shell kills renderers that call it.
- **Sandbox setup:** **`sudo t3 browser setup`** writes the AppArmor profile `/etc/apparmor.d/t3-chrome-headless-shell` (for Ubuntu 23.10+ user-namespace restrictions), installs missing libraries with `apt-get` (libnss3, libgbm1, …, with t64 fallbacks), and installs fonts (fontconfig, fonts-liberation).
  - `T3CODE_SERVER_BROWSER_SANDBOX=0` disables the sandbox. Running as root is refused.
  - A missing sandbox or libraries reaches clients as a `hostSetup` message, or close code 4503 carrying the command.
- **Files:** `apps/server/src/preview/PreviewBrowser.ts`, `apps/server/src/preview/PreviewBrowserHost.ts`, `apps/server/src/cli/browser.ts`

### T3-35 Agent visual feedback and reveal
- **Agent cursor:** agent pointer moves and clicks (animated 160 ms, 40 ms click lead) go to stream viewers (`pointer`) and to the desktop (`DesktopPreviewPointerEvent`). `AgentBrowserCursor.tsx` draws it over the page and fades it after each action. The recording cursor also shows it.
- **Reveal:** `preview_open` with `open:true` sets `reveal` / `revealRequest{id, force}`. Clients float the tab over chat, or focus the existing panel tab when forced (`agentOpenedPreviews.ts`). The first list after a reload is a baseline, so previews the user dismissed are not reopened.
- **Files:** `apps/web/src/components/preview/AgentBrowserCursor.tsx`, `agentBrowserCursorLogic.ts`, `agentOpenedPreviews.ts`

### T3-36 Agent browser access gating
- **Setting:** **Agent browser access** (`enableAgentBrowserAccess`, default true), with per-project overrides in `projectAgentBrowserAccessOverrides`. Takes effect at the next agent session [docs].
- **Enforcement:** the MCP credential carries a `preview` capability. Without it, `PreviewAutomationUnavailableError` tells the agent not to retry and to use Playwright or curl from the shell instead.
- **Policy:** the setting can be locked by managed policy.
- **Files:** `packages/contracts/src/settings.ts`, `packages/contracts/src/previewAutomation.ts`, `docs/user/managed-policy.md`

---

## E. Remote environments, streaming, tunnels, and mobile

### T3-37 Streamed viewer protocol (`/api/preview-stream`)
- **Transport:** a WebSocket per viewer. JPEG frames come from `Page.startScreencast`, at lower quality during motion (q50, scaled), paced by acks, with a still sent on attach. Parameters: `maxWidth`, `maxHeight`, `quality`, `canOperate`.
- **Inputs (`PreviewStreamInput`, coordinates in page CSS px):** `takeControl`, `releaseControl`, `dialog{accept, promptText, authChallengeId, username, password}`, `viewport{setting}`, `mouse{move/down/up, button, buttons, clickCount, modifiers}`, `wheel`, `key{down/up, key, code, keyCode, text, modifiers}`, `text` (IME or paste), `resize`, `navigate`, `history ±1`, `reload{ignoreCache}`, `stopLoading`, `probe{x,y}` (editable at point, so mobile raises its keyboard), `selectMenu{id, index}`.
- **Outputs** [partly inferred from client handlers]: frames, control state (`canOperate`, `controller`, `generation`, `dialog`), download, fileChooser, selectMenu, pointer (agent cursor), viewport, hostSetup.
- **Clipboard:** copy and cut on the server page are read in an isolated world (≤1 MiB) and returned for the viewer's clipboard. A toast button supplies a fresh user gesture.
- **Desktop-native server tabs** can also be streamed to remote viewers through the relay's screencast fan-out.
- **Files:** `apps/server/src/preview/ServerBrowserStream.ts`, `packages/client-runtime/src/preview/serverBrowserStream.ts`, `apps/web/src/browser/ServerBrowserSurface.tsx`
- **Platforms:** Web (`app.t3.codes`), desktop (headless tabs of remote environments), and mobile (`PreviewStreamWebView.tsx`).

### T3-38 Preview tunnel (desktop renders a remote environment's localhost locally)
- **What:** In the desktop app, a desktop-runtime tab for a **remote** environment loads locally with its `localhost` origin intact (HMR websockets and TLS keep working), so **annotation and picking work on remote dev servers**. Toggled on the host by **Settings → Sharing & access → Preview tunnel**, or by policy `previewTunnel:false`.
- **How:**
  - **Proxy:** the profile session's proxy is `socks5://127.0.0.1:<port>` with `proxyBypassRules "*,<-loopback>,169.254.0.0/16,fe80::/10"`, so only loopback goes through the tunnel.
  - **SOCKS listener:** in process, CONNECT only, loopback targets only.
  - **Per connection:** the renderer is asked for a ticketed tunnel URL (`PREVIEW_TUNNEL_ACCESS_REQUEST_CHANNEL`, 15 s; the renderer owns credentials and route). The listener then opens a WebSocket to `/api/preview/tunnel`, and the server dials the loopback port with raw TCP (5 s).
  - Requests to `0.0.0.0` and `[::]` are redirected to `localhost`. The server refuses its own port.
  - **Owner check:** Chromium's SOCKS client cannot authenticate, so on Linux and macOS a connection is served only if its client socket belongs to the same OS user (`/proc/net/tcp*` on Linux, `lsof` on macOS). Windows has no check.
- **Files:** `apps/desktop/src/preview/LoopbackTunnel.ts`, `apps/server/src/preview/PreviewTunnel.ts`, `apps/web/src/browser/previewRuntime.ts`

### T3-39 Port forwarding (desktop)
- **What:** forward any remote environment port to the same local port, or a free one if taken (`DesktopPortForward{environmentId, remotePort, localPort}`), with up to 64 connections. Started from the thread **Servers** list or **Forwarded ports** in the command palette. Cmd/Ctrl-click forwards and opens the system browser [docs]. `sharesLoopback` detects environments on the same machine (primary and WSL backends) to avoid loops.
- **Files:** `apps/desktop/src/preview/LoopbackTunnel.ts` (`forward`, `stopForward`, `forwards`), `packages/contracts/src/ipc.ts`

### T3-40 Mobile browser (streamed)
- **What:**
  - Full-screen or inspector-pane browser. The bar (URL, back, reload, close, maximize) is tinted by the page color and shrinks on scroll.
  - Tab menu (`BrowserTabMenu.tsx`) and a floating browser over the thread (`ThreadBrowserFloat.tsx`).
  - The streamed page supports touch-to-mouse, a keyboard raised by the editable probe, paste, PiP, prompt and auth dialogs, file choosing through the native picker, downloads through the share sheet, native select sheets, Take control, and PDFs rendered natively.
  - A new dialog resets the prompt draft (`previewPromptText.ts`).
- **Files:** `apps/mobile/src/features/browser/PreviewStreamWebView.tsx`, `apps/mobile/src/features/browser/BrowserBar.tsx`, `apps/mobile/src/features/browser/BrowserPreviewRouteScreen.tsx`
- **Platforms:** iOS and Android.

### T3-41 Mobile "Open on this device" (native tunnelled webview)
- **What:** on a streamed `localhost` tab, or by long-pressing a `localhost` link in chat, the user loads the remote dev server **natively** on the phone, with native scrolling.
- **How:**
  - The Expo module `T3PreviewTunnel` runs an in-process SOCKS listener (SOCKS5, plus SOCKS4 for older Android WebViews) and carries each connection over the environment's tunnel WebSocket.
  - Access: `onAccessRequest` → `resolveAccess(requestId, url)`.
  - **iOS:** `WKWebView` with a per-environment `WKWebsiteDataStore` set to `ProxyConfiguration(socksv5Proxy:)`.
  - **Android:** WebView proxy override. It is app-global, so it is applied only while the view is active.
  - Events: `onNavigationChange`, `onLoadError`, `onPageScroll`. `0.0.0.0` becomes `localhost` (`loopbackUrlForDevice`).
- **Files:** `apps/mobile/modules/t3-preview-tunnel/ios/T3TunnelWebView.swift`, `apps/mobile/modules/t3-preview-tunnel/android/src/main/java/expo/modules/t3previewtunnel/T3TunnelWebView.kt`, `apps/mobile/src/features/browser/LocalPreviewRouteScreen.tsx` (+ `T3SocksListener.swift`, `SocksListener.kt`, `TunnelWebView.tsx`)
- **Platforms:** iOS and Android. Disabled when the host's preview tunnel is off.

---

## F. Profiles, cookies, credentials, and hardening

### T3-42 Browser profiles
- **What:** built-in **Default** (persistent) and **Incognito** (ephemeral), plus user profiles (≤24, names ≤48 characters). A configurable **Default browser profile**. A tab's profile is fixed when it opens. Agents choose with `preview_open profileId` and see the list in `preview_status.profiles`. Each profile's cookies and cache can be cleared (desktop: one partition; server: `preview.clearProfile`).
- **How:**
  - **Desktop partition:** `persist:t3code-preview-` + (`profile-` if namespaced) + 20 hex characters of a digest of the scope. The scope is `environmentId`, or `JSON([environmentId, profileId])`. Incognito uses the prefix `t3code-preview-ephemeral-`.
  - Only main derives partitions (`getPreviewConfig`), and `will-attach-webview` rejects any other partition.
  - **Server:** a Playwright persistent context per profile. The renderer reports profiles to the server (`preview.reportProfiles`, which also carries the recording frame rate).
- **Files:** `packages/contracts/src/browserProfile.ts`, `apps/desktop/src/preview/BrowserSession.ts`, `apps/server/src/preview/ServerBrowserContexts.ts` (+ `apps/web/src/browser/BrowserProfileReporter.ts`, `apps/desktop/src/ipc/methods/preview.ts`)

### T3-43 Cookie import from other browsers (BrowserImport)
- **UI:** Settings → Browser → Browser profiles → **Add profile** → **Import from**. Wizard steps (`BrowserImportWizard.tsx`):
  - `quit`: the browser is running.
  - `fullDiskAccess`: Safari only. **Allow** opens System Settings to Full Disk Access, then re-checks; the user may need to relaunch T3 Code.
  - `configure`: pick the source profile (with cookie count) and a target, either a **New profile** or an existing one.
  - `checking`, then `importing` (cannot be closed), then `done` (imported and skipped counts, up to 20 skipped domains) or `blocked` (reason copy).
- **Result:** a one-time copy into the target profile's Electron session (`cookies.set` + `flushStore`). Partitioned cookies are skipped [docs].

| Source | macOS | Linux | Windows |
|---|---|---|---|
| Chrome, Chromium, Edge, Brave, Vivaldi, Opera | yes | yes | no (app-bound v20 key) |
| Arc | yes | – | – |
| Helium | yes | yes | yes (DPAPI v10) |
| Firefox, Zen | yes | yes | yes |
| Safari | yes (Full Disk Access) | – | – |

- **Safe reading:** the SQLite database is opened read-only and copied with `VACUUM INTO` into a temp directory, so the source is never written.
- **Profile discovery:** Chromium `Local State`, Firefox `profiles.ini` (`ProfileN` sections only), Safari profile containers.
- **Running-browser detection:**
  - Chromium `SingletonLock` symlink `host-pid`: only ESRCH counts as stale, and a lock from another host counts as running.
  - Firefox: `lock` symlink on Linux, `.parentlock` on macOS, `parent.lock` opened `r+` on Windows (Busy means held).
  - Windows Chromium: an exclusive open of the cookie DB.
- **Chromium decryption:**
  - **macOS:** Keychain "<Name> Safe Storage" (Helium uses "Helium Storage Key") through `@napi-rs/keyring`, which raises the in-process Keychain prompt. PBKDF2-SHA1(secret, "saltysalt", 1003 iterations, 16 bytes), then AES-128-CBC for `v10`.
  - **Linux:**
    - `v10` uses PBKDF2("peanuts", 1 iteration).
    - `v11` uses a keyring secret read by the native **`t3-browser-secret`** helper (C, libsecret).
    - The helper searches the `chrome_libsecret_os_crypt_password_v2` schema by the `application` attribute (chrome, chromium, msedge, brave, opera; Vivaldi uses "chrome", Helium uses "chromium") with `SECRET_SCHEMA_DONT_MATCH_NAME`, and keeps the desktop unlock prompt.
    - Helper exit codes: 2 missing, 3 locked or denied, 4 read failed.
    - An empty passphrase is tried as a fallback (crbug 1195256).
    - A missing keyring never blocks `v10`.
    - **KWallet is not supported**; only Secret Service through libsecret.
  - **Windows:** `Local State` `os_crypt.encrypted_key` ("DPAPI" prefix) is unwrapped by hidden PowerShell `ProtectedData.Unprotect(CurrentUser)` into a 32-byte AES-256-GCM key for `v10`. If `app_bound_encrypted_key` is present, the result is `unsupportedPlatform`.
  - **Chromium 127+:** the 32-byte SHA-256 host-binding prefix is stripped from the plaintext.
- **Firefox and Zen:** plaintext `cookies.sqlite`.
- **Safari:** parses `Cookies.binarycookies` (pages, 56-byte record headers, flags secure 0x1 and httpOnly 0x4, Apple 2001 epoch). EPERM (TCC) means `needsFullDiskAccess`. The jar can be read while Safari runs.
- **Host-only cookies:** `domain` stays undefined, because Electron would widen it or reject `__Host-` cookies.
- **Failure reasons:** notInstalled, needsKeychainApproval, keychainItemMissing, needsFullDiskAccess, browserRunning, unsupportedPlatform, keychainUnavailable, unknownSource, unknownSourceProfile, sessionUnavailable, profileNotSaved, profileLimitReached, readFailed. Each has user-facing copy in `browserImport.ts`.
- **Policy:** `browserCookieImport:false` disables import. An unreadable policy file also denies it.
- **Build:** `build-browser-secret.mjs` compiles `native/browser-secret/main.c` with `pkg-config libsecret-1` (needs `libsecret-1-dev`) for x64 or arm64, verifies the ELF machine type, and builds incrementally.
- **Files:** `apps/desktop/src/preview/BrowserImport/{BrowserImport,Sources,ChromiumKeys,ChromiumCookies,FirefoxCookies,SafariCookies,SafariPermission,CookieDatabase,LinuxBrowserSecret}.ts`, `native/browser-secret/main.c`, `apps/web/src/components/settings/BrowserImportWizard.tsx` (+ `browserImportWizard.logic.ts`, `packages/contracts/src/browserImport.ts`)
- **Platforms:** Desktop app only, per the table above.

### T3-44 Passkeys (WebAuthn)
There are two separately gated layers.

1. **Electron's built-in Touch ID WebAuthn.**
   - At startup, `app.configureWebAuthn({touchID:{keychainAccessGroup}})` runs when the packaged `package.json` has `t3codeWebAuthn.touchIdKeychainAccessGroup`.
   - Each preview session handles `select-webauthn-account`. With one account it picks it silently (Touch ID still confirms). With several it shows a native "Choose a passkey" dialog with `displayName (name)` labels and Cancel.
2. **Custom `navigator.credentials` bridge**, enabled only when `t3codeWebAuthn.browserPasskeys === true` **and** the platform is macOS.
   - `will-attach-webview` adds `--t3code-preview-passkey-bridge`. `PageWorld` then calls `installPasskeyBridge`, which **overrides `CredentialsContainer.prototype.create/get`** for any `publicKey` request that is not `mediation:"conditional"`.
   - Requests go over IPC (`preview:passkey-create` / `-get`, the only channels the page world can reach) to `electron-webauthn` in main.
   - The bridge rebuilds genuine-looking `PublicKeyCredential` and `AuthenticatorAttestationResponse` / `AuthenticatorAssertionResponse` objects, with `toJSON`, PRF, largeBlob, and credProps extensions, and `authenticatorAttachment: null`.
   - It also reports `isUserVerifyingPlatformAuthenticatorAvailable → true`, conditional mediation unavailable, and patched `getClientCapabilities`.
   - **Main-side checks** (`Passkeys.ts`):
     - Only the guest's main frame is served, and the frame's *committed* origin is used.
     - The origin must be trustworthy: https, or http on `localhost`, `127.0.0.1`, or `[::1]` (macOS refuses `*.localhost`).
     - One ceremony at a time, only while the guest has focus.
     - Deadline: the request's timeout, clamped to 60 min (default 10 min), plus 5 s.
     - The result is discarded if the frame navigated away during the ceremony.
   - **Backend** (`PasskeyBackendMac.ts`): ES256 only. authenticatorData is parsed from the CBOR attestation (`PasskeyAttestation.ts`). `allowCredentials` is re-checked for security keys. Public-suffix RP IDs are rejected (tldts, private domains included). `rpId` defaults to the caller's host. This needs Apple's managed-browser entitlement in the signed build.
- **Files:** `apps/desktop/src/preview/Passkeys.ts`, `apps/desktop/src/preview/PasskeyBridge.ts`, `apps/desktop/src/preview/PasskeyBackendMac.ts` (+ `PasskeyAttestation.ts`, `PasskeyBackend.ts`, `apps/desktop/src/window/DesktopWindow.ts`)
- **Platforms:** macOS signed builds with the flags above. Windows relies on Chromium's native Windows Hello support (code comment). No custom support on Linux. Synced (iCloud) passkey behavior is unverified.

### T3-45 Guest hardening, permissions, and user agent
- **`will-attach-webview`:** rejects any partition not derived by main; forces the app's own preload; `sandbox`, `contextIsolation`, no node in subframes, `disableHtmlFullscreenWindowResize`, `zoomMode: "isolated"`.
- **Popups:** sandboxed. Menu shortcuts are ignored inside guests.
- **Permissions:** only `clipboard-sanitized-write`, `fullscreen` (confined to the webview), `pointerLock`, and `loopback-network` are granted. Notifications are denied (pages could impersonate T3) and so are local fonts (fingerprinting). External-protocol links get a prompt.
- **UA:** a Chrome UA with the `Electron/` and app tokens removed, plus matching low-entropy `sec-ch-ua` client hints with GREASE. Spellchecker languages follow the OS.
- **Display media:** `getDisplayMedia` is refused unless armed by T3-26.
- **Files:** `apps/desktop/src/preview/BrowserSession.ts`, `apps/desktop/src/window/DesktopWindow.ts`, `apps/desktop/src/preview/WebviewPreferences.ts`

### T3-46 Untrusted certificate prompt (desktop)
- **What:** for `ERR_CERT_AUTHORITY_INVALID`, `ERR_CERT_COMMON_NAME_INVALID`, and `ERR_CERT_DATE_INVALID` only, a native dialog shows the issuer, subject, and validity.
- **Trust:** the user can trust `(origin, fingerprint, error)` for the profile, persisted in `t3code-certificate-approvals.json` and forgotten when the profile's cookies are cleared. One prompt shows at a time; tabs that hit the same certificate wait on it.
- **File:** `apps/desktop/src/preview/BrowserSession.ts`

### T3-47 Managed policy
- `enableAgentBrowserAccess` (lockable).
- `browserCookieImport: false`.
- `previewTunnel: false`: also turns off port forwarding and Open on this device; streamed tabs keep working.
- `telemetry: false`: also covers server-opened browsers.
- **Files:** `packages/contracts/src/managedPolicy.ts`, `docs/user/managed-policy.md`

---

## G. Settings → Browser (complete)
From `packages/contracts/src/settings.ts`:
- `browserProfiles`, `browserDefaultProfileId`
- `browserDefaultViewport`, `browserDefaultZoomFactor`, `browserDefaultAppearance`
- `browserRecordingFrameRate` (30 or 60), `browserRecordingShowKeyPresses`, `browserRecordingShowMousePresses`
- `browserLinkTarget` (system or app)
- `browserSearchEngine` + `browserCustomSearchUrl`
- `browserAutoShowFloatingPreview`
- `enableAgentBrowserAccess` + `projectAgentBrowserAccessOverrides`
- Sharing & access: Preview tunnel (`previewTunnelSetting`)
- Storage: `browserArtifactsAfterDays`
- Environment variables: `T3CODE_PORT_DISCOVERY=0`, `T3CODE_SERVER_BROWSER_SANDBOX=0`
- CLI: `t3 browser setup`
- Keybindings: `preview.toggle`, `preview.refresh`, `preview.focusUrl` (`mod+l`), `preview.zoomIn`, `preview.zoomOut`, `preview.find` (`mod+f`); context keys `previewFocus` and `previewOpen`

---

## H. Desktop IPC surface (`desktopBridge.preview`) — reimplementation checklist
From `packages/contracts/src/ipc.ts` `DesktopPreviewBridge`:
- **Tabs and navigation:** `setForwardedShortcuts`, `createTab(tabId, {zoomFactor, colorScheme, serverTab})`, `closeTab`, `registerWebview(tabId, webContentsId)`, `navigate`, `goBack`, `goForward`, `refresh`, `stopLoading`, `hardReload`
- **Zoom, appearance, audio, find:** `zoomIn/Out`, `resetZoom`, `setZoomFactor`, `setColorScheme`, `setAudioMuted`, `findInPage`, `stopFindInPage`
- **Visibility and tools:** `setShown`, `setCaptureDrawn`, `openDevTools`
- **Profiles:** `clearCookies(envId, profileId?)`, `clearCache`, `getPreviewConfig(envId, profileId?, tunnelLoopback?)` → `{partition, webPreferences, preloadUrl}`
- **Tunnel and forwards:** `onTunnelAccessRequest`, `resolveTunnelAccess`, `forwardPort`, `stopPortForward`, `listPortForwards`, `sharesLoopback`, `onPortForwards`
- **Import:** `listBrowserImportSources`, `importBrowserCookies`
- **Annotation:** `setAnnotationTheme`, `setAnnotationSendEnabled`, `annotationVoice.{onEvent, update}`, `pickElement`, `cancelPickElement`
- **Captures:** `captureScreenshot`, `revealArtifact`, `copyArtifactToClipboard`, `readArtifact`
- **PiP and recording:** `pictureInPicture.{open, close}`, `recording.{onInput, startScreencast, stopScreencast, save}`
- **Events:** `onStateChange(tabId, DesktopPreviewTabState)` (navStatus, canGoBack/Forward, zoomFactor, pictureInPicture, colorScheme, audioMuted, audible, `controller` human/agent/none, capturing, viewerSize, favicon), `onPointerEvent`, `onOpenLink`, `onFindResult`

Guest ↔ main channels (`GuestProtocol.ts`): `preview:start-pick`, `cancel-pick`, `element-picked`, `annotation-captured`, `annotation-theme`, `annotation-send-enabled`, `human-input`, `pointer-down` (to the host `<webview>` element), `page-unhandled-shortcut`, `recording-cursor`, `recording-pointer`, `recording-key`, `recording-input`, `recording-controller`, `thumb-press`, `passkey-create`, `passkey-get`, `annotation-voice-event`, `annotation-voice-state`. Process arguments: `--t3code-preview-passkey-bridge`, `--t3code-preview-primary-paste-disabled`.

---

## I. Platform matrix

| Feature | Desktop mac | Desktop linux | Desktop win | Web | Mobile |
|---|---|---|---|---|---|
| Native webview tabs (local env server tabs; desktop/tunnel tabs) | yes | yes | yes | – | Open on this device (loopback only) |
| Streamed headless tabs | yes (remote envs) | yes | yes | yes | yes |
| Annotate / pick / style tweak | native tabs | native tabs | native tabs | – | – |
| User screenshot / record | native tabs | native tabs | native tabs | – | – |
| PiP | native window (native tabs); video PiP (streamed) | same | same | video PiP | video PiP |
| Find in page, DevTools | native tabs | native tabs | native tabs | – | – |
| Cookie import | Chromium family, Arc, Helium, FF, Zen, Safari | Chromium family, Helium, FF, Zen | Helium, FF, Zen | – | – |
| Passkey bridge | signed + flags | – | Windows Hello via Chromium | – | – |
| Preview tunnel / port forward | yes (owner check) | yes (owner check) | yes (no owner check) | – | Open on this device |
| Agent `preview_*` tools | server-runtime tabs only: native desktop tabs over the CDP relay, or headless tabs. Desktop/tunnel-runtime tabs cannot be automated |||||
