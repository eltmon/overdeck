# Orca built-in browser: complete feature catalog

Source: stablyai/orca at `/home/eltmon/Projects/orca`. Research started at HEAD `3a66083ecbd`; the checkout moved to `41c29d6f00a` (#57337) partway through, about 3.5k commits later. The catalog reflects **`41c29d6f00a`**. What was re-verified there:
- Every cited path exists at that commit.
- `git diff --numstat` was run over all cited files. The heavily changed ones were re-read: the Design Mode palette, grab and annotate flow, passkeys, mobile pane, toolbar and context-menu strings, CLI specs, the UA site list, session-cookie restore, the screencast protocol, and the startup bridge.
- The removed and renamed browser files were reviewed.
- The "not found" greps were re-run.
- The docs were diffed across the range. Every feature below was checked against code. Where the docs and the code disagree, the entry says so under **Docs vs code**. A claim marked *(inferred)* comes from outside knowledge or a file name, not from reading code.

**Platform:** every feature works on macOS, Windows and Linux unless its entry says otherwise. Section L summarizes the per-OS differences.

## How it is built

- **Guest surface:** each page is an Electron `<webview>` guest that the renderer hosts (`src/renderer/src/components/browser-pane/host-guest/**`). Main admits a guest only for an allowlisted partition, through `will-attach-webview` in `/home/eltmon/Projects/orca/src/main/browser/sessions/profiles/browser-session-registry.ts`. The main-side owner is `BrowserManager` in `/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/manager/browser-manager.ts`.
- **Headless pages:** with no renderer (`orca serve` or a headless host), pages live in hidden offscreen `BrowserWindow`s (`/home/eltmon/Projects/orca/src/main/browser/backends/offscreen-browser-backend.ts`). Headless Linux needs Xvfb, because Electron `--headless` segfaults.
- **Agent control:** the Orca CLI calls runtime RPC `browser.*`. That drives `AgentBrowserBridge`, which runs the bundled **`agent-browser` binary** (npm `agent-browser ~0.43.0`, with per-platform `@agent-browser/cli-*` packages; upstream is vercel-labs/agent-browser *(inferred; not verifiable without node_modules)*). The binary is pointed through `AGENT_BROWSER_CDP` at a **per-tab loopback CDP WebSocket proxy** (`CdpWsProxy`). That proxy re-implements CDP on top of Electron's `webContents.debugger` for the **same guest the user sees**.
- **Remote rendering:** remote pages either render on this desktop with network tunnelled through the remote host (SOCKS5 → tunnel), or render on the server and stream to the desktop or phone as a CDP screencast.
- **Shared contracts:** `/home/eltmon/Projects/orca/src/shared/browser/**`.
- **Preload API:** `/home/eltmon/Projects/orca/src/preload/api/browser/browser-api.ts`.
- **IPC:** `/home/eltmon/Projects/orca/src/main/ipc/browser/*.ts`.
- **Runtime RPC (~150 methods):** `/home/eltmon/Projects/orca/src/main/runtime/rpc/methods/browser/*.ts`.

---

## A. Design Mode: grab, annotate, markup (pointer-to-agent feedback)

### ORCA-1 Grab page element (Design Mode "copy" intent)
- **What the user does (verified at HEAD):**
  - **Entering Design Mode:**
    - The toolbar has one **"Annotate, grab or draw"** button. Its right-click menu, and the ⋯ menu, list Grab, Annotate and Draw rows (`/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/assemble-chrome/toolbar/browser-annotate-tool-button.tsx`).
    - Chords also work: `browser.grabElement` ("Grab Page Element", default **`Mod+C`**) and `browser.annotateElement`.
    - Any entry opens a floating, draggable **annotate palette** with three tools: **Annotate (A)**, **Grab (G)** ("copy an element's context") and **Draw (D)**.
    - One owner switches between the tools, so the picker and Draw never run together (`/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/annotate/palette/use-browser-annotate-tool-switch.ts`).
  - **How `Mod+C` behaves** (`/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/annotate/use-browser-grab-shortcuts.ts`):
    - In an editable target, or when page text is selected, it is a normal copy.
    - When elements are already picked, it copies them.
    - Otherwise it toggles Grab mode. A held key does not repeat-toggle.
  - **Grab flow:** hovering outlines the element under the cursor.
    - A **left click auto-copies** that element's text context to the clipboard ("Copied" toast) and adds it to the current selection. The picker re-arms.
    - A **right click** opens an action menu instead (`/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/annotate/grab/grab-confirmation-menu.tsx`).
    - **`C`** copies the hovered element's text and **`S`** copies a cropped PNG screenshot of it, without clicking.
    - The palette's Copy and Screenshot buttons act on the **held pick** (`/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/annotate/palette/use-held-grab-pick.ts`). Without one they say "Pick an element first". The pick is dropped on a new document, a tool switch, or when a same-document route change removes the element.
  - **Shift-, Cmd- or Ctrl-click** adds elements to a multi-selection (max 32). "Copy selected elements (Mod+C)" and "Cut selected elements (Mod+X)" put numbered entries on the clipboard (`/home/eltmon/Projects/orca/src/shared/browser/annotations/browser-element-clipboard.ts`).
  - **Arrow keys** walk the DOM: parent, child, previous and next sibling, through shadow roots (`/home/eltmon/Projects/orca/src/main/browser/element-grab/grab-guest-dom-nav-script.ts`).
  - Hold **Alt** to see through the palette. **Esc** exits (Done).
- **How it works:**
  - Main injects an overlay script into the guest with `webContents.executeJavaScript`. The overlay draws a top-layer outline and hit-tests through open shadow roots.
  - It swallows the selection click so the page never receives it, and returns a payload from `awaitClick`.
  - Main re-validates and clamps the payload (`clampGrabPayload`) before forwarding it to the renderer chrome.
  - Screenshot: overlay hidden, then `guest.capturePage()`, then crop to the element rect with DPR scaling. PNG data URL with a 2 MB cap. At HEAD the crop must name a `selectionId`, since a rect alone could name any region of the page, and a "clean capture" protocol makes sure the frames were taken after the overlay was removed (`/home/eltmon/Projects/orca/src/main/browser/element-grab/grab-clean-page-capture.ts`, `/home/eltmon/Projects/orca/src/shared/browser/element-grab/browser-grab-clean-capture.ts`).
- **Payload (`BrowserGrabPayload`):**
  - `page`:
    - sanitized URL (query and hash stripped)
    - title, viewport w/h, scroll x/y, DPR, capturedAt
  - `target`:
    - tagName and a CSS `selector` (max 700 chars)
    - `elementPath` (readable) and `fullPath` (full DOM path)
    - cssClasses
    - `nearbyElements` (max 6)
    - `selectedText`, `isFixed`
    - **`reactComponents`**: up to 6 component names walked from the React fiber (`__reactFiber$`), wrapper names filtered out, rendered as `<A> <B>`
    - **`sourceFile`**: `file:line:col` from `fiber._debugSource`, with webpack/turbopack prefixes cleaned
    - `textSnippet` (200), `htmlSnippet` (outerHTML, 4096)
    - safe `attributes`: an id/class/name/type/role/href/src/alt/title/placeholder/for/action/method allowlist plus `aria-*`, with URL values sanitized
    - accessibility: role, accessibleName, ariaLabel, ariaLabelledBy
    - `rectViewport` and `rectPage`
    - 16 curated computed styles: display, position, w/h, margin, padding, color, background, border, radius, font family/size/weight, line-height, text-align, z-index
  - top level: `nearbyText` (max 10), `ancestorPath` (max 10), `screenshot` (PNG or null)
  - Redaction runs in both guest and main. Values matching `access_token`, `api_key`, `client_secret`, `session_id`, `csrf`, `secret`, `password`, and similar become `[redacted]`.
- **Clipboard text format:** `formatSingleGrabPayloadAsText` in `/home/eltmon/Projects/orca/src/shared/browser/annotations/browser-element-clipboard.ts` (re-exported as `formatGrabPayloadAsText`). It starts "Attached browser context from <url>" and lists Selector / Source / React / Dimensions / Text / Nearby / styles. `formatGrabPayloadsForClipboard` numbers several elements.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/element-grab/browser-grab-session-controller.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/element-grab/grab-guest-react-script.ts`
  - `/home/eltmon/Projects/orca/src/shared/browser/element-grab/browser-grab-types.ts`
  - Also `/home/eltmon/Projects/orca/src/main/browser/element-grab/browser-grab-payload.ts`, `/home/eltmon/Projects/orca/src/main/browser/element-grab/browser-grab-screenshot.ts`, `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/annotate/grab/*`
- **Platform:** all. React source location works only when the page runs a React dev build that exposes `_debugSource`. React 19 dropped `_debugSource` *(inferred; not verified in the repo)*, so expect a null source there.
- **Docs vs code:**
  - The docs say the source location comes from "dev-mode source maps". The code reads React fiber `_debugSource`; it never reads source maps.
  - The docs say the grab "ships into the active agent terminal as one attachment". In code, the copy intent goes to the **clipboard**, and the agent path is the separate annotate intent (ORCA-2).
  - `GrabConfirmationSheet` has an "Attach to AI" button, but at HEAD no JSX renders `<GrabConfirmationSheet>`. Only its re-exported formatter is used, so the button is dead UI.

### ORCA-2 Annotate page elements (notes batch sent to an agent)
- **What the user does:**
  - Pick the palette's **Annotate (A)** tool, or press `browser.annotateElement` (default `Mod+Shift+C` on macOS, `Alt+Shift+N` on Linux and Windows), then click an element.
  - A **pending annotation card** anchors to the element. The user writes a comment (max 2000 chars) and picks an intent: `fix | change | question | approve`. The type also has a priority field: `blocking | important | suggestion`.
  - The user can paste images into a note. They are saved on the worktree's host like a terminal image paste, and only their paths go into the note.
  - Pins stay on the page and track scroll and resize. The cap is 20 annotations per page.
  - The palette shows a note-count chip ("Annotate (n)") that toggles the notes list, plus **Send** with the agent menu (`/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/annotate/palette/browser-annotate-palette-send.tsx`).
  - The **page annotation tray** lists the notes, with Collapse/Expand, Copy all notes, Clear notes, Send, and an **"Include page details"** toggle (still present at HEAD). The intent picker is still on the pending card, defaulting to `change`.
- **Sending:** Send opens the shared **agent send popover** (the same one Annotate AI Diff uses). The user picks a running agent in the worktree or launches a new one.
  - The prompt goes through `sendMessageToAgent`: pasted into a terminal agent's PTY, or placed in a native chat's composer.
  - Delivered notes are removed. Notes held by an in-flight send are excluded from the next send.
- **Multi-element notes:** one note can target several elements; `additionalPayloads` holds the peer targets. The card offers "Add another element" and "Remove element n", and the tray shows "{count} elements". A multi-element note formats as "### n. N selected elements" with a numbered **Elements:** list.
- **Prompt format:** `formatBrowserAnnotationsAsMarkdown`. It produces "## Design Feedback: <path>" and a **URL**, then per note "### n. <React> tag \"name\"" with **Intent**, **Selector**, **Source**, **Selected text/Text**, **Feedback**, and **Images (open these files)**. Notes from several pages are grouped per page.
  - With page details on, each note adds: tab id, viewport, Location, React, Bounds, Classes, Nearby text/elements, Computed styles, Full DOM path, and fenced HTML.
- **Agent side:** `orca tab annotations [--page id] [--json]` returns the **unsent** notes; the runtime reads them from the saved session. Sent notes arrive in the agent's chat.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/annotate/delivery/use-browser-page-annotation-send.ts`
  - `/home/eltmon/Projects/orca/src/shared/browser/annotations/browser-annotation-output.ts`
  - `/home/eltmon/Projects/orca/src/main/runtime/browser/tabs/browser-tab-annotations.ts`
  - Also `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/annotate/delivery/pending-browser-annotation-card.tsx`, `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/annotate/browser-page-annotation-tray.tsx`, `/home/eltmon/Projects/orca/src/renderer/src/store/slices/browser/annotations/*`, `/home/eltmon/Projects/orca/src/renderer/src/lib/agent-session/messaging/agent-message-send.ts`
- **Mechanism details:**
  - The viewport bridge (`/home/eltmon/Projects/orca/src/shared/browser/annotations/browser-annotation-viewport-bridge.ts`) is a token-authenticated script in the guest. It reports element rects and scroll so the renderer can position pins and cards over the webview.
  - The same flow works on streamed remote pages via `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/stream-remote/use-remote-browser-page-annotate.tsx`.
- **Platform:** all.

### ORCA-3 Draw on screenshot (Markup)
- **What the user does:** choose the palette's **Draw (D)** tool, or "Draw on screenshot" in the toolbar menu. The viewport freezes as an image.
  - The palette folds the drawing tools into ⋯ when narrow.
  - "Discard drawing (Esc)" offers an Undo toast.
  - Tools: Pen, Highlighter, Arrow, Rectangle, Ellipse, Text, Eraser.
  - 7 colors (red, orange, yellow, green, blue, near-black, white), plus thickness and font size.
  - Undo and Redo with keyboard shortcuts.
  - "Copy Markup" composes a PNG and puts it on the clipboard: "Markup copied — paste it into your agent".
- **How it works:**
  - The base image is a page capture.
  - Shapes are kept in CSS viewport coordinates and composited on a canvas.
  - If the PNG is too large, it is downscaled through `[1, .85, .7, .55, .4, .3]`. Output stays PNG; there is never a JPEG fallback.
  - Delivery reuses the clipboard image-paste path, so the image reaches a local or remote agent host.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/annotate/drawing/markup-drawing-model.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/annotate/capture/markup-screenshot-compose.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/annotate/capture/markup-clipboard-delivery.ts`
- **Platform:** all.

### ORCA-4 Annotate AI Diff (related; this is the review feature, not the browser)
- Line comments on AI-generated diff hunks, sent as one batch through the same "Send notes to" agent menu. The shortcut "Send Review Notes to Agent" is unbound by default.
- Docs: `/home/eltmon/Projects/orca/docs/site/content/docs/review/annotate-ai-diff.mdx`. UI: `/home/eltmon/Projects/orca/src/renderer/src/components/editor/review-note-delivery/ReviewNotesSendMenuContent.tsx`.
- Shares the delivery plumbing with ORCA-2 (`notes-send-in-flight`, `sendMessageToAgent`).

---

## B. Cookie and session import from real browsers

### ORCA-5 Detect installed browsers and profiles
- **What the user does:** the import menus list every installed browser and its profiles. Each entry shows a label and a profile picker, and the last-used source is remembered.
- **Which browsers on which OS** (`/home/eltmon/Projects/orca/src/shared/browser/cookies/browser-cookie-import-sources.ts`):

  | Browser | macOS | Windows | Linux |
  |---|---|---|---|
  | Google Chrome | yes | yes | yes |
  | Microsoft Edge | yes | yes | yes |
  | Arc | yes | no | no |
  | Brave | yes | yes | yes |
  | Comet | yes | yes | no |
  | Helium | yes | no | no |
  | Vivaldi | yes | yes | yes |
  | Firefox | yes | yes | yes |
  | Safari | yes | no | no |

- **Where it looks:**
  - Chromium roots:
    - macOS: `~/Library/Application Support/<root>`
    - Windows: `%LOCALAPPDATA%\<root>`
    - Linux: `$XDG_CONFIG_HOME` or `~/.config/<root>`
  - Profiles come from each browser's profile directories.
  - Firefox: `profiles.ini` / Profiles directory, reading `cookies.sqlite`.
  - Safari: `~/Library/Cookies/Cookies.binarycookies` or the `Containers/com.apple.Safari` path.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/cookies/sources/browser-cookie-detection.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/cookies/sources/browser-cookie-source-profiles.ts`

### ORCA-6 Chromium cookie decryption, per OS
- **Steps:**
  1. Snapshot-copy the `Cookies` SQLite file plus its `-wal`/`-shm` sidecars to a temp directory. The copy retries until the file state is stable (5 attempts), and Windows gets lock retries.
  2. Read the rows with `node:sqlite`.
  3. Decrypt `encrypted_value` by its version prefix.
- **Keys per OS** (`/home/eltmon/Projects/orca/src/main/browser/cookies/sources/browser-cookie-key.ts`):
  - **macOS:** `security find-generic-password -s "<Browser> Safe Storage" -a <Browser> -w`, which can raise a Keychain prompt (30 s timeout, async). The key is PBKDF2-SHA1 with salt `saltysalt`, 1003 iterations, 16 bytes. Cipher: **AES-128-CBC** (v10).
  - **Linux:**
    - v10 uses the fixed password `peanuts`.
    - v11 uses `secret-tool lookup service <svc> account <acct>`, then falls back to `lookup application <app>` (libsecret / GNOME Keyring; KWallet only through a libsecret bridge). The key is PBKDF2 with 1 iteration, then AES-128-CBC.
    - Failure reasons are reported: `secret-tool-missing`, `keyring-locked`, `key-unavailable`.
  - **Windows:** read `Local State` → `os_crypt.encrypted_key`, strip the `DPAPI` prefix, and unprotect with **DPAPI CurrentUser** through PowerShell (`/home/eltmon/Projects/orca/src/main/windows-dpapi/current-user-unprotect.ts`). Cipher: **AES-256-GCM**.
  - **App-Bound Encryption (`v20` prefix; Chrome 127+ on Windows *(inferred)*) is NOT supported.** Those rows are counted as `appBoundFailed`, and the warning `cookies-undecryptable` with reason `app-bound-encryption` is shown.
- **Value handling:** after decryption, strip the 32-byte SHA-256(host_key) prefix that newer schemas (24+) add, then validate the cookie and convert Chromium timestamps.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/cookies/sources/browser-cookie-decryption.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/cookies/chromium/scan-source-rows.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/cookies/chromium/chromium-cookie-snapshot.ts`

### ORCA-7 Firefox and Safari import
- **Firefox:** copy `cookies.sqlite` and its sidecars, then read the plaintext rows. Partition keys (`originAttributes`) are respected. If macOS blocks the read with EPERM, the user is told Full Disk Access is needed (`macFullDiskAccess`).
- **Safari:** parse the `Cookies.binarycookies` binary format. **This requires macOS Full Disk Access**; an EPERM read gives the error `safariFullDiskAccess`.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/cookies/sources/browser-cookie-firefox-import.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/cookies/sources/browser-cookie-safari-parser.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/cookies/sources/browser-cookie-macos-privacy-denial.ts`

### ORCA-8 Cookie import from a JSON file
- A file picker (filter `*.json`) loads a JSON **array** of cookie objects. Each entry is validated, and invalid ones are skipped and counted.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/cookies/imports/import-cookie-file.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/cookies/imports/cookie-file-picker.ts`

### ORCA-9 Import semantics and policy
- **Write path:** an import plans one write per cookie (`/home/eltmon/Projects/orca/src/main/browser/cookies/browser-cookie-import-write.ts`).
  - Host-only and `__Host-` cookies omit `domain`. Partitioned (CHIPS) cookies keep their `partitionKey`.
  - The CDP-backed store executes the writes (`Network.getAllCookies` / `Network.setCookie` in `/home/eltmon/Projects/orca/src/main/browser/cookies/browser-cookie-clear-store.ts`).
  - Reads with partition keys use `/home/eltmon/Projects/orca/src/main/browser/cookies/browser-cdp-cookie.ts`.
- **Domain-scoped replace:** existing cookies are replaced **only for domains in the import**, so other sign-ins in the profile survive.
- **Google exclusion:** `google.com` cookies are never transplanted, because Google binds sessions to the device. The source-bound names are `SIDCC`, `__Secure-1PSIDCC`, `__Secure-3PSIDCC`, `__Secure-STRP`, `AEC`; YouTube still imports.
  - The UI says "Google logins aren't imported — Sign in to Google directly in Orca". After an import that skipped Google cookies, a warning names the host that ran it.
- **Result summary:** total, imported, skipped, googleCookiesSkipped, partition-skip breakdown, list of domains, and a warning code. A diagnostics log is written (`/home/eltmon/Projects/orca/src/main/browser/cookies/browser-cookie-import-diagnostics.ts`).
- **Concurrency:** imports are staged and a mutation lock serializes them (`/home/eltmon/Projects/orca/src/main/browser/cookies/staging/*`, `/home/eltmon/Projects/orca/src/main/browser/cookies/mutation/cookie-mutation-lock.ts`).
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/cookies/browser-cookie-import.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/cookies/policy/cookie-import-exclusions.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/cookies/browser-cookie-import-write.ts`

### ORCA-10 Cookie import UI entry points
- **Toolbar import picker:** "Import cookies" item in the profile submenu, with a browser and profile picker and the last-used choice remembered (`/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/assemble-chrome/profile-routing/browser-cookie-import-picker.tsx`).
- **Toolbar hint button:** a "BrowserImportHintButton" with logic for when the hint shows.
- **New-tab page hint row.**
- **Settings › Browser › Session & cookies:** a per-host selector, a disclosure about what is imported, and a machine notice. Files: `/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/profiles/BrowserSessionCookiesSection.tsx`, `BrowserCookieImportDisclosure.tsx`, `BrowserCookieImportMachineNotice.tsx`.
- **Settings › Browser Use onboarding:** step "Import browser cookies" (`/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/use/BrowserUseCookieImportStep.tsx`).
- **Remote-host imports:** cookies can be imported into the jar a **paired server** or **SSH host** page uses. The browser is read on whichever machine has it, then written to the route partition (`/home/eltmon/Projects/orca/src/main/browser/cookies/client-route/*`, `/home/eltmon/Projects/orca/src/main/browser/cookies/route-partition/*`, `/home/eltmon/Projects/orca/src/main/ipc/browser/browser-client-host-cookie-import-ipc.ts`).
- **RPC:** `browser.profileDetectBrowsers`, `browser.profileImportFromBrowser`.

### ORCA-11 Clear cookies (whole profile, or Google only)
- **What the user does:** in Settings, "Clear cookies…" wipes every cookie in the **active profile of the selected host** after a confirmation.
  - For a paired server it clears both stores: this desktop's jar for that server's pages and the server's own jar used by streamed pages.
  - For an SSH host it clears the local jar for that host's pages.
- **Google-only clear:** a separate action for Google cookies (`/home/eltmon/Projects/orca/src/main/browser/cookies/browser-google-cookie-clear.ts`).
- **RPC:** `browser.profileClearCookies`, `profileClearDefaultCookies`, `profileClearGoogleCookies`.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/cookies/browser-profile-cookie-clear.ts`
  - `/home/eltmon/Projects/orca/src/main/ipc/browser/browser-cookie-clear-ipc.ts`

### ORCA-12 Session-cookie persistence across restarts
- Electron drops session-only cookies when the app exits. Orca tracks them per profile and route and writes a snapshot file (format `orca-browser-session-cookies-v1`), then restores them on launch. This keeps "remember me = off" sign-ins alive.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/cookies/session-restore/browser-session-cookie-restore.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/cookies/session-restore/browser-session-cookie-tracker.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/cookies/session-restore/browser-session-cookie-snapshot-file.ts`

- **Docs vs code:** the profiles doc names only "Chrome or Edge (or a cookie file)". The code also imports Arc, Brave, Comet, Helium, Vivaldi, Firefox and Safari.

---

## C. Profiles, partitions, isolation, identity

### ORCA-13 Browser session profiles (cookie jars)
- **What the user does:**
  - Settings › Browser › Profiles: "Add profile" (with a name), delete, and import cookies into a profile.
  - The toolbar profile submenu switches the page's profile, and every tab in that pane follows. The docs mention seeding a viewport size; no viewport field was found on the profile type.
- **Model:** `BrowserSessionProfile` has `{id, scope: 'default'|'isolated'|'imported', partition, label, source:{browserFamily, profileName, importedAt}|null, owner?}`.
  - **Default** profile partition: `persist:orca-browser`.
  - Other profiles:
    - under the default *Orca* profile: `persist:orca-browser-session-<uuid>` (the prefix is `LEGACY_ORCA_BROWSER_SESSION_PARTITION_PREFIX` in `/home/eltmon/Projects/orca/src/shared/orca-profiles/orca-profiles.ts`)
    - under any other *Orca* profile: `persist:orca-profile-<segment>…` (`getOrcaProfileBrowserSessionPartition`)
  - Each partition is its own Electron `session`, so cookies, localStorage, IndexedDB, cache, permissions, extensions and the password vault are all per profile.
- **Agent surface (CLI):** `tab profile list|create|delete|set|show|use-default|clone`. Agent commands inherit the tab's profile.
  - `tab profile clone` re-opens the page under a different profile.
  - `repo set --browser-profile <id|default|inherit>` sets the default profile for a repo's new tabs.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/sessions/profiles/browser-session-registry.ts`
  - `/home/eltmon/Projects/orca/src/shared/browser/workspaces/browser-workspace-types.ts`
  - `/home/eltmon/Projects/orca/src/main/runtime/browser/commands/browser-profiles.ts`
- **Other UI:**
  - `/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/profiles/BrowserProfileRow.tsx`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/profiles/BrowserNewProfileDialog.tsx`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/assemble-chrome/profile-routing/browser-toolbar-profile-sub.tsx`

### ORCA-14 Profile scope: Shared / Per repo / Per workspace (managed profiles)
- **What the user does:** a setting chooses which profile new tabs in a workspace use:
  - the shared Default, or
  - a profile Orca **creates and manages** per repo, or
  - one per worktree/workspace.
- Managed profiles have an `owner {kind:'repo'|'worktree', id}` and are deleted when their owner is removed.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/shared/browser/profiles/browser-profile-scope.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/sessions/profiles/browser-managed-session-profiles.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/profiles/BrowserProfileScopeSetting.tsx`

### ORCA-15 Per-worktree tab scoping
- Browser tabs (`BrowserWorkspace` → pages) belong to a worktree. Switching worktree restores that worktree's tabs and scroll positions.
- A "Floating workspace" holds tabs that are not tied to a repo.
- Tabs persist in the saved session, including viewport preset, profile, partition and document location.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/renderer/src/store/slices/browser/create-browser-slice.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/store/slices/browser/tabs/browser-tab-actions.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/store/slices/browser/hydration/browser-hydration-actions.ts`

### ORCA-16 Route partitions (per execution host)
- Pages for a remote host (SSH, WSL, paired server) get their own partition:
  - name: `persist:orca-browser-v1-<sha256(orcaProfileId, browserProfileId, authorityConnectionIdentity, executionHostIdentity)>`
  - the binding is persisted with a fingerprint
  - the partition is retired or deleted when the host goes away
- Remote cookie jars never mix with local ones.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/routing/partitions/browser-route-identity.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/routing/partitions/browser-route-partition-binding-store.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/routing/sessions/browser-route-session-registry.ts`

### ORCA-17 Browser identity (User-Agent mode)
- **What the user does:** Settings › Browser › Browser identity, with two modes:
  - **Native** (default): Electron's UA minus the Orca token.
  - **Cleaned**: Chrome-shaped UA, with Orca and Electron tokens removed.
- An app restart is required. CLI: `orca browser identity get|set`.
- **Per-site overrides:**
  - Google sign-in hosts always get Electron's own UA.
  - Microsoft Teams gets the UA without the Electron token, in the request header only.
  - Chase, including its iframes, gets the Cleaned UA. Coupang, Danawa and SSG get it only for top-level pages, since they 403 an Electron UA. The docs add that this does not apply when the tab uses a mobile device preset (`/home/eltmon/Projects/orca/src/shared/browser/identity/browser-site-hosts.ts`).
- The outgoing `User-Agent` request header is replaced case-insensitively for these auth requests, including cross-host subresources whose referrer is an auth document (`/home/eltmon/Projects/orca/src/main/browser/identity/requests/browser-user-agent-request-headers.ts`). I saw no separate rewriting of `Sec-CH-UA` client hints.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/identity/browser-site-user-agent.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/identity/mode/browser-identity-mode-store.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/BrowserUserAgentSetting.tsx`

### ORCA-18 Per-site permissions
- **Permissions handled:** camera, microphone, location, notifications, clipboard, midi, window-management, idle-detection, local-network, and external-app (protocol handler) permissions.
- **Behaviour:**
  - The page shows a prompt with allow/block, and the decision is remembered per profile and origin.
  - Settings › Browser › Site permissions lists the decisions and can edit or reset them.
- **macOS:** camera and microphone also need the OS media-access grant (`/home/eltmon/Projects/orca/src/main/browser/site-settings/permissions/browser-media-access.ts`, darwin-only check).
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/site-settings/permissions/browser-session-permission-handlers.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/site-settings/permissions/browser-site-permission-store.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/BrowserSitePermissionsSetting.tsx`

### ORCA-19 Per-site display: zoom and color scheme
- **Zoom:**
  - Zoom in/out/reset comes from the toolbar menu, Cmd/Ctrl+wheel (`/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/input/browser-guest-wheel-zoom.ts`), and the agent RPC `browser.zoom`.
  - Zoom is remembered per site.
  - **Default zoom** setting for new tabs.
- **Appearance:** Default/Light/Dark forces `prefers-color-scheme` per site through CDP `Emulation.setEmulatedMedia`. It is applied before document scripts run.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/site-settings/display/browser-site-display-controller.ts`
  - `/home/eltmon/Projects/orca/src/shared/browser/site-settings/browser-page-zoom.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/BrowserDefaultZoomSetting.tsx`

---

## D. Agent control of the browser (CLI → runtime RPC → agent-browser → CDP proxy → the user's tab)

**No MCP tools expose the browser.** I searched `/home/eltmon/Projects/orca/src/main/mcp-servers/**` and `/home/eltmon/Projects/orca/src/cli/specs/mcp.ts` and found none. The agent surface is:
- the **`orca` CLI**: `orca`, `orca-dev`, or `orca-ide` on Linux, so it doesn't collide with the GNOME `orca` screen reader;
- the bundled skill guide that teaches it: `/home/eltmon/Projects/orca/skills/orca-cli/SKILL.md` is a stub, and `orca skills get orca-cli` loads `/home/eltmon/Projects/orca/skill-guides/orca-cli/references/browser.md`.

Settings › Browser › **Agent browser use** installs that skill so agents learn to use the browser (`/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/use/BrowserUsePane.tsx`).

### ORCA-20 Same-tab control architecture
- **Command path:**
  1. `orca <cmd>` sends JSON-RPC to the runtime (`browser.*` in `/home/eltmon/Projects/orca/src/main/runtime/rpc/methods/browser/browser-core.ts` and siblings).
  2. `/home/eltmon/Projects/orca/src/main/runtime/browser/commands/browser-commands.ts` handles it.
  3. `AgentBrowserBridge` (`/home/eltmon/Projects/orca/src/main/browser/agent-browser/agent-browser-bridge.ts`) queues commands per page.
  4. The bridge spawns the bundled `agent-browser-<platform>-<arch>[.exe]` binary (`/home/eltmon/Projects/orca/src/main/browser/agent-browser/helper-process/agent-browser-binary.ts`) with `--session <name>` and `AGENT_BROWSER_CDP=<ws endpoint>`.
  5. That endpoint is a token-protected loopback WebSocket served by **`CdpWsProxy`** (`/home/eltmon/Projects/orca/src/main/browser/cdp/transport/cdp-ws-proxy.ts`).
  6. The proxy emulates target discovery and sessions and forwards to **`webContents.debugger`** of the visible guest (`/home/eltmon/Projects/orca/src/main/browser/cdp/debugger/*`).
- **What the proxy does natively instead of forwarding:**
  - Screenshots use `capturePage`, because raw CDP capture can hang on guests.
  - PDF uses native `printToPDF`.
  - Reload is native, because CDP reload can destroy guest targets during process swaps.
  - Input is routed to the correct frame, including cross-site iframes and file choosers.
- **Same tab:** the agent drives the **same** tab the user sees.
  - With no `--page`, the target is the worktree's current tab. It stays the agent's tab for about 20 s after its last command, then follows the user's selection.
  - `--page <browserPageId>` pins a tab.
  - `tab create` and `tab switch` never change the user's visible tab unless `--focus` is given.
- **Guarded passthrough:** raw `exec` refuses agent-browser commands that would leave the page: `connect`, `tab`, `window`, `close`, `stream`, `auth`, `mcp`, `set viewport|device`, `click --new-tab`, and global options (`/home/eltmon/Projects/orca/src/main/browser/agent-browser/protocol/agent-browser-passthrough-arguments.ts`).
- **Unused code:** `/home/eltmon/Projects/orca/src/main/browser/cdp/commands/cdp-bridge.ts`, together with `cdp-bridge-command-set.ts`, `cdp-page-commands.ts` and `/home/eltmon/Projects/orca/src/main/browser/cdp/snapshots/snapshot-engine.ts`, is a direct-CDP command set with an `Accessibility.getFullAXTree` snapshot engine.
  - An uncapped grep over `src` for `CdpBridge`, `cdp-bridge'` and `cdp-page-commands'` finds only references inside that same cluster. No module outside it imports `CdpBridge`, statically or dynamically.
  - Startup builds only `AgentBrowserBridge`, with a dynamic `import()` (`/home/eltmon/Projects/orca/src/main/startup/main-process-ready-runtime.ts`).
  - So snapshots and `@eN` refs come from **agent-browser's own snapshot**, with a DOM fallback in `/home/eltmon/Projects/orca/src/main/browser/agent-browser/observation/agent-browser-snapshot-dom-fallback.ts`. The cluster is dead code or kept for legacy use.
- **Platform:** all. The agent-browser binary ships per platform and arch.

### ORCA-21 Agent command set (typed CLI commands)
Source: `/home/eltmon/Projects/orca/src/shared/browser/automation/orca-browser-cli-commands.ts`, `/home/eltmon/Projects/orca/src/cli/specs/browser-basic.ts`, `/home/eltmon/Projects/orca/src/cli/specs/browser-advanced.ts`, handlers in `/home/eltmon/Projects/orca/src/cli/browser/*.ts`.
- **Navigation and capture:**
  - `goto`, `back`, `forward`, `reload`
  - `snapshot`: accessibility tree with `@eN` refs. Flags: `--interactive`, `--delta` (diff since the last delta), `--full`, `--selector`, `--depth`, `--compact`, `--urls`.
  - `screenshot`: image of the viewport in CSS pixels, PNG by default (`--format png|jpeg`). `--annotate` labels each control with its ref; `--if-changed` saves nothing when the page looks the same.
  - `full-screenshot`, `pdf`, `eval`
  - `scroll`
  - `wait`: `--text`, `--url`, `--selector`, `--load load|networkidle`, JS condition, timeout
- **Interaction:**
  - `click`, `dblclick`
  - `fill`, with `--value-stdin` for secrets
  - `type` (real key events), `inserttext` (no key events)
  - `select`, `check`, `uncheck`, `focus`, `clear`, `select-all`
  - `keypress`, `hover`, `drag`
  - `upload`: works on a file input **or** the button that opens a picker, in any frame. Orca intercepts the file chooser.
  - `scrollintoview`
  - `get text|html|value|url|title|count|box`, `is visible|enabled|checked`
  - `mouse move|down|up|wheel`, and at HEAD **`mouse click --x --y`** (viewport CSS pixels, same as screenshots)
  - At HEAD, element commands (click, dblclick, fill, select, check, uncheck, focus, clear, select-all, hover, upload, scrollintoview, get, is) also accept **`--selector '<css>'` or `--selector 'xpath=//…'`**. Pointer actions dispatch trusted input.
  - `snapshot` lists clickable items that have no href and no accessibility ref (icon-only items), with ready-made `--selector` values (`/home/eltmon/Projects/orca/src/main/browser/agent-browser/observation/agent-browser-snapshot-dom-fallback.ts`).
  - `find` (semantic locator plus an action)
  - `download`, `highlight`
- **Tabs:**
  - `tab list|show|current|switch|create|close`
  - `tab create --split right|left|down|up`, `--focus`, `--headless`, `--profile`
  - `tab annotations` (see ORCA-2)
  - `open-url --url <url>`: opens a URL on the paired client hosting this terminal. `orca <http(s)-url>` is shorthand, so `orca` can be `BROWSER`.
  - `exec "<raw agent-browser command>"`, for example `exec "read"` returns the page as Markdown
- **Profiles:** `tab profile …` (see ORCA-13).
- **Cookies:** `cookie get|set|delete`.
- **Capture and network:**
  - `capture start|stop` runs agent-browser `network har start|stop`.
  - `console` reads console entries; `network` lists network requests.
  - `intercept enable [patterns]` runs `network route`. `intercept disable` and `intercept list` also exist. Per-request continue/block is a **TODO** in the code.
- **Environment:**
  - `viewport` with w/h/scale/`--mobile`
  - `set device <name>` (touch emulation and `pointer: coarse`, reset on each navigation)
  - `geolocation`, `set offline`, `set headers`, `set credentials` (HTTP auth), `set media` (prefers-color-scheme etc.)
  - `clipboard read|write`, `dialog accept|dismiss`
- **Storage:** `storage local|session get|set|clear`.
- **Extensions:** `extension list`, `extension reload` (unpacked).
- **Identity:** `browser identity get|set`.
- **Shorthand:** `orca <http(s)-url>` works, so `orca` can be the `BROWSER` env var for headless terminals.

### ORCA-22 Action effects and safety rails
- **Effects:** every action waits for the page to settle and returns `result.effects` (`/home/eltmon/Projects/orca/src/main/browser/agent-browser/observation/agent-browser-action-effects.ts`):
  - url/title changes
  - `newTabs` and popups opened or blocked
  - downloads started
  - `consoleErrors`
  - a pending `passkeyRequest`
  - `blockedPrint`
  - `page`: "unchanged", or the snapshot lines that changed
  - `loading` and `settled` flags
- **`--expect-url`:** the command runs only if the tab's exact URL matches. The check repeats before each step; a mismatch gives `browser_expected_url_mismatch` with `mayHaveStarted`.
- **Dialogs:** a JS dialog raises `browser_dialog_opened`. A file picker is auto-closed and raises `browser_file_chooser_opened`, so the OS dialog never covers the user's screen.
- **Popups:** popup windows appear as `popup-<n>` pages with `openerBrowserPageId`, and the agent can drive them.
- **Focus guard:** agent input never steals the user's keyboard focus. The pane is asked to hold focus during agent presses, and input is refused while the user is composing with an IME (`browser_user_composing`). Files: `/home/eltmon/Projects/orca/src/main/browser/cdp/input/agent-input-focus-guard.ts`, `/home/eltmon/Projects/orca/src/main/browser/cdp/input/agent-input-injection.ts`.
- **Password masking:** password fields, including CSS `text-security` glyphs, are masked in accessibility snapshots. The check fails closed (`/home/eltmon/Projects/orca/src/main/browser/cdp/snapshots/password-ax-mask.ts`).
- **Withheld page text:** some features register pages whose text must never come back in an action's effects, such as a dialog showing a secret the agent may click but must not read (`/home/eltmon/Projects/orca/src/main/browser/agent-browser/agent-browser-withheld-page-text.ts`).
- **Passkeys:** agents cannot complete passkey or OS-auth prompts. They can dismiss them with `dialog dismiss` (see ORCA-33).
- **Error codes:** `browser_no_tab`, `browser_stale_ref`, `browser_element_not_interactable`, `browser_tab_not_found`, `browser_host_unavailable`, `browser_focus_guard_unavailable`.

### ORCA-23 Agent presence: animated cursor, tab badge, viewport follow
- **Cursor:** when an agent drives a page, the renderer draws an **animated agent cursor and glow** over it. Motion is spring-planned and moves to each pointer target before the input lands. This works for webviews and streamed frames.
- **Badge:** the tab strip badges agent-driven pages and records which chat or SSH host drove them.
- **Viewport:** the pane resizes its page box to the agent's emulated viewport.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/agent-cursor/use-browser-agent-cursor.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/page-activity/browser-agent-activity.ts`
  - `/home/eltmon/Projects/orca/src/preload/api/browser/browser-agent-presence-api.ts`

### ORCA-24 Desktop browser bridge (agents on SSH hosts drive the desktop's browser)
- An agent running in an SSH workspace calls `orca` on the remote host. The command reaches this desktop over the bridge and runs against the desktop's tab for that workspace.
- Uploads are staged from the host, and downloads stay on the host. Results are audited by origin and outcome only. Tabs show which host is controlling them, and a "remote host control" notice appears in the UI.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/desktop-browser-bridge/desktop-browser-bridge-executor.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/desktop-browser-bridge/desktop-browser-bridge-manager.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/remote-host-control/RemoteHostBrowserControlNoticeHost.tsx`

### ORCA-25 Headless and server browser tabs
- `orca serve` and headless hosts keep saved browser tabs and start them lazily, in hidden offscreen BrowserWindows. On Linux this needs Xvfb.
- `tab create --headless` opens a page nobody sees.
- Server-hosted pages run without any desktop attached, so they suit long or unattended automation.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/runtime/browser/headless/serve-browser-tabs.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/backends/offscreen-browser-backend.ts`

---

## E. Localhost preview, remote hosts, network routing and tunnels

There are **no public internet tunnels** (no ngrok-style sharing). I checked `network/tunnels`: it carries a private framed TCP tunnel between Orca peers, used only to give remote-workspace browser pages the remote host's network.

### ORCA-26 Localhost dev-server preview and ports
- **Opening local servers:**
  - Links clicked in the terminal, markdown or editor open in the worktree's browser (see ORCA-42). `localhost` and `*.localhost` URLs are recognized, and wildcard binds such as `0.0.0.0` are treated as loopback (`/home/eltmon/Projects/orca/src/shared/browser/navigation/loopback-browser-url.ts`).
  - The **new tab page** lists the workspace's running ports and dev servers, plus workspace cards with PR/check status (`/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/new-tab/BrowserNewTabPage.tsx`).
- **`orca ports [--worktree] [--all]`** lists the listening ports Orca tied to a workspace. Each row has pid, processName, connectHost, `advertisedUrl` (when the dev server printed one), and `owner.confidence` (cwd or command).
- **Localhost worktree labels** (Settings, off by default) open workspace ports as `<label>.orca.localhost:<port>`. A loopback **reverse proxy in main** forwards to the real port and preserves Host/forwarded-host for frameworks such as Next.js Server Actions. Targets are restricted to loopback or the workspace's live ports, so tabs for the same port in different worktrees are distinguishable.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/ports/workspace-labels/localhost-worktree-label-proxy.ts`
  - `/home/eltmon/Projects/orca/src/main/ipc/ports/localhost-worktree-labels.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/lib/browser/navigation/http-link-localhost-route.ts`

### ORCA-27 SSH workspace browsing through the SSH host
- **Setting:** "Browse through SSH workspace hosts": SSH host vs This device. Default is **on**, because `browserSshWorkspaceRoutingEnabled !== false`. Individual targets can opt out through `browserSshWorkspaceRoutingDisabledTargetIds` (`/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/routing/BrowserSshWorkspaceRoutingSetting.tsx`). When on, pages for an SSH workspace send all HTTP(S), WebSocket and DNS traffic from the **SSH host**, so `localhost:3000` reaches the remote dev server.
- **Mechanism:**
  1. Each route partition gets `session.setProxy({proxyRules:'socks5://127.0.0.1:<port>', proxyBypassRules:'<-loopback>'})`, verified with `resolveProxy`.
  2. The local SOCKS5 server feeds either an `ssh2` `forwardOut` (direct-tcpip) or a system `ssh -D` dynamic forward.
  3. When the host refuses forwarding beyond loopback, Orca **installs and launches a small Node relay** on the host. The relay needs Node 18+, or uses orcad's pinned runtime, and carries tunnel frames over the SSH channel's stdio.
- **Egress probe:** a probe checks the host's forwarding policy once per route.
- **When off:** pages browse from this device. An Orca tab for an SSH link then uses this device's network.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/network/execution-routes/ssh-browser-network-execution-route.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/routing/local-host-partitions/local-ssh-browser-route.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/network/execution-routes/browser-network-relay-launch.ts`
- **Platform:** the SSH host must be POSIX (`/bin/sh`) for the relay.

### ORCA-28 WSL workspace browsing
- WSL-hosted workspaces get a route partition whose egress goes through a relay process inside the distro, so pages reach the distro's localhost.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/network/execution-routes/wsl-browser-network-execution-route.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/routing/local-host-partitions/wsl-host-browser-route-partition.ts`
- **Platform:** Windows only.

### ORCA-29 Paired Remote Orca Server pages: client-hosted vs server-streamed
- **Setting:** Settings › Browser › Remote server workspaces: **This device** (default) or **Server (streamed)**. It applies to new pages only.
- **Client-hosted** (renders on this desktop):
  - Local `<webview>`, with network through the server over the `network.browserTunnel` RPC: SOCKS5 → framed tunnel, with credit and flow control, 64 KB frames and heartbeats.
  - Uploads and downloads are staged on the server.
  - The server's agent commands are executed by the desktop through the client-host command and lease protocol (`/home/eltmon/Projects/orca/src/main/browser/client-hosts/**`, `/home/eltmon/Projects/orca/src/main/runtime/browser-host/**`).
  - If the desktop is offline, commands return `browser_host_unavailable`.
- **Server-streamed:**
  - The page renders in the server's offscreen browser and streams to the desktop as a CDP screencast (ORCA-40).
  - Desktop input is forwarded: mouse, wheel, keyboard, IME/paste, select popups, context menus, file drop, find, zoom, print, JS dialogs.
  - Code: `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/stream-remote/*`.
- **Moving and recovering pages:**
  - **"Open on this computer" / "Open on <host>"** moves a page between placements (`/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/navigate/device-move`).
  - **"Reopen on server"** recovers a client-hosted page that failed to start.
- **Egress indicator** in the toolbar: "Browsing through <host>", "Browsing from this device, not <host>", "Browsing on <host>", with a link to Routing settings.
- **Security:**
  - Loopback destinations dial the **host's own** loopback directly.
  - Cloud metadata endpoints and Orca's own listeners are refused (`/home/eltmon/Projects/orca/src/main/browser/network/execution-routes/browser-network-execution-route.ts`).
  - On route partitions, WebRTC is forced to `disable_non_proxied_udp` so it cannot leak the local IP (`/home/eltmon/Projects/orca/src/main/browser/network/egress/browser-route-webrtc-policy.ts`).
  - At HEAD, local profiles also keep each guest's WebRTC IP policy aligned with the session's proxy state. They re-check after wake, unlock or network return (`/home/eltmon/Projects/orca/src/main/browser/network/egress/local-browser-webrtc-policy.ts`).
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/network/tunnels/browser-network-tunnel-session.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/network/tunnels/remote-browser-socks-server.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/routing/sessions/browser-route-session-policy.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/routing/BrowserClientHostedRemoteSetting.tsx`

### ORCA-30 Upstream proxy support for tunnels
- The tunnel's outbound dial can go through an HTTP CONNECT or SOCKS5 proxy taken from the host's proxy settings.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/network/tunnels/browser-network-tunnel-proxy-selection.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/network/tunnels/http-connect-tunnel-socket.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/network/execution-routes/browser-network-proxy-settings-source.ts`

---

## F. Chrome extensions

### ORCA-31 Chrome extension support (Manifest V3 only)
- **Setting:** "Browser extensions", **default on**, toggles live without a restart. Extensions apply to **local** browser profiles and load per profile, with enable and disable per profile.
- **Install sources:**
  - **Chrome Web Store:** installs straight from `chromewebstore.google.com` inside Orca through a store-page bridge, or with Settings "Add from Chrome Web Store". The CRX is downloaded and verified (`/home/eltmon/Projects/orca/src/main/browser/extensions/installation/browser-extension-crx.ts`).
  - **Load unpacked…** from a folder, with "Reload from folder".
  - An **install prompt** summarizes permissions.
  - **Auto-updates** run through the Web Store updater. Updates that ask for more permissions are **held** until the user clicks "Review access" (`/home/eltmon/Projects/orca/src/main/browser/extensions/web-store/browser-extension-held-updates.ts`).
- **Manifest V3 only:** MV2 is rejected with "Orca supports Manifest V3 extensions only" (`/home/eltmon/Projects/orca/src/main/browser/extensions/installation/browser-extension-worker-shim-injection.ts`). The `chrome.browserAction` alias is still kept for `action`.
- **Loading:** Electron `session.extensions.loadExtension` loads the extension. Orca adds a main-side API host and a worker shim for the service worker. The namespaces registered in `/home/eltmon/Projects/orca/src/main/browser/extensions/register-browser-extension-namespaces.ts` are: windows, tabs, webNavigation, runtime, extension, action, permissions, notifications, contextMenus, commands, privacy, cookies, scripting, webRequest, downloads, storage (relay and sync), nativeMessaging, management, declarativeNetRequest, sidePanel. Some other APIs are inert stubs, such as managed storage and omnibox events (`/home/eltmon/Projects/orca/src/preload/browser/extensions/api/browser-extension-inert-apis.ts`).
- **Implementation details** (`/home/eltmon/Projects/orca/src/main/browser/extensions/api/*`):
  - action, commands, contextMenus, cookies
  - declarativeNetRequest: a **custom DNR engine** for rule compilation, regex, header and redirect actions (`/home/eltmon/Projects/orca/src/main/browser/extensions/declarative-net-request/**`)
  - downloads (and saveAs), extension, management
  - **nativeMessaging**: host manifests are found in Orca's own folder, then Chrome's and Chromium's locations, then other Chromium browsers' folders. Windows reads the HKCU/HKLM registry; macOS reads `~/Library/Application Support/*/NativeMessagingHosts` plus system dirs; Linux reads `$XDG_CONFIG_HOME/<browser>/NativeMessagingHosts`.
  - notifications, permissions, privacy, runtime, scripting
  - **sidePanel**: a side panel docked in the browser pane
  - storage (local/sync/session relay), tabs (including `tabs.captureVisibleTab` in `tabs-capture.ts`, with a capture quota), webNavigation, webRequest, windows
  - Tabs and windows are projected from Orca's tab model.
- **Unsupported:** `identity` / `identity.email` are flagged to the user (`/home/eltmon/Projects/orca/src/shared/browser/extensions/browser-extension-unsupported-features.ts`).
- **UI:**
  - toolbar extension icons with pin/unpin
  - action popups positioned under the icon
  - extension context-menu items in the page context menu
  - the side panel dock
  - extension options pages
  - an extensions discovery tour
  - Settings › Browser › Extensions list with toggle, remove, reload and review access
- **Agent side:** `orca extension list|reload`.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/extensions/browser-extension-management.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/extensions/api-runtime/browser-extension-api-host.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/assemble-chrome/extensions/browser-extension-toolbar.tsx`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/extensions/BrowserExtensionsSection.tsx`
- **Platform:** all. On Windows, native messaging hosts run under a supervisor process.
- **Docs vs code:** the docs pages do not describe extensions at all.

---

## G. Passwords, passkeys, certificates, prompts

### ORCA-32 Built-in password manager
- **Saving:**
  - When a login succeeds, Orca offers **Save password? / Update password?**. A login counts as successful when the form goes away or a cross-document navigation happens, which matches Chrome's heuristics.
  - A key icon in the address bar keeps the offer for 5 minutes.
  - "Never for this site" is available.
  - The renderer never sees the password; main keeps it.
- **Filling:**
  - A **fill dropdown** appears on login fields.
  - Matching covers the exact origin plus the same registrable domain with the same scheme and port.
  - A fill only happens after a click on Orca's own UI, which page script cannot synthesize.
  - No password generation in v1.
- **Settings › Passwords:**
  - search the list, show/hide, edit, add with a note, delete, delete all
  - the never-save list
  - "Offer to save passwords"
  - "Ask for Touch ID before filling"
- **Import:**
  - **from Chromium browsers**: `Login Data` and `Login Data For Account` SQLite files, decrypted the same way as cookies (ORCA-6)
  - **from CSV**: Chrome, Edge, Firefox, Safari, 1Password, Bitwarden, LastPass, Dashlane and Proton Pass formats
  - Merge rules: a duplicate with the same password is skipped; a duplicate with a different password is a conflict, and the saved password is kept.
  - **There is no password export.** I found no export code.
- **Storage:**
  - One vault file per browser profile.
  - The index (sites and usernames) and each password are sealed separately through Electron `safeStorage`: macOS Keychain, Windows DPAPI, Linux libsecret/kwallet.
  - **Fails closed** when OS protection is unavailable. On Linux `basic_text`, the protection level is reported as "obfuscated".
- **Re-auth before reveal or copy:**
  - **macOS:** Touch ID through `systemPreferences.promptTouchID`, with a 5-minute grace period.
  - **Windows and Linux:** no Electron API, so the check passes without a prompt.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser-passwords/browser-password-store.ts`
  - `/home/eltmon/Projects/orca/src/main/browser-passwords/browser-password-guest-service.ts`
  - `/home/eltmon/Projects/orca/src/main/browser-passwords/browser-password-chromium-import.ts`
  - `/home/eltmon/Projects/orca/src/main/browser-passwords/browser-password-reauth.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/passwords/BrowserPasswordsSection.tsx`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/passwords/BrowserPasswordFillDropdown.tsx`

### ORCA-33 Passkeys / WebAuthn
- **USB FIDO security keys (all OSes):**
  - HID devices with the FIDO usage page `0xF1D0` are allowed, on secure origins only (https or localhost).
  - When a discoverable credential has several accounts, Orca shows an **account picker** dialog instead of silently cancelling.
- **Platform passkeys, by OS** (`/home/eltmon/Projects/orca/src/main/browser/webauthn/browser-passkey-requests.ts`, `supportsSystemPasskeys = process.platform === 'win32'`):
  - **Windows:** passkey requests go to native **Windows Hello**. While an **agent leads** the page, a request is held and not sent to the OS, because Windows Hello would take the foreground. When the agent's lead ends, held requests are cancelled so the page can offer the user a retry.
  - **macOS and Linux:** there is no platform-authenticator UI (no Touch ID or iCloud Keychain passkeys). A page waiting on a passkey shows a banner: "<host> is waiting for a passkey", with **Cancel passkey** and **Open in browser**.
- **Page-side hooks:** a session preload hooks `navigator.credentials` in every frame to report pending requests, since Electron reports none (`/home/eltmon/Projects/orca/src/preload/browser/passkeys/browser-passkey-request-watch.ts`).
  - On macOS and Linux, conditional (autofill) mediation and hybrid/QR are reported as unsupported, because Electron has no UI for them. On Windows, Windows Hello also handles phone QR passkeys.
  - A cancel resolves through the page's own "user cancelled" path.
- **Agents:** `passkeyRequest` appears in effects and snapshots with the message "<origin> is waiting for a passkey or security key, which you can't provide…". `orca dialog dismiss` cancels the request.
- **Docs vs code:** the docs at HEAD (`/home/eltmon/Projects/orca/docs/site/content/docs/browser/profiles.mdx`) match: Windows Hello on Windows (platform passkeys, security keys, phone QR); a banner on macOS and Linux; USB keys work everywhere. The older docs at `3a66083ecbd` said platform passkeys were unavailable on every OS.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/webauthn/browser-webauthn-access.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/webauthn/browser-webauthn-account-picker.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/webauthn/browser-passkey-requests.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/prompts/browser-system-dialogs.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/assemble-chrome/feedback/BrowserPasskeyRequestBanner.tsx`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/page-prompts/browser-webauthn-account-dialog.tsx`

### ORCA-34 Certificate errors
- A failed TLS certificate shows an interstitial. "Proceed" records a per-session certificate exception for that certificate identity.
- RPC: `browser.certificate.proceed`.
- The mobile app has a matching flow in `/home/eltmon/Projects/orca/mobile/src/browser/certificate/mobile-browser-certificate-proceed.ts`.
- **Key file:** `/home/eltmon/Projects/orca/src/main/browser/certificate-trust/browser-certificate-trust-controller.ts`

### ORCA-35 Page prompts
- **Prompts covered:**
  - JavaScript `alert`, `confirm`, `prompt`
  - `beforeunload` (leave-page) checks
  - HTTP Basic/Digest auth
  - external-protocol app launch: `mailto:`, `slack:` and similar, with Chrome's denied schemes refused and decisions remembered per site
  - site permission prompts
  - extension install prompts
- All of them render as Orca UI over the page instead of native dialogs.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/prompts/browser-page-prompts.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/prompts/browser-javascript-dialogs.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/prompts/browser-http-auth-prompt.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/prompts/browser-external-app-launch.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/page-prompts/browser-page-prompts.tsx`

### ORCA-36 Print and PDF
- `window.print()` is decided synchronously by a session preload (`/home/eltmon/Projects/orca/src/preload/browser-system-dialogs.ts`):
  - On an ordinary local page the user drives, print goes ahead *(inferred: native print dialog)*.
  - On an **agent-led** page, print is refused and reported to the agent as `blockedPrint`; the agent should run `orca pdf` instead.
  - On a **server page**, which has no screen, the print is rendered to a PDF and held up to 5 minutes for the devices streaming it to read and save.
- `pdf` uses Electron `printToPDF`.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/prompts/browser-print-viewers.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/cdp/commands/cdp-print-to-pdf.ts`

---

## H. Downloads, DevTools, console and network

### ORCA-37 Downloads shelf
- **Shelf UI:** a shelf under the toolbar shows active and recent downloads with progress and pause state ("Saved to <place>"). Actions: Cancel, Open, Show in folder, Dismiss.
- **Destination:** the downloads folder, with unique-name reservation. Pages driven over SSH may not write host-chosen files into the desktop's Downloads.
- **Remote downloads:** downloads from remote client-hosted pages stay on the remote host. Server-streamed downloads can be copied to this desktop (`browser.downloadCopyStream`).
- **Agents:** `download`, plus a `downloads` effect on actions.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/manager/downloads/browser-manager-download-lifecycle.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/downloads/browser-download-destination.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/navigate/browser-page-download-list.tsx`

### ORCA-38 DevTools
- **Opening:** "Open browser devtools" in the toolbar menu, or "Inspect" in the page context menu.
- **Docking:** DevTools docks **inside the pane** (Dock to right, Dock to bottom, Close). It runs in a native view that the renderer positions, because a `<webview>` cannot host the DevTools frontend on Electron 43.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/devtools/browser-guest-devtools-dock.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/devtools-dock/BrowserDevToolsDock.tsx`
- **Docs vs code:** the settings doc's "Devtools opt-in" and "Design Mode defaults" have no matching settings in `/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/`. These look stale.

### ORCA-39 Console and network capture
- There is **no** separate user-facing console or network panel; users use DevTools.
- For agents:
  - `console` reads console entries through agent-browser.
  - `network` lists requests.
  - `capture start|stop` records a HAR.
  - `intercept` routes requests.
  - Actions also report `consoleErrors`.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/agent-browser/agent-browser-bridge.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/agent-browser/observation/agent-browser-log-entries.ts`

---

## I. Screencast streaming and mobile

### ORCA-40 CDP screencast streaming engine
- **Capture:** a page is captured with CDP `Page.startScreencast` and sent to viewers as **binary frames**: a header followed by JPEG or PNG data.
- **Viewers:** desktop streamed pages and the phone app.
- **Lanes:** one "lane" per quality and size budget.
- **Binary control channel:** ack and viewport updates also travel as binary control messages at HEAD (`encodeBrowserScreencastAck`, `encodeBrowserScreencastUpdateViewport`).
- **Flow control:**
  - frame pacing and frame credit/ack (`browser.screencast.ack`)
  - motion-adaptive quality
  - viewport fit and emulated device metrics per viewer, so a phone can ask for a mobile viewport
  - ghost-subscriber eviction
- **Driving:** a single driver lock, so the "Mobile is driving this browser" overlay appears on the desktop, plus "reclaim for desktop".
- **No video recording:** this is a live stream only. I searched for MediaRecorder, webm and record commands and found none.
- **RPC:** `browser.screencast`, `.ack`, `.unsubscribe`, `.reclaimForDesktop`.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/cdp/screencast/browser-screencast-stream.ts`
  - `/home/eltmon/Projects/orca/src/main/runtime/browser/screencast/browser-screencasts.ts`
  - `/home/eltmon/Projects/orca/src/shared/browser/screencast/browser-screencast-protocol.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/assemble-chrome/feedback/BrowserMobileDriverOverlay.tsx`

### ORCA-41 Mobile app browser pane (React Native / Expo)
- **What the user does on the phone (strings re-extracted at HEAD `41c29d6f00a`):**
  - view and drive a desktop or server page from a bottom bar: Back, Forward, Reload/Stop, an address field ("Search or enter address"), and More
  - the **More** page menu has: **Desktop site** (toggles the screencast view mode between the phone-sized responsive viewport and the desktop layout), Copy link, Open in system browser (`/home/eltmon/Projects/orca/mobile/src/browser/pane-view/use-mobile-browser-page-menu.ts`)
  - touch mapped to mouse, plus wheel
  - "Type on page" live typing with an input queue, page keys with modifiers ("{modifier} {key}"), and hide keyboard
  - JS dialogs ("<origin> says"), HTTP auth sign-in
  - permission prompts: camera, microphone, location, notifications, clipboard, MIDI, local files
  - certificate "Proceed anyway (unsafe)"
  - external-link sheet ("Open this <scheme> link on this device?")
  - load failure with retry and reconnect
  - "Showing on <device>" and "<device> is offline" states
  - profile picker (`/home/eltmon/Projects/orca/mobile/src/session/tabs/MobileBrowserProfilePicker.tsx`)
- **Docs vs code:** `/home/eltmon/Projects/orca/docs/site/content/docs/mobile.mdx` still describes a "Web / Mobile switch". At HEAD that switch (`MobileBrowserViewModeSwitch.tsx`) is deleted, and the same choice is the **Desktop site** item in the More menu.
- **Mechanism:** subscribes to the screencast (ORCA-40) over the paired connection, with a binary screencast grant. Commands go through the mobile browser command RPC.
- **Key files:**
  - `/home/eltmon/Projects/orca/mobile/src/browser/MobileBrowserPane.tsx`
  - `/home/eltmon/Projects/orca/mobile/src/browser/screencast/use-mobile-browser-stream.ts`
  - `/home/eltmon/Projects/orca/mobile/src/browser/page-interaction/use-mobile-browser-interactions.ts`
  - `/home/eltmon/Projects/orca/mobile/src/browser/pane-view/MobileBrowserBottomBar.tsx`
  - `/home/eltmon/Projects/orca/mobile/src/session/tabs/MobileBrowserProfilePicker.tsx`
  - `/home/eltmon/Projects/orca/mobile/src/settings/browser-settings-screen.tsx`
- **Platform:** iOS and Android. A web build exists too, per the `*.web.ts` variants.

---

## J. Browser chrome: tabs, address bar, history, navigation, etc.

### ORCA-42 Link routing into the browser
- **Setting:** Settings › Browser › Link Routing chooses whether http(s) links from the terminal, markdown and editor open in Orca's browser or the system browser.
- **Hold Shift… modifier:** inverts the choice for one click (`⇧⌘-click` on macOS, `Shift+Ctrl+click` on Windows/Linux).
- **Where a link opens:**
  - First, an existing page in the same workspace, host and profile that already shows that URL.
  - Next, a new tab in a visible browser pane: the focused one, else the most recently used.
  - Otherwise, a new split opens beside the source pane.
  - There is also a background-open option.
- **Terminal link actions popover:** on by default.
- **Remote runtimes:** paired runtimes and SSH links follow the same rules.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/renderer/src/lib/browser/navigation/http-link-routing.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/lib/browser/navigation/browser-link-open.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/routing/BrowserLinkRoutingSetting.tsx`

### ORCA-43 Tabs and panes
- **Tabs:**
  - Per-worktree tab strip with favicon, title and loading state.
  - `Cmd-T` opens a new tab; `Cmd-Shift-T` reopens the last closed tab.
  - Tabs can be dragged into split panes.
  - Browser panes coexist with terminals, editors and diffs in the split layout.
  - Agent-driven tabs get a badge.
  - Per-tab **audio mute**, which persists even after the page is freed.
- **Popups:**
  - `target=_blank` links and unnamed `window.open` popups become new Orca tabs in the opener's profile.
  - Named and OAuth-style popups stay real child windows, so the opener relationship keeps working.
  - Page-initiated tab creation has a budget.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/renderer/src/store/slices/browser/tabs/browser-tab-actions.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/popups/browser-popup-new-tab-intent.ts`
  - `/home/eltmon/Projects/orca/src/preload/api/browser/browser-tab-audio-api.ts`

### ORCA-44 Address bar (omnibox)
- **Suggestions:** up to 8, drawn from:
  - history, ranked by visit count and recency
  - inline completion
  - "switch to tab" when the URL is already open
  - workspace documents
  - a search suggestion
- **Editing:** remove a history row from the dropdown; `Mod+L` focuses the bar.
- **Search:** non-URL text searches with the default engine: Google (default), DuckDuckGo, Bing, or Kagi (with a private Kagi session-link token). A `?` prefix in the + field forces a search.
- **Chips:** show the host and route, the egress indicator, and the load progress bar.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/assemble-chrome/address-bar/BrowserAddressBar.tsx`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/assemble-chrome/address-bar/browser-address-bar-suggestions.ts`
  - `/home/eltmon/Projects/orca/src/shared/browser/navigation/browser-url.ts`

### ORCA-45 History
- Visit history is kept in the renderer store and persisted. Previewed documents are recorded too.
- A **History dialog** opens with `Mod+Y` on macOS and `Mod+H` on Windows/Linux. It supports search, per-row remove with Undo, and clear.
- The new tab page lists "Suggested" and "This workspace" entries.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/renderer/src/store/slices/browser/history/browser-history-actions.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/history/BrowserHistoryDialog.tsx`
- **Bookmarks: not implemented.** I searched the browser-pane, browser store and shared/browser code; "bookmarks" appears only as an extension permission label.

### ORCA-46 New tab page and home page
- **New tab page:** workspace cards with PR, checks and agents-running status; running servers and ports for the workspace; suggested history; the cookie-import hint.
- **Setting:** "Default home page" (URL or blank).
- **Key files:**
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/new-tab/BrowserNewTabPage.tsx`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/BrowserHomePageSetting.tsx`

### ORCA-47 Navigation controls
- **Back/forward:** `Mod+[` and `Mod+]` on macOS, `Alt+←` and `Alt+→` on Windows/Linux.
- **Reload, hard reload, stop:** reload is `Mod+R` and hard reload (cache bypass) is `Mod+Shift+R`. Right-click or long-press the reload button for a menu.
- **Load-failure overlay:** error copy with automatic retry.
- **Stall detection:** a navigation-stall watchdog and a load-stall status.
- **Link status bubble:** shows the hovered URL.
- **beforeunload:** handled.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/assemble-chrome/toolbar/browser-navigation-control-row.tsx`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/navigate/browser-load-failure-overlay.tsx`
  - `/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/manager/navigation/browser-navigation-stall-watchdog.ts`
  - Keybindings: `/home/eltmon/Projects/orca/src/shared/keybindings/definitions-core-2.ts`, `/home/eltmon/Projects/orca/src/shared/keybindings/definitions-core-3.ts`

### ORCA-48 Find in page
- `Mod+F` opens a find bar that uses `webview.findInPage`, with next/previous and a match count.
- Streamed pages have their own remote find. RPC: `browser.findInPage` and `stopFindInPage`.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/assemble-chrome/find/BrowserFind.tsx`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/stream-remote/use-remote-browser-page-find.ts`

### ORCA-49 Zoom (see also ORCA-19)
- Zoom in, out and reset from the toolbar menu, with Cmd/Ctrl+wheel, per site.
- A default zoom applies to new tabs.

### ORCA-50 Viewport-size emulation (responsive presets)
- **Presets** in the toolbar "Viewport Size" menu:

  | Preset | Size |
  |---|---|
  | Mobile S | 320×568 |
  | Mobile M | 375×667 |
  | Mobile L | 425×812 |
  | Tablet | 768×1024 |
  | Laptop | 1024×768 |
  | Laptop L | 1440×900 |
  | Desktop | 1920×1080 |

- Uses CDP `Emulation.setDeviceMetricsOverride` and `clearDeviceMetricsOverride`, plus `Emulation.setTouchEmulationEnabled` for touch (verified in `/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/manager/viewport/browser-manager-viewport.ts`). The page sees real `innerWidth` and media queries. The preset persists per page.
- Agents use `viewport` and `set device` (touch emulation).
- **Key files:**
  - `/home/eltmon/Projects/orca/src/shared/browser/guest-lifecycle/browser-viewport-presets.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/manager/viewport/browser-manager-viewport.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/cdp/input/guest-touch-emulation.ts`

### ORCA-51 Page context menu
- **Items:**
  - Add to Dictionary, plus spelling suggestions (`replaceMisspelling`)
  - Undo, Redo, Cut, Copy, Paste, Paste as Plain Text, Select All
  - Open Link in Orca Browser, Open Link in Default Browser, Copy Link Address
  - Save Image, Copy Image, Copy Image Address
  - Back, Forward, Reload
  - Open Page in Default Browser, Copy Page URL
  - Inspect
  - extension context-menu items
- **Key files:**
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/assemble-chrome/context-menu/browser-page-context-menu-items.tsx`
  - `/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/input/browser-guest-context-menu.ts`

### ORCA-52 Toolbar menu
- **Items (re-extracted at HEAD):** the "Annotate, grab or draw" button (its right-click and ⋯ menus list Grab page element / Annotate / Draw on screenshot), Back, Forward, Reload, Hard Reload, Find on page, History, Zoom (in/out/reset), Appearance (Default/Light/Dark), Viewport Size, Open in default browser, Open browser devtools, Browser Settings…, and while annotating: Copy all notes, Clear notes, Done (Esc).
- Tools fold into the menu as the pane narrows.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/assemble-chrome/toolbar/browser-chrome-toolbar.tsx`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/assemble-chrome/toolbar/BrowserToolbarMenu.tsx`

### ORCA-53 Local HTML and document preview, and Share as artifact
- **Preview:** workspace files such as local HTML open in a browser page through the custom privileged scheme **`orca-preview:`**. It uses an isolated session with per-file grants, blocks outbound requests that could leak data, and supports ranged reads and directory access.
- **Conversion:** the address bar converts between a document page and a URL page.
- **Share as artifact:** mints a public view link through the user's Orca account. Relative assets are not uploaded.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/document-preview/doc-preview-protocol.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/workspace-doc/HtmlDocPreview.tsx`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/describe-page/browser-artifact-upload.ts`

### ORCA-54 Drag and drop, dictation, clipboard
- **Drag and drop:** workspace files dropped onto a page become file input or drop events. Streamed pages support file drop too.
- **Dictation:** Orca's speech dictation types into the page's focused field. It handles shadow DOM and iframes, and uses `beforeinput` for rich editors.
- **Clipboard:** rich paste on streamed pages, plus agent `clipboard read|write`.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/navigate/browser-page-workspace-file-drop.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/dictation/browser-guest-dictation-text.ts`
  - `/home/eltmon/Projects/orca/src/main/ipc/browser/browser-dictation-ipc.ts`

### ORCA-55 Memory Saver and tab lifecycle
- **Memory Saver:** frees hidden pages after a set time unviewed: default **4 h**, range 1–168, measured on an awake clock. A freed page restores its back/forward list on its next use. Discard protection keeps pages with unsaved forms or active agents.
- **Urgent discard:** under critical memory pressure, Orca frees the least recently seen page that has been hidden at least 10 minutes, one per check, the way Chromium does (`/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/browser-page-urgent-discard.ts`).
- **Agent restore:** after a restart, tabs report `loaded:false`, and an agent command loads them in the background.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/shared/browser/guest-lifecycle/browser-memory-saver.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/browser-page-idle-discard.ts`
  - `/home/eltmon/Projects/orca/src/main/browser/guest-lifecycle/manager/registration/browser-guest-discard-protection.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/BrowserMemorySaverSetting.tsx`

### ORCA-56 Agent Browser Use switch and team policy
- **Setting:** Settings › Browser › **Agent browser use** (`agentBrowserUseEnabled`, **default on**). It gates every agent-originated `browser.*` RPC. When it is off, or a **team policy** disables browser use, the error is `browser_use_disabled` ("Browser Use is turned off by your team.").
- **Human viewers keep working:** manual browsing RPCs from a person's desktop, web or mobile pane stay allowed: back, forward, goto, reload, dialogs, typing, mouse.
- **Teammates:** a teammate's browser tab list is answered only from their own computers' pages (`/home/eltmon/Projects/orca/src/main/runtime/browser/tabs/teammate-own-tab-list.ts`).
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/browser/browser-team-policy.ts`
  - `/home/eltmon/Projects/orca/src/shared/browser/browser-use-settings.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/use/BrowserUseEnableSwitch.tsx`

### ORCA-57 Page recovery after restart and host loss
- Restored client-hosted pages wait in a recovery window for their host to come back. If it does not, Orca shows an "unavailable" notice that offers close or reopen.
- Guests that crash or are lost are recovered automatically, and pages resume after the system wakes.
- **Key files:**
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/host-guest/recovery/browser-page-guest-recovery.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/host-guest/recovery/restored-client-hosted-recovery-window.ts`
  - `/home/eltmon/Projects/orca/src/renderer/src/components/browser-pane/host-guest/recovery/browser-system-resume.ts`

### ORCA-58 Server (orcad) browser engine providers
- **Selection order:** on a paired server or remote host, orcad picks a browser engine for server-hosted and headless pages.
  1. The installed Orca **Electron sidecar** (offscreen pages, as in ORCA-25).
  2. Otherwise an **external Chromium** named by the `ORCA_BROWSER_EXECUTABLE` environment variable, driven by the bundled agent-browser helper.
- **Failure reasons:** `unconfigured`, `driver_missing`, `executable_not_found`, `electron_start_failed`.
- **Profiles:** external-Chromium pages have their own profile path, tab registry and password masking. Desktop-hosted pages on such a host can only take the Default profile.
- **Agent tabs:** an engine tab is visible to nobody, so it is refused unless the agent asked for one (`--headless`).
- **Key files:**
  - `/home/eltmon/Projects/orca/src/main/orcad/browser-providers/orcad-browser-provider.ts`
  - `/home/eltmon/Projects/orca/src/main/orcad/browser-providers/chromium/external-chromium-browser-process.ts`
  - `/home/eltmon/Projects/orca/src/main/orcad/browser-providers/electron/electron-serve-browser-process.ts`

---

## K. Checked and not found

| Item | Status | Where I searched |
|---|---|---|
| MCP tools for the browser | none | `/home/eltmon/Projects/orca/src/main/mcp-servers/**`, `/home/eltmon/Projects/orca/src/cli/specs/mcp.ts`. Agents use the `orca` CLI. |
| Bookmarks | none | browser-pane, browser store slices, shared/browser |
| Video or screen recording | none | MediaRecorder, webm, record commands. The screencast is live-only; HAR capture exists for network. |
| Public tunnels (ngrok-like) | none | `network/tunnels` is a peer-to-peer egress tunnel only |
| Platform passkeys on macOS and Linux (Touch ID / iCloud Keychain) | not supported; a banner is shown | Windows uses Windows Hello; USB FIDO keys work everywhere |
| Chrome App-Bound (v20) cookie decryption | not supported | reported as an `app-bound-encryption` warning |
| Password generation and password export | none | |
| Per-request intercept continue/block | TODO | `/home/eltmon/Projects/orca/src/main/browser/agent-browser/agent-browser-bridge.ts` |
| `chrome.identity` extension API | unsupported | flagged to the user |
| Settings "Devtools opt-in" / "Design Mode defaults" (named in settings docs) | no matching setting | `/home/eltmon/Projects/orca/src/renderer/src/components/settings/browser/` |

## L. Platform limits summary

| Feature | macOS | Windows | Linux |
|---|---|---|---|
| Cookie key source | Keychain `security` prompt | DPAPI via PowerShell; v20 app-bound fails | `secret-tool` (libsecret); v10 "peanuts" fallback; v11 needs keyring |
| Safari import | yes; needs Full Disk Access | n/a | n/a |
| Arc / Helium import | yes | no | no |
| Comet import | yes | yes | no |
| Password re-auth | Touch ID | none (passes) | none (passes) |
| Password vault sealing | Keychain | DPAPI | libsecret/kwallet; `basic_text` = obfuscated |
| WSL browser routes | n/a | yes | n/a |
| Headless / `orca serve` pages | yes | yes | needs Xvfb |
| Camera/mic site permission | also needs OS media access | — | — |
| `browser.annotateElement` default chord | `Mod+Shift+C` | `Alt+Shift+N` (`Ctrl+Shift+C` is terminal copy) | `Alt+Shift+N` |
| History shortcut | `Mod+Y` | `Mod+H` | `Mod+H` |
| Native messaging host lookup | `~/Library/Application Support/*` and `/Library/...` | HKCU/HKLM registry | `$XDG_CONFIG_HOME/<browser>` |

---

## Appendix: browser CLI usage strings, verbatim from `/home/eltmon/Projects/orca/src/cli/specs/browser-basic.ts` and `/home/eltmon/Projects/orca/src/cli/specs/browser-advanced.ts` (HEAD `41c29d6f00a`)

`/home/eltmon/Projects/orca/src/cli/specs/browser-page-target.ts` (`withBrowserPageTarget`) adds `--page <browserPageId>` to every page-acting command, and `--expect-url <url>` to commands that change the page or its stored state. `exec` and the open/list/configure commands get neither. Global flags include `--json`, `--worktree`, `--environment` and `--host`.

```text
orca browser identity get [--json]
orca browser identity set --mode <clean|native> [--reset] [--json]
orca open-url --url <url> [--worktree <selector>] [--json]
orca snapshot [--interactive] [--compact] [--depth <n>] [--selector <css>] [--urls] [--delta | --full] [--worktree <selector>] [--json]
orca screenshot [--format <png|jpeg>] [--if-changed] [--annotate] [--worktree <selector>] [--json]
orca click (--element <ref|selector> | --selector <css|xpath>) [--worktree <selector>] [--json]
orca fill (--element <ref|selector> | --selector <css|xpath>) (--value <text> | --value-stdin) [--worktree <selector>] [--json]
orca type --input <text> [--worktree <selector>] [--json]
orca select (--element <ref|selector> | --selector <css|xpath>) --value <value> [--worktree <selector>] [--json]
orca scroll --direction <up|down> [--amount <pixels>] [--worktree <selector>] [--json]
orca goto --url <url> [--worktree <selector>] [--json]
orca back [--worktree <selector>] [--json]
orca reload [--worktree <selector>] [--json]
orca eval --expression <js> [--worktree <selector>] [--json]
orca wait [--selector <sel>] [--timeout <ms>] [--text <text>] [--url <pattern>] [--load <state>] [--fn <js>] [--state <hidden|visible>] [--worktree <selector>] [--json]
orca check (--element <ref|selector> | --selector <css|xpath>) [--worktree <selector>] [--json]
orca uncheck (--element <ref|selector> | --selector <css|xpath>) [--worktree <selector>] [--json]
orca focus (--element <ref|selector> | --selector <css|xpath>) [--worktree <selector>] [--json]
orca clear (--element <ref|selector> | --selector <css|xpath>) [--worktree <selector>] [--json]
orca select-all (--element <ref|selector> | --selector <css|xpath>) [--worktree <selector>] [--json]
orca keypress --key <name> [--worktree <selector>] [--json]
orca pdf [--worktree <selector>] [--json]
orca full-screenshot [--format <png|jpeg>] [--worktree <selector>] [--json]
orca hover (--element <ref|selector> | --selector <css|xpath>) [--worktree <selector>] [--json]
orca drag --from <ref|selector> --to <ref|selector> [--worktree <selector>] [--json]
orca upload (--element <ref|selector> | --selector <css|xpath>) --files <path,...> [--worktree <selector>] [--json]
orca tab list [--worktree <selector|all>] [--show-profile] [--json]
orca tab show --page <id> [--worktree <selector>] [--json]
orca tab annotations [--page <id>] [--worktree <selector>] [--json]
orca tab current [--worktree <selector|all>] [--json]
orca tab switch (--index <n> | --page <id>) [--worktree <selector>] [--focus] [--json]
orca tab create [--url <url>] [--worktree <selector>] [--profile <id>] [--split <right|left|down|up>] [--headless] [--focus] [--json]
orca tab close [--index <n>] [--worktree <selector>] [--json]
orca exec --command "<agent-browser command>" [--worktree <selector>] [--json]
orca extension list [--profile <id>] [--json]
orca extension reload <extension-id> [--json] | orca extension reload --path <folder> [--json]
orca cookie get [--url <url>] [--worktree <selector>] [--json]
orca cookie set --name <n> --value <v> [--domain <d>] [--path <p>] [--secure] [--httpOnly] [--sameSite <s>] [--expires <epoch>] [--worktree <selector>] [--json]
orca cookie delete --name <n> [--domain <d>] [--url <u>] [--worktree <selector>] [--json]
orca viewport --width <w> --height <h> [--scale <n>] [--mobile] [--worktree <selector>] [--json]
orca geolocation --latitude <lat> --longitude <lon> [--accuracy <n>] [--worktree <selector>] [--json]
orca intercept enable [--patterns <glob,...>] [--worktree <selector>] [--json]
orca intercept disable [--worktree <selector>] [--json]
orca intercept list [--worktree <selector>] [--json]
orca capture start [--worktree <selector>] [--json]
orca capture stop [--worktree <selector>] [--json]
orca console [--limit <n>] [--worktree <selector>] [--json]
orca network [--limit <n>] [--worktree <selector>] [--json]
orca dblclick (--element <ref|selector> | --selector <css|xpath>) [--worktree <selector>] [--json]
orca forward [--worktree <selector>] [--json]
orca scrollintoview (--element <ref|selector> | --selector <css|xpath>) [--worktree <selector>] [--json]
orca get --what <property> [--element <ref|selector> | --selector <css|xpath>] [--worktree <selector>] [--json]
orca is --what <state> (--element <ref|selector> | --selector <css|xpath>) [--worktree <selector>] [--json]
orca inserttext --text <text> [--worktree <selector>] [--json]
orca find --locator <type> --value <text> --action <action> [--text <text>] [--worktree <selector>] [--json]
orca set device --name <device> [--worktree <selector>] [--json]
orca set offline [--state <on|off>] [--worktree <selector>] [--json]
orca set headers --headers <json> [--worktree <selector>] [--json]
orca set credentials --user <user> --pass <pass> [--worktree <selector>] [--json]
orca set media [--color-scheme <dark|light>] [--reduced-motion <reduce|no-preference>] [--worktree <selector>] [--json]
orca clipboard read [--worktree <selector>] [--json]
orca clipboard write --text <text> [--worktree <selector>] [--json]
orca dialog accept [--text <text>] [--worktree <selector>] [--json]
orca dialog dismiss [--worktree <selector>] [--json]
orca storage local get --key <key> [--worktree <selector>] [--json]
orca storage local set --key <key> --value <value> [--worktree <selector>] [--json]
orca storage local clear [--worktree <selector>] [--json]
orca storage session get --key <key> [--worktree <selector>] [--json]
orca storage session set --key <key> --value <value> [--worktree <selector>] [--json]
orca storage session clear [--worktree <selector>] [--json]
orca download --selector <ref> --path <path> [--worktree <selector>] [--json]
orca highlight --selector <ref> [--worktree <selector>] [--json]
```
