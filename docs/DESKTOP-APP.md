# Overdeck Desktop App

For users: see [Desktop app](../features/desktop-app.mdx).

The Electron-based desktop app wraps the Overdeck dashboard in a native window with system tray integration, native notifications, and automatic server embedding.

---

## Installation

The macOS app needs macOS 13 or newer. On macOS 12 the installed app is not offered newer versions and keeps the last one.

### Linux (AppImage)

Download the `.AppImage` from the releases page and make it executable:

```bash
chmod +x Overdeck-*.AppImage
./Overdeck-*.AppImage
```

Or place it in `~/Applications/` so `pan up` detects and launches it automatically.

On Linux, `pan up` also accepts the AppImage, or a symlink to it, at `~/.local/bin/overdeck`, `~/.local/share/applications/overdeck` or `/usr/local/bin/overdeck`. It ignores the `overdeck` command at those paths: a candidate counts only when it is an ELF file (`src/cli/desktop-app-path.ts`).

### macOS (DMG)

Open the `.dmg`, drag `Overdeck.app` to `/Applications/`, then launch it. `pan up` will detect and open it automatically if present at `/Applications/Overdeck.app`.

---

## How It Works

When you launch the desktop app:

1. The embedded dashboard server starts (`dist/dashboard/server.js` under Node.js — not Bun).
2. The server listens on port 7825 (`BASE_PORT`); after a crash it restarts with backoff on the next port, up to 7834, and gives up after 8 consecutive failures. It binds `127.0.0.1` (the `OVERDECK_MODE=desktop` default in `src/lib/dashboard-bind-host.ts`); `HOST` in `~/.overdeck.env` overrides it. Only the `pan up` dashboard on `dashboard.api_port` is Traefik's target.
3. Once the server responds to `/api/health`, a `BrowserWindow` opens and loads the dashboard.
4. A system tray icon appears, polling `/api/health` every 5 seconds (see [System Tray](#system-tray) for what that polling currently does).

The embedded server behaves identically to `pan up` — same SQLite database, same WebSocket endpoints, same REST API. The desktop app sets `OVERDECK_MODE=desktop` and `OVERDECK_NO_BROWSER=1` to suppress the CLI's own browser-open behavior.

When you have chosen another machine (see [Open another machine](#open-another-machine)), the app starts no embedded server. Its windows show that machine's dashboard, and the tray polls that machine instead.

---

## First start on Windows

Not every part of Overdeck runs on Windows yet, so the first local start there says in a native dialog what does (PAN-8129, PAN-8132, `apps/desktop/src/windows-notice.ts`): conversations with Claude Code, Codex and Google Antigravity work; other coding agents, the sandbox for agents, Docker stacks and tmux are not there yet. It offers **Connect to a Machine…**, which opens the connect window, or **Continue**, the default button. Linux, macOS and a boot that opens a chosen machine show no dialog.

- **It waits while Home is simple** (PAN-8315, `apps/desktop/src/first-questions.ts`): on a new Overdeck it would open over the first screen, which asks one thing. After the window is made, the app reads `GET /api/home-view` for at most 30 seconds, because a new server on Windows answers nothing for about 6 seconds after it starts to listen. While the view is `simple` it shows nothing and saves no mark, so a later start in the full view shows the dialog. An older server without that route, a failure or no answer in time count as the full view.
- **It belongs to the main window** and opens when that window first shows, not at `ready`, or at once when the window is there before the server has answered. A dialog without a parent would end up behind the main window, and closing an early connect window would quit the app, because `window-all-closed` quits on Windows. The embedded server is started before, so the dialog cannot delay it.
- **The mark `windowsNotice.revision`** in `desktop-settings.json` is saved before the dialog opens, so quitting with the dialog open does not bring it back. The dialog is due while the saved number is below `WINDOWS_NOTICE_REVISION`, so a text that everybody has to see once more raises that constant. Files from before PAN-8132 hold `seen` instead, which counts as 0.
- **One dialog per run:** the auto-start question is skipped in the run that shows this dialog and its counter is left alone, so the next start asks it.
- **Local or remote is decided once, at boot.** **Use This Computer** after a remote boot shows nothing in that run; the next local start shows the dialog.

The dialog is modal and blocks the window. The X of the window does nothing until the dialog is closed, with Continue, Enter, Escape or the dialog's own X. A close request from another program, such as `taskkill` without `/F`, ends the app all the same (PAN-8228). An automated run on Windows writes `{"windowsNotice":{"revision":2}}` to `desktop-settings.json` before it starts the app.

**The tools that arrive.** Behind the dialog, the first start downloads what the computer does not have: Node.js, Git with its Git Bash, and then Herdr, about 117 MB together. Nothing needs administrator rights, no window opens, and PATH and the registry stay as they are. The files are in `%USERPROFILE%\.overdeck\tools` ([MANAGED-TOOLS.md](MANAGED-TOOLS.md), "On Windows"). CLIProxy comes later, with the first model that uses the ChatGPT sign-in.

Tests: `apps/desktop/tests/first-questions.test.ts`, `apps/desktop/tests/windows-notice.test.ts`, `apps/desktop/tests/main-windows-notice.test.ts`.

---

## Open another machine

The desktop app can show one other machine's dashboard instead of running its own, for example your desktop's dashboard over Tailscale. The app stores at most one chosen machine.

**Pair with the machine.** On that machine, create a pairing link: **Settings → Anywhere → Pair a device**, or `pan pair --url <its Tailscale address>`. In the desktop app, choose **Connect to a Machine…** (Overdeck menu or tray), paste the whole link, and click **Connect**. A bare `odp_…` credential is not enough; the link carries the machine's address. The app exchanges the one-time credential for a revocable device credential, stops its embedded server, and opens the machine's dashboard. The machine's **Settings → Anywhere → Paired devices** lists this computer as "Overdeck desktop on <hostname>".

**Which addresses are allowed.** The app sends the device credential only over an encrypted route or this computer's loopback:

1. any `https:` address;
2. `http:` to loopback (`localhost`, `127.0.0.0/8`, `::1`), such as an SSH forward;
3. `http:` to a Tailscale address: an IPv4 address in `100.64.0.0/10`, an IPv6 address in `fd7a:115c:a1e0::/48`, a name ending in `.ts.net`, or a name that resolves only to such addresses (a MagicDNS short name like `desk`).

Any other `http:` address, such as `http://192.168.1.5:3011`, is refused. The check runs at pairing and again at every launch.

**Where the credential is stored.** The machine record lives in `<userData>/remote-machine.json` (mode `0600`). The device credential in it is encrypted with Electron `safeStorage`: Keychain on macOS, DPAPI on Windows, GNOME Keyring (libsecret) or KWallet on Linux. If no secure store is available, including a Linux session that falls back to the `basic_text` backend, the app refuses to pair before it spends the pairing credential. The plaintext credential is never written to disk and never reaches a page.

The dashboard windows use an in-memory Electron session (`remote-<environmentId>`, no `persist:` prefix), so the session cookie never reaches disk either. As a result the remote dashboard's browser storage (UI preferences, drafts) resets each time the app starts.

**At every launch** the app checks the machine before opening it. When the check fails, the connect window opens with the reason; the app never falls back to this computer's dashboard on its own:

| Failure | Message |
|---------|---------|
| Not reachable | "Can't reach <label> at <origin>. Check that its Overdeck is running and that this computer is on the same tailnet." |
| A different machine now answers | "<origin> is now a different Overdeck machine (<new label>). Pair again." |
| Credential revoked | "<label> no longer accepts this computer's credential. Pair again with a new link." |
| Protocol mismatch | "<label> speaks Overdeck protocol <n>; this app supports 1. Update the older side." |
| Credential store cannot decrypt | "This computer's credential store could not decrypt the saved credential. Pair again." |

The connect window then offers **Open <label>** (retry), **Use this computer**, and **Forget <label>**.

**Use This Computer** (Overdeck menu, tray, or connect window) keeps the pairing but starts the embedded server and shows this computer's dashboard again. **Connect to a Machine… → Open <label>** goes back.

**Forget <label>** revokes this computer's device credential on the machine, then deletes the local record either way. If the machine cannot be reached, the window says so; revoke the device in that machine's **Settings → Anywhere → Paired devices**. Pairing with a new machine also revokes the old device first, on a best-effort basis.

While a remote dashboard is shown, links to other origins open in your browser, and **Restart Dashboard** is refused: restart that dashboard on its own machine.

---

## System Tray

The tray icon's color, tooltip counts and dock badge do not reflect agent status today: `/api/health` returns no `agentCount`, `attentionCount` or `lastActivity` for the tray to poll. **Settings → Desktop App → System Tray** (**Show agent count badge**, **Tooltip detail**) has no visible effect until that wiring lands; see [#5556](https://github.com/eltmon/overdeck/issues/5556).

### Tray Menu

Right-clicking the tray icon shows:

- **Show Dashboard** — bring the window to focus
- **Connect to a Machine…** — open the connect window to pair with or reopen another machine
- **Use This Computer** — leave the chosen machine and show this computer's dashboard (enabled only while another machine is shown)
- **Start Cloister** / **Stop Cloister** — toggle autonomous orchestration
- **Emergency Stop All**: halt all running agents immediately
- **Settings** — open the Settings page
- **Quit** — stop the server and exit

---

## Notifications

The desktop app sends native OS notifications for key agent events. Each event type can be enabled or disabled individually in **Settings → Desktop App → Notifications**:

| Event | Default | Description |
|-------|---------|-------------|
| Input Needed | On | Agent is waiting for your decision |
| Stuck Agents | On | Agent has been idle too long |
| Merge Failures | On | Merge specialist encountered an error |
| Work Complete | On | Agent finished and called `pan done` |
| Planning Done | Off | Planning session completed |
| Merge Ready | On | PR is ready for your approval |

Nothing currently reads these switches: the notifications that actually fire come straight from the frontend's own event handling, regardless of this table; see [#5556](https://github.com/eltmon/overdeck/issues/5556).

Clicking a notification brings the dashboard window to focus.

---

## Auto-Start

Enable **Launch at login** in **Settings → Desktop App → Auto-start** to have Overdeck start automatically when you log in. This works on macOS and Windows only; `app.setLoginItemSettings` is a no-op on Linux, so the switch does nothing there ([#5556](https://github.com/eltmon/overdeck/issues/5556)).

### Nag Flow

On a new Overdeck this waits for the first answer of an AI in a conversation, whatever Home shows until then; a start before that asks nothing and counts nothing (PAN-8315). An Overdeck that was in use before is asked right away. After that, if auto-start is not configured, Overdeck gently prompts you to enable it:

- **First launch**: Native system dialog asking if you want to enable auto-start
- **Launches 2–5**: In-app toast notification with an "Enable" action button
- **After launch 5** (or if dismissed): No more prompts

On Windows, the run that shows the [first-start dialog](#first-start-on-windows) does not ask, so the first launch in this list comes at a later start of the app.

You can reset the nag counter in **Settings → Desktop App → Auto-start → Reset reminder**.

---

## Command Palette

The command palette is not a desktop-specific feature; see [Keyboard shortcuts](../features/keyboard-shortcuts.mdx) for how it works in the dashboard, desktop app included.

---

## Application Menu

The app's own menu exists on every platform (not only macOS), with an **Overdeck** menu that has **Start Cloister**, **Stop Cloister**, **Emergency Stop All Agents**, **Connect to a Machine…**, **Use This Computer** and **Settings...**.

Menu actions dispatch to the renderer via IPC, which the frontend handles via `overdeckBridge.onMenuAction()`.

---

## Desktop Settings UI

The **Settings** page includes a **Desktop App** section when running inside the Electron app. This section is automatically hidden in browser mode (when `window.overdeckBridge` is absent).

Settings are persisted to `$userData/desktop-settings.json` (e.g., `~/.config/Overdeck/desktop-settings.json` on Linux, `~/Library/Application Support/Overdeck/desktop-settings.json` on macOS).

---

## Frontend Protocol (Packaged Builds)

In packaged builds, the frontend is served via a custom `overdeck://` protocol instead of a localhost URL. This avoids cross-origin restrictions and allows the app to work without a running Vite dev server.

- **Dev mode**: Loads from `VITE_DEV_SERVER_URL` (Vite HMR, source maps)
- **Packaged**: Loads `overdeck://app/index.html` from bundled static assets

The protocol handler includes path-traversal protection — paths containing `..` are rejected and fall back to `index.html`. Non-asset routes (no file extension) also fall back to `index.html` for SPA routing.

---

## OS URL handler (overdeck://open)

PAN-6723 (PRD `.pan/drafts/PAN-6723.md`). The links page at `links.overdeck.ai` hands the browser a **desktop link**, `overdeck://open?<link parameters>`, and the OS passes it to the desktop app. The OS handler and the internal `overdeck://app/` file protocol above share the scheme name but are separate: the OS handler only takes `overdeck://open`, and the internal protocol never sees OS links.

**Registration** (`apps/desktop/src/app-link-registration.ts`) runs in packaged builds only, at every launch, after `ready`, without blocking startup. Every failure is logged and skipped.

| Platform | How |
| --- | --- |
| macOS | `build.mac.protocols` in `apps/desktop/package.json` declares the scheme in `Info.plist`, then `app.setAsDefaultProtocolClient("overdeck")` |
| Windows | `app.setAsDefaultProtocolClient("overdeck", process.execPath, ["--"])`; the `--` ends Chromium's switch parsing, so a crafted URL cannot inject a switch |
| Linux (AppImage only) | writes `<XDG_DATA_HOME or ~/.local/share>/applications/overdeck-url-handler.desktop` (`NoDisplay=true`, `MimeType=x-scheme-handler/overdeck;`) when its content changed, runs `update-desktop-database`, then runs `xdg-mime default overdeck-url-handler.desktop x-scheme-handler/overdeck` on every launch, never gated on a query |
| Development runs, npm installs | skipped with a log line |

The Linux file name stays clear of the file-manager integration's `overdeck-open.desktop`, so `pan integrate file-manager --remove` never removes the URL handler.

**Delivery** (`apps/desktop/src/code-links.ts`) has three paths into one inbox: macOS `open-url` (listener installed before `ready`), the `second-instance` argv of a running app, and the cold-start `process.argv` (Windows, Linux). Argv is scanned for the first element that starts with `overdeck:`, never read by position. `parseDesktopOpenUrl` (`packages/contracts/src/code-link.ts`) accepts only host `open` with an empty or `/` path and no credentials or port; an invalid link is logged and shows no window.

**Load target.** The app loads `dashboardOpenUrl(params, resolveWindowUrl())` into the main window, so the link never chooses where the app goes; in remote mode that is the shown machine's origin. A link that arrives before the window has a dashboard base (cold start, server starting, the connect window showing) waits, one at a time with the latest winning, and the next main window that is created or reloaded loads it once. It is never appended to the `overdeck://app/index.html` fallback page.

Tests: `apps/desktop/tests/code-links.test.ts`, `apps/desktop/tests/main-code-link.test.ts`, `apps/desktop/tests/app-link-registration.test.ts`.

---

## IPC Bridge

The Electron preload script exposes `window.overdeckBridge` to the renderer via `contextBridge`. This is the only communication channel between the sandboxed renderer and the main process.

### Window security

The dashboard and terminal windows are hardened (`apps/desktop/src/window-security.ts`, PAN-5756):

- **Sandbox:** both run with `sandbox: true` and `contextIsolation: true`. The preload bundle may require nothing but `electron`.
- **Navigation:** in local and remote mode, navigation, redirects and `window.open` stay on the dashboard the window shows, matched by exact origin. Any other `http(s)` or `mailto:` URL opens in the browser or mail client, and other schemes are dropped. The `overdeck://` fallback page is matched by scheme and host, never by its `null` origin. A loopback alias is not the dashboard, because the embedded server binds `127.0.0.1` only and `[::1]:<port>` can be another process. The server is given its exact origin (`DASHBOARD_URL=http://127.0.0.1:<port>`), and after a restart moves it to another port (a crash restart moves it to the next port; a manual **Restart Dashboard** returns it to 7825), terminal windows are moved to the new origin along with the main window. Since PAN-6404 a manual restart goes through the same ready handler as a crash restart, so it reloads the main window and moves terminal and child windows too.
- **Child windows:** pane windows (`/popout/pane`, PAN-6387) and the conversation and diff pop-outs are child windows that `window.open` creates. Since PAN-6404 the main process tracks them (`apps/desktop/src/child-windows.ts`, fed by `guardNavigation`'s `onChild` for every window a dashboard or child window opens), moves them to the new origin with the terminal windows after any restart, crash or manual, and closes them when the main window closes on Windows and Linux (macOS hides the main window instead, so they stay open there, like terminal windows). They are opened with `outlivesOpener`, so a reload of their opener does not close them. A pane window carries its tab in its URL (`?spec=`), so after the move it shows the same tab even though the new origin's storage does not hold it. A Browser tab's pane window does not survive a restart, because the server's browser tab ends with the server.
- **Bridge senders:** every `overdeckBridge` channel answers only the dashboard's main frame, checked against the dashboard URL at the time of the call. A refused call is rejected, and a refused synchronous call returns `""`.
- **Permissions:** a window's session grants only `media`, `clipboard-read`, `clipboard-sanitized-write`, `notifications` and `fullscreen`, and only to the dashboard's main frame.
- **Content security policy** (PAN-5759): the local dashboard's HTML documents get a `Content-Security-Policy` response header, added by `installDashboardCsp` in `window-security.ts` with the policy that `apps/desktop/src/csp-policy.ts` builds:
  `script-src 'self' <one 'sha256-…' per inline script> 'wasm-unsafe-eval'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'`.
  - The hashes are computed from the served `index.html` on every navigation, with `\r\n` and `\r` normalised to `\n` first, so a rebuilt page is picked up without a restart.
  - The header is added only when the response's `ETag` equals the ETag of the file that was hashed (`servedFileEtag`: size and mtime, read through one file handle with `stat({ bigint: true })`, because Effect's server cuts the mtime to the millisecond and a plain `stat()` rounds it). So the hashes always describe the bytes in the response.
  - When the hashes can't be trusted, the response passes through without the header and the app logs one line the first time: `[desktop] content security policy skipped: index.html unreadable` or `[desktop] content security policy skipped: index.html changed since it was served`.
  - Scope: only main-frame `text/html` documents of the local embedded server, outside `/api`. Workers, subframes, assets, remote mode, development mode (`VITE_DEV_SERVER_URL`), the `overdeck://` fallback page and responses that already carry their own CSP get no header.
  - `src/dashboard/frontend/tests/pan-5759-desktop-csp.spec.ts` (the `test-e2e-shard` CI jobs) applies the same builder to the built dashboard and fails on any violation. New main-thread or `blob:`-worker code that needs `eval` or `new Function` will break the desktop window, and that spec catches it. Workers loaded from a same-origin URL (Monaco's) are not covered by the policy. Its negative control also checks that a blocked `blob:` script neither runs nor makes the dashboard reload itself: no request polls `/` (asset recovery's first step) and a sentinel global is still set on the same document (PAN-6182).
- **Diagnostics:** a `preload-error` or `render-process-gone` is logged with its cause.

Available methods:

| Method | Description |
|--------|-------------|
| `isDesktopApp()` | Returns `true` — used to detect desktop context |
| `getServerUrl()` | Returns the embedded server base URL |
| `getWsUrl()` | Returns the WebSocket server URL |
| `pickFolder()` | Opens a native folder picker dialog |
| `openExternal(url)` | Opens a URL in the system browser |
| `onMenuAction(listener)` | Subscribes to menu bar action events |
| `getDesktopSettings()` | Loads current desktop settings from main process |
| `updateDesktopSetting(key, value)` | Updates a single setting (dotted key, e.g. `"tray.showBadge"`) |
| `notify(eventType, title, body)` | Triggers a native notification (respects per-event toggle) |
| `getUpdateStatus()` | Returns the shared updater snapshot |
| `checkForUpdates()` | Resolves the current channel's exact GitHub release and manifest |
| `downloadUpdate()` | Downloads and verifies the native update |
| `quitAndInstall()` | Restarts into an update that has finished downloading |
| `onUpdateStatus(listener)` | Subscribes to update lifecycle and progress changes |
| `browser` | Native browser tabs (PAN-6050): the webview host layer's channels (create, close, register guest, shown, viewer size, spelling, picture in picture) |
| `onWebLinkOpen(listener)` | Links macOS opens with Overdeck as the default browser; subscribing tells main the dashboard listens (PAN-6050 D-17) |
| `previewTunnel` | Remote mode only (`available`): Open on this computer and forwarded ports (PAN-6050 D-13) |

### Native browser tabs (PAN-6050)

In local mode the dashboard window has `webviewTag: true`, so it can host native browser tabs.
`webview-guard.ts` hardens every `will-attach-webview`: only a partition minted by
`browser-sessions.ts` (`persist:overdeck-browser-<hex20>`) may attach, the guest gets
`contextIsolation`, `sandbox` and no `nodeIntegration` whatever the page asked for, and its preload is
`guest-preload.js`. Remote mode has no `webviewTag`.

The embedded server inherits two extra pipes besides stdio: the desktop writes browser events on
fd 3 and reads the server's commands on fd 4 (`OVERDECK_DESKTOP_BROWSER_EVENTS_FD`,
`OVERDECK_DESKTOP_BROWSER_COMMANDS_FD`), one JSON object per line. The server drives each guest's
debugger through `cdp-relay.ts`. See "Desktop native render (P14)" in
[BROWSER-ARCHITECTURE.md](BROWSER-ARCHITECTURE.md).

tsdown builds two more preloads: `guest-preload.js` (every native guest: forwarded shortcuts, thumb
buttons, primary paste) and `pip-preload.js` (a native tab's picture-in-picture window). The
packaged server ships `playwright-core` (the driver, no browser binary). The mac build registers
`http`/`https` and HTML documents, so Overdeck can be the default browser; a signed build that
carries `overdeckWebAuthn.touchIdKeychainAccessGroup` in its package.json gets Touch ID passkeys.

---

## `npx overdeck serve`

If you don't want the full desktop app, `npx overdeck serve` starts only the server and opens it in your system browser:

```bash
npx overdeck serve
```

This is equivalent to `pan up` without the Electron wrapper — useful on headless servers or when you prefer the browser experience.

---

## Updating Overdeck

**Version** in the Help menu, at the bottom of the left column, is an update control: it shows `v<version>`, hovering it explains the action, and clicking it opens the updater and always performs a fresh check. From 900 px the top bar shows the version beside the brand too; it opens the changelog, and opens the updater once a newer version is known. The same dialog opens from **Help → Check for Updates…** in the desktop app.

The dialog shows the installed and target versions, the GitHub release changelog, download/install progress, and the final restart action. If no newer release exists, it confirms that Overdeck is current instead of silently closing. Development checkouts are detected and show a manual-update message rather than modifying the repository.

The action depends on how Overdeck is running:

| Runtime | Update action |
|---|---|
| Desktop app | Download the native package, then restart into it |
| Globally installed dashboard | Install the exact published `@overdeck/core` version, run `pan sync`, then restart the dashboard |
| Development checkout | Report availability only; update through Git |

Release manifests carry dashboard and agent protocol versions. When a release changes the agent protocol and agents are still active, Overdeck may download the update but disables restart until those sessions stop. Compatible updates preserve the dashboard's project, conversation, and agent state.

### Auto-Updater Channels

The desktop app uses `electron-updater` with GitHub Releases as the update server. Updates respect the release channel so stable and canary users never cross-pollute:

| Build Type | Version Pattern | Update Channel | Behavior |
|---|---|---|---|
| **Stable** | `x.y.z` | `latest` | Offers only stable releases |
| **Canary** | `x.y.z-canary.n` | `beta` | Offers only canary prereleases |

The channel is derived automatically from `app.getVersion()` at startup:
- Versions containing `-canary` → `beta` channel
- All other versions → `latest` channel

This means a user on `v1.0.0` will not be prompted to install `v1.1.0-canary.3`, and a user on `v1.1.0-canary.3` will not be offered `v1.0.0`.

The `beta` channel maps to GitHub prereleases; `latest` maps to full releases. Overdeck resolves the exact matching GitHub release and then gives `electron-updater` a generic release URL. Each release includes the platform manifest and integrity metadata consumed by Squirrel.Mac on macOS, NSIS on Windows, and AppImage updater on Linux.

---

## Building the Desktop App

See [BUILD.md § Electron Desktop App](./BUILD.md#electron-desktop-app-appsdesktop) for the full build pipeline.

### Packaged server dependencies

`apps/desktop/scripts/prepare-server-resources.mjs` stages the dashboard
server (`server/`, in the `files` list above, so it ships in every flavor —
npm, npx, and the installers). It discovers the server's runtime
dependencies by walking the built chunk graph from `server.js` and the
other entry points for bare `import`/`require` specifiers
(`scanImportClosure`, `apps/desktop/scripts/import-closure.mjs`), then
installs each discovered package at the repo's installed version. A lexer
reads the imports, so an example in a comment does not count (PAN-7824);
only `require` calls are found by their text.

`SERVER_SKIP_PACKAGES`, exported from `apps/desktop/scripts/package-policy.mjs`,
lists bare specifiers the scan must not treat as real server externals: two
bun-only/lazy packages, and `@huggingface/transformers`. transformers is
bundled into a `dist/dashboard/transformers.node-*.js` chunk (PAN-5424) — the packaged
server's fact-retrieval path reads cached vectors and never actually loads
it; embedding runs from the CLI runtime instead, which keeps `transformers`
as a real dependency (PAN-5358). Skipping it keeps roughly 720 MB of
`onnxruntime` out of the staged server.

Two guards backstop that skip, both in `prepare-server-resources.mjs` and
`build-for-publish.mjs`:
- **Forbidden-package guard** — right after installing the server's
  externals, `findForbiddenPackages` (`package-policy.mjs`) walks
  `server/node_modules` recursively (including nested and scoped
  `node_modules`) for `@huggingface/transformers`, `onnxruntime-node`,
  `onnxruntime-web`, or `onnxruntime-common`, and fails the build if any is
  present.
- **Tarball size guard** — `build-for-publish.mjs` runs
  `npm pack --dry-run --json` and fails the build (`checkDesktopPackSize`,
  same module) when the packed `@overdeck/desktop` tarball exceeds
  300,000,000 bytes.

See "The npm job stopped at 'Build desktop package'" in
[RELEASING.md](./RELEASING.md) for what to do when either guard fails.

#### Unread files are removed (PAN-8227)

Right after each install, `pruneUnreadPackageFiles`
(`apps/desktop/scripts/prune-packages.mjs`) deletes the files of
`server/node_modules` and `cli/node_modules` that the packaged app never reads,
and the folders that become empty:

- the packages `onnxruntime-web` (`transformers.node.mjs` holds its own copy and
  loads `onnxruntime-node`), `undici-types` and `@types/*`;
- type declarations, TypeScript sources, source maps and Flow files;
- Markdown files. Licence texts always stay;
- in the installers, the native binaries of other platforms (`prebuilds/` and
  `onnxruntime-node/bin/`).

The npm package keeps the native binaries of every platform: it is built once,
on Linux, from the same `server/` folder and runs on macOS and Windows too.
`build-for-publish.mjs` passes `--all-platforms` for that.

`check-packages-load.mjs` then imports every dependency of each of the two
folders under Electron, and resolves nothing outside the folder. When it names a
package, the build stops before electron-builder starts. Read the error: if it
names a file that the removal deleted, make `isUnreadPackageFile` keep that file
and add a row for it in `tests/unit/scripts/desktop-package-policy.test.ts`. If
the package also fails to load from a folder that was not pruned, the removal is
not the cause.

### Packaged CLI runtime

The packaged app includes a self-contained `pan` CLI runtime at
`resources/dist/cli/index.js`, together with its reachable build chunks and
external dependencies. `apps/desktop/package.json` installs the staged runtime
with this electron-builder resource mapping:

```json
[
  { "from": "cli", "to": "dist", "filter": ["**/*", "!**/*.map"] },
  { "from": "cli/package.json", "to": "package.json" }
]
```

The dashboard's `panCliInvocation` helper resolves the entry from
`packageRoot/dist/cli/index.js`. In a packaged app, `packageRoot` is Electron's
`resources/` directory, so the normal resolver reaches the packaged runtime
without a desktop-specific code path. The second resource mapping places the
generated CLI manifest at `resources/package.json`, where the shared version
resolver expects the package-root manifest. The preparation script also copies the
complete `sync-sources/` tree because commands such as `pan sync` need the
skills, rules, agents, development skills, and hooks payload.

The runtime also holds the agent hosts `codex-app-server-host.js`, `acp-host.js`
and `prime-agent-host.js` with their chunks (`AGENT_HOSTS` in the preparation
script, PAN-8322). The launcher starts them by path from `packageRoot/dist`, so the
import walk from `cli/index.js` does not find them. The script starts each staged
host once and fails when one does not get as far as the complaint about its missing
arguments. A new program that Overdeck starts by path belongs in that list.

The staged `cli/node_modules` loses the unread files and passes the same load
check as the server's packages (see "Unread files are removed" above). The CLI
ships only in the installers, so it keeps the native binaries of their platform
alone.

The embedded dashboard server starts under Electron with
`ELECTRON_RUN_AS_NODE=1`, and every `pan` child inherits that environment. This
inheritance is what makes `process.execPath` behave as Node when the executable
is Electron. A packaged `pan` spawn site must preserve the inherited environment
or explicitly retain `ELECTRON_RUN_AS_NODE=1`; passing a replacement `env`
without it launches Electron as an application instead of running the CLI.

This staged CLI runtime belongs to the electron-builder packages (AppImage,
DMG, and NSIS). The npm/npx flavor does not copy it: `cli/` is not in
`apps/desktop/package.json`'s `files` list, so `npm pack` never includes it.
Its runtime-vendoring work remains part of the
[PAN-2561](https://github.com/eltmon/overdeck/issues/2561) packaging story.

---

## Architecture

```
apps/desktop/
├── src/
│   ├── main.ts          # Electron main process entry
│   ├── preload.ts       # contextBridge IPC definitions
│   ├── boot.ts          # Boot decision: embedded server or chosen machine
│   ├── windows-notice.ts # Dialog of the first start on Windows
│   ├── machine-url.ts   # Pairing-link parser + transport policy
│   ├── machine-store.ts # Chosen-machine record, safeStorage-encrypted token
│   ├── machine-client.ts # Pairing exchange, launch preflight, self-revoke
│   ├── connection.ts    # Active dashboard, bearer fetch, in-memory remote session
│   ├── connect-window.ts # Connect window + its IPC guard
│   ├── connect-preload.ts # contextBridge for the connect window
│   ├── tray.ts          # System tray icon + polling
│   ├── server.ts        # Embedded server spawn + health wait
│   ├── menu.ts          # Application menu bar
│   ├── notifications.ts # Native OS notifications
│   ├── autostart.ts     # Login item + nag flow
│   ├── protocol.ts      # overdeck:// file protocol
│   ├── browser/         # Native browser tabs, the preview tunnel, forwards, passkeys, web links (PAN-6050)
│   └── settings.ts      # Desktop settings persistence
├── tests/
│   ├── settings.test.ts # Settings load/save/update unit tests
│   └── protocol.test.ts # Path traversal + SPA routing unit tests
├── resources/
│   ├── icon.png         # App icon (512×512)
│   └── connect.html     # Connect window page
├── scripts/
│   ├── dev-electron.mjs      # Dev watcher (restarts on dist-electron/ changes)
│   ├── start-electron.mjs    # Production launcher
│   └── afterPack.cjs         # electron-rebuild for node-pty post-package
├── tsdown.config.ts     # Builds main.ts, preload.ts, connect-preload.ts → dist-electron/ (CJS)
└── vitest.config.ts     # Desktop-local test config
```
