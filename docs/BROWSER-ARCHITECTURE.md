# Browser host architecture

The browser host (`src/lib/browser/`, PAN-6037, pillar P1 of the browser epic PAN-6035) owns one Chromium engine on the Overdeck server. It launches Chromium through `playwright-core`, opens tabs that belong to a conversation, an issue workspace or nobody, and keeps them alive across crashes, sleep and server restarts. P2 (PAN-6038) streams a tab to the dashboard over `/ws/browser`, gives each tab one controller, and draws page prompts the stream cannot show.

Profiles, partitions and site settings came with PAN-6044 (pillar P8); see [Profiles and site settings](#profiles-and-site-settings-p8).

User docs: [configuration/browser.mdx](../configuration/browser.mdx), [features/browser.mdx](../features/browser.mdx). PRDs: `.pan/drafts/pan-6037.md` (host), `.pan/drafts/PAN-6044.md` (profiles and site settings), `.pan/drafts/PAN-6038.md` (stream and pane). Ported files and their upstream commits: [research/browser/UPSTREAM.md](research/browser/UPSTREAM.md).

## Module map

| File | What it owns |
| --- | --- |
| `packages/contracts/src/browser.ts` | Wire schemas: tab owner, nav status, lifecycle, snapshot, tab events, engine failure reasons, host status. Port of t3code `preview.ts` (subset). |
| `packages/contracts/src/browser-chrome.ts` | P3 viewport, search, history, download, find and General-settings schemas, constants and address resolution. |
| `src/lib/config-yaml/browser.ts`, `src/lib/browser/config.ts` | The `browser:` config block (global layer only) and `readBrowserConfig()`. |
| `src/lib/browser/engine.ts` | Engine resolution (`bundled` then `external`), the failure reasons, the engine version, launch-error classification. |
| `src/lib/browser/engine-installer.ts` | PAN-6336: the engine installer. One background install job per server process (triggers `first-use`, `button`, `boot`), piped setup output with the download percentage, the 15-minute kill, and the install record `~/.overdeck/browser/engine-install.json`. |
| `src/lib/browser/engine-install-step.ts`, `setup-root-steps.ts` | PAN-6336: the browser engine step of `pan install` and `pan sync`, and the Linux root-only steps it runs through sudo (`install`, `apparmor_parser`, `apt-get`; never Overdeck's own CLI). |
| `src/lib/browser/host-lock.ts` | `~/.overdeck/browser/host.lock` and reaping Chromium left on the profile by a dead server. |
| `src/lib/browser/preview-browser-host.ts`, `host-process.ts` | Linux host checks (sandbox, libraries) and `diagnoseLaunchFailure`. Port of t3code `PreviewBrowserHost.ts`. |
| `src/lib/browser/server-browser-contexts.ts` | The Playwright launch and the persistent context per profile. Port of t3code `ServerBrowserContexts.ts`. |
| `src/lib/browser/tab-manager.ts` | Tab snapshots, the revision counter, the server epoch and the tab event `PubSub`. Port of t3code `Manager.ts`. |
| `src/lib/browser/server-browser.ts` | The `ServerBrowser` Effect service: engine start, tabs, navigation, history, load, viewers and protections, the restore list, shutdown. Port (split) of t3code `ServerBrowser.ts`. |
| `src/lib/browser/host-types.ts` | `ServerTab` and the internals and hooks the modules below receive. A leaf module, so none of them imports the host. |
| `src/lib/browser/server-browser-deps.ts` | The host's dependency construction, extracted from `server-browser.ts` before P3 added browser chrome. |
| `src/lib/browser/tab-chrome.ts`, `chrome-input.ts`, `chrome-output.ts` | The P3 feature registry and lifecycle, viewer-input dispatch, and typed output helpers. |
| `src/lib/browser/chrome-probe.ts`, `chrome-probe-script.ts` | One isolated-world binding and document-start script for hover, context menus, page-first shortcuts, copied text and media audibility. |
| `src/lib/browser/owner-tabs.ts`, `owner-project.ts` | Owner-scoped tab publication and owner-to-project resolution for history. |
| `src/lib/browser/tab-viewport.ts`, `tab-display.ts`, `tab-audio.ts` | Viewport sizing, per-site zoom and appearance, and persisted page-level mute. |
| `src/lib/browser/tab-find.ts`, `tab-find-script.ts` | Isolated-world text search, CSS Highlight painting, match traversal and result output. |
| `src/lib/browser/history-store.ts`, `tab-history.ts` | The browser-history table, queries and successful-navigation recording. |
| `src/lib/browser/closed-tab-store.ts` | PAN-7711: the `browser_closed_tabs` table, the addresses of tabs that Overdeck closed. |
| `src/lib/browser/favicon-store.ts`, `tab-favicon.ts` | Origin favicon storage and snapshot updates. |
| `src/lib/browser/tab-downloads.ts`, `tab-pdf.ts`, `tab-drop.ts` | Host downloads, inline-PDF detection and ticketed file drops. |
| `src/lib/browser/tab-context-menu.ts`, `tab-clipboard.ts` | Page context-menu offers, edit commands, copied-text output and rich paste. |
| `src/lib/browser/tab-page.ts` | Page event wiring, status reports, `readTabState`. |
| `src/lib/browser/popups.ts` | Popup adoption and denied schemes. |
| `src/lib/browser/recovery.ts` | Crash replacement, engine loss, wake validation. |
| `src/lib/browser/memory-saver.ts` | The host side of Memory Saver: protocol mapping, protection probes, `freeTab`. |
| `src/lib/browser/owner-work.ts` | PAN-7711: whether the work of a tab's owner is finished, open or unknown. Derived at each read, never stored. |
| `src/lib/browser/open-tabs.ts` | PAN-7711: the list of all open tabs, and whether a tab is in use. |
| `src/lib/browser/tab-reclaim.ts` | PAN-7711: the one queue for the tab limit, making room, the sweep and the bulk close. |
| `src/lib/browser/lifecycle/*` | Pure Orca ports: Memory Saver policy, idle and urgent discard, the awake clock, page recovery state machine, system resume. |
| `src/lib/browser/restored-history.ts` | Walking saved back/forward entries after a restore. |
| `src/lib/browser/stored-tabs.ts`, `tab-store.ts` | The restore list row shape and its `overdeck.db` store. |
| `src/lib/browser/net-errors.ts`, `preview-url.ts` | Chromium net error codes and URL normalization (t3code ports). |
| `src/lib/browser/setup.ts` | `pan browser setup`. Port of t3code `cli/browser.ts`. |
| `src/dashboard/server/routes/browser.ts` | The nine P1 routes. |
| `src/cli/commands/browser.ts`, `browser-request.ts` | The `pan browser` verbs; shared request and print helpers. |
| `packages/contracts/src/browser-profile.ts` | P8 wire schemas: profile ids, names, kinds, limits, scope, identity mode, bindings, profile views, site permissions and display, trusted certificates, certificate failures, permission requests. Port of t3code `browserProfile.ts`. |
| `src/lib/browser/settings.ts` | Path-scoped writer for profile, identity and P3 General browser settings. |
| `src/lib/browser/profile-store.ts`, `site-store.ts` | The five P8 tables in `overdeck.db`. |
| `src/lib/browser/partitions.ts` | Partition key and directory (ORCA-16), the unlinked-partition sweep. |
| `src/lib/browser/partition-lifecycle.ts` | Idle close of non-default partitions, the incognito last-tab close. |
| `src/lib/browser/host-errors.ts` | The host's typed errors (re-exported by `server-browser.ts`). |
| `src/lib/browser/profile-resolution.ts` | `resolveProfileForOwner`, `profileExists`, managed-profile creation. No host dependency. |
| `src/lib/browser/profiles.ts` | The `BrowserProfiles` Effect service: list, CRUD, bindings, settings, cookie clear, site settings, certificate forget, reopen, GC. |
| `src/lib/browser/cookie-clear.ts` | Clearing a context's cookies (all, or Google only). Port of Orca `cookie-import-exclusions.ts`. |
| `src/lib/browser/site-identity.ts` | Identity modes, per-site rules, header rewrite. Port of Orca `browser-site-hosts.ts` and `browser-site-user-agent.ts`. |
| `src/lib/browser/site-display.ts` | Site key, zoom presets, `applyZoom`, `applyAppearance`. Ports of Orca and t3code. |
| `src/lib/browser/navigation-gate.ts` | The per-tab `Fetch` document gate and `prepare`. |
| `src/lib/browser/permission-shim.ts`, `site-permissions.ts` | The page permission shim and its queue; Playwright grants and session decisions. |
| `src/lib/browser/certificate-trust.ts` | Certificate cancels, the fingerprint probe (failure details only) and the failure description. Trust is not available in P8 (#6138). |
| `src/lib/browser/host-status.ts`, `host-site-seams.ts` | The host's status read and its P8 seams, split out of `server-browser.ts` to keep it under its size cap. |
| `src/lib/browser/tab-guards.ts` | Installs the gate, the shim and the certificate handler on each page; `tab.guards`. |
| `src/dashboard/server/routes/browser-profiles.ts`, `browser-sites.ts` | The fifteen P8 routes. |
| `src/cli/commands/browser-profiles.ts`, `browser-sites.ts` | The P8 `pan browser` verbs. |
| `src/dashboard/frontend/src/components/Settings/browser/*`, `sections/BrowserSection.tsx` | Settings → Browser: Profiles, Session & cookies, Site settings, Browser identity. |
| `packages/contracts/src/browser-cookie-import.ts` | Cookie-import wire schemas, failure reasons and the approved copy (`browserCookieImportFailureCopy`). Port of t3code `browserImport.ts`. |
| `src/lib/browser/cookie-import/policy.ts` | `decideCookieImport`: config `browser.cookie_import` and the managed policy `browser.cookieImport`. |
| `src/lib/browser/cookie-import/sources.ts`, `source-state.ts` | Source definitions and profile discovery; installed, running, cookie counts and app-bound detection (t3code `Sources.ts`, split). |
| `src/lib/browser/cookie-import/cookie-database.ts` | `ImportedCookie` and the private copy of a cookie database (never opened in place). |
| `src/lib/browser/cookie-import/chromium-keys.ts`, `linux-secret-service.ts` | Chromium cookie keys: macOS `security`, Linux Secret Service over D-Bus, Windows DPAPI. |
| `src/lib/browser/cookie-import/session-bus.ts`, `secret-session.ts` | The D-Bus client for the Secret Service (PAN-7803): only the methods of its table, only a socket file that belongs to this user (or an abstract socket, whose owner Node cannot tell), at most 1 MiB a message and 25 s a call. Secrets cross the bus in an encrypted session (`dh-ietf1024-sha256-aes128-cbc-pkcs7`). A session that is refused or cannot be read is opened again, at most 4 times. `plain` is used only when the keyring itself answers that it cannot encrypt, as KWallet does without the QCA OpenSSL plugin (Debian: `libqca-qt6-plugins`), and one log line says so; no answer or a broken one never leads there. |
| `src/lib/browser/cookie-import/chromium-cookies.ts`, `firefox-cookies.ts`, `safari-cookies.ts`, `json-cookies.ts` | The four readers (t3code and Orca ports). |
| `src/lib/browser/cookie-import/import-plan.ts`, `import-write.ts`, `mutation-lock.ts`, `import-history.ts` | Write planning, the domain-scoped write with read-back, the per-profile cookie lock, the `browser_cookie_imports` table. |
| `src/lib/browser/cookie-import/service.ts` | The `BrowserCookieImport` Effect service: list, check, run, status. |
| `src/lib/browser/session-cookies.ts` | The session-cookie keeper (snapshot and restore per partition). |
| `src/dashboard/server/routes/browser-cookie-import.ts`, `src/cli/commands/browser-import-cookies.ts` | The five cookie-import routes and `pan browser import-cookies`. |
| `src/dashboard/frontend/src/components/browser-import/*`, `src/dashboard/frontend/src/lib/cookieImportApi.ts`, `cookieImportWizardStore.ts` | The cookie-import wizard, its API hooks and the store every entry point opens. |
| `packages/contracts/src/browser-stream.ts` | `/ws/browser` wire schemas (`BrowserStreamInput`, `BrowserViewerOutput`, `BrowserStreamDialog`) and constants (close codes, text, select and upload limits). Port of t3code `serverBrowserStream.ts` and `ServerBrowser.ts` types. |
| `src/lib/browser/session-control.ts` | The per-tab controller and ordered work queue (`human`, `agent`, `system`, `observe` lanes, `generation`). Port of t3code `SessionControl.ts`. |
| `src/lib/browser/frame-window.ts` | Frame flow control for one viewer. Port of t3code `PreviewFrameWindow.ts`. |
| `src/lib/browser/viewer.ts` | One viewer: its CDP session, the screencast, Chromium ack pacing, motion quality, stills, the output queue, tab events as outputs. |
| `src/lib/browser/tab-control.ts` | `control` messages, take/release/disconnect, auto-take, `claimForAgent`, re-offering prompts on a handoff, `runOnSystemLane`. |
| `src/lib/browser/viewer-input.ts` | Viewer input dispatch through the tab's `human` lane; Fill resize. |
| `src/lib/browser/select-menu.ts`, `page-dialogs.ts`, `document-fetch.ts`, `file-chooser.ts`, `external-app.ts` | Page prompts: `<select>` menus, JS dialogs, HTTP auth, file choosers, external-app links. |
| `src/lib/browser/dashboard-handoff.ts`, `dashboard-handoff-match.ts`, `dashboard-handoff-script.ts` | Dashboard hand-off (PAN-6219): a viewer's click on an allow-listed dashboard link becomes a prompt; Open loads the route in the viewer's dashboard. |
| `src/dashboard/server/routes/browser-stream.ts` | `GET /ws/browser` and the file-chooser upload route. Port of t3code `ServerBrowserStream.ts`. |
| `src/dashboard/server/phone-browser-access.ts` | P15: which browser routes a paired phone may use (`phoneMayUseBrowserRoute`) and who may view a tab (`isBrowserViewerCredential`). |
| `src/dashboard/server/ws-browser-device-tunnel.ts`, `src/lib/browser/network/device-tunnel-policy.ts` | P15: `GET /ws/browser-device-tunnel` and its loopback-only destination policy. |
| `src/lib/browser/editable-probe.ts` | P15: the `probe` input's answer (`EDITABLE_AT_POINT_SCRIPT`, ported from t3code). |
| `src/dashboard/server/routes/browser-history.ts`, `browser-downloads.ts`, `browser-drop.ts` | P3 history CRUD, indexed download access/actions and ticketed file-drop uploads. CP-P passed, so the planned `browser-document.ts` fallback was not created. |
| `src/dashboard/server/routes/browser-open-tabs.ts` | PAN-7711: the list of all open tabs and the bulk close. The closed-tab routes are in `browser-history.ts`. |
| `src/dashboard/frontend/src/lib/browserStream.ts` | The dashboard stream client and frame painter. |
| `src/dashboard/frontend/src/components/Stage/panes/BrowserPane.tsx`, `panes/browser/*` | The pane: tab binding (`useBrowserTab`), stream view and input mapping, toolbar, control strip, prompts, select menu, messages. |
| `src/dashboard/frontend/src/components/Stage/panes/browser/browserChromeContext.ts`, `useBrowserChrome.ts` | The P3 pane chrome state, stream-output reducer and action context. |
| `src/dashboard/frontend/src/components/Stage/panes/browser/BrowserTabStrip.tsx`, `BrowserToolbar.tsx`, `BrowserOmnibox.tsx`, `browserOmniboxSuggestions.ts` | Owner tabs, navigation toolbar, address editing and history/tab/dev-server/search suggestions. |
| `src/dashboard/frontend/src/components/Stage/panes/browser/BrowserNewTabPage.tsx`, `BrowserNavStatus.tsx`, `BrowserReloadMenu.tsx` | New-tab content, hover/stall status and reload choices. |
| `src/dashboard/frontend/src/components/Stage/panes/browser/BrowserFindBar.tsx`, `BrowserDeviceToolbar.tsx`, `BrowserViewportResizeHandles.tsx`, `BrowserZoomIndicator.tsx` | Find, viewport presets/freeform sizing and transient zoom UI. |
| `src/dashboard/frontend/src/components/Stage/panes/browser/BrowserMenu.tsx`, `BrowserContextMenu.tsx` | The complete toolbar menu and page context menu. |
| `src/dashboard/frontend/src/components/Stage/panes/browser/BrowserDownloadsShelf.tsx`, `BrowserPdfView.tsx`, `BrowserDropOverlay.tsx`, `BrowserDictation.tsx` | Download management, the PDF fallback seam, file-drop UI and speech-to-page input. |
| `src/dashboard/frontend/src/components/Stage/panes/browser/useBrowserClipboard.ts`, `useBrowserDrop.ts`, `useBrowserShortcuts.ts`, `useBrowserZoomInput.ts`, `browserPictureInPicture.ts` | Viewer clipboard/drop bridges, tested browser-safe shortcuts, zoom gestures and stream picture-in-picture. |
| `src/dashboard/frontend/src/lib/browserDevServers.ts`, `browserHistoryApi.ts`, `browserLinkRouting.ts`, `browserFloatingStore.ts`, `terminalWebLinks.ts` | Dev-server sources, history API, link routing, one floating player per deck and terminal-link ownership. |
| `src/dashboard/frontend/src/components/palette-browser-actions.ts`, `components/Stage/HomePane/BrowserHomeCard.tsx`, `components/Stage/BrowserFloatingPlayer.tsx` | Command-palette entries, Project Home browser entry points and the floating player. |
| `src/dashboard/frontend/src/components/Settings/browser/EnginePanel.tsx`, `GeneralPanel.tsx` | Settings → Browser Engine and General panels. |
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
| `packages/contracts/src/browser-automation.ts` | Agent browser control wire schemas (PAN-6042): targets, the 22 actions, effects, query, snapshot, screenshot, agent-access settings, D-24 error codes. Port of t3code `previewAutomation.ts`. |
| `packages/contracts/src/browser-viewport-presets.ts` | `resolveBrowserViewport`: a `browser_resize` request to P3's viewport setting (t3code port). |
| `src/lib/browser/agent-caller.ts` | The caller from the credential (agent token, root + `x-overdeck-browser-agent`, operator), scopes, labels, upload roots. |
| `src/lib/browser/agent-access.ts`, `agent-access-settings.ts`, `src/lib/policy/managed-policy.ts` | The access gate, the `browser.agent_access` settings door, the machine-wide managed policy file. |
| `src/lib/browser/agent-sessions.ts` | Live agent state: current tab, claims and protections, 8-tab limit and idle reclaim, 60 s sweep, delta baselines, action timeline, pointer reporter (t3code port). |
| `src/lib/browser/agent-profile.ts` | `agentProfileFor`: P8's resolved profile unless `default`, else `agents`. |
| `src/lib/browser/navigation-policy.ts` | Hard and private address blocks: URL checks with DNS, the PAC, CDP blocked-URL patterns, the document check. |
| `src/lib/browser/agent-host-seams.ts` | The P6 seams in the host: tab hooks, PAC args, context request routing, claim sync, `withLiveTab`, `viewerCounts`, `adjustTab`. |
| `src/lib/browser/agent-refs.ts`, `agent-snapshot.ts`, `agent-actions.ts`, `agent-actions-extra.ts`, `agent-effects.ts`, `tab-diagnostics.ts` | Refs and targets, masked snapshots, page actions and queries, action effects, console/network buffers (t3code and Orca ports). |
| `src/lib/browser/agent-browser.ts`, `agent-page-ops.ts` | The agent operations over the host. |
| `src/lib/browser/agent-upload.ts` | The files of `browser_act upload`: each is opened once, the open file's location is checked against the caller's upload roots, and its bytes (under 50 MiB per upload) are read from that handle and given to the page. No path reaches the browser. |
| `src/dashboard/server/routes/browser-agent.ts`, `src/lib/mcp/tools-browser.ts`, `src/cli/commands/browser-agent.ts` | The `/api/browser/agent/*` routes, the `browser_*` MCP tools, the `pan browser` agent verbs. |
| `packages/contracts/src/browser-observe.ts` | Agent observe and environment wire schemas (PAN-6043): console, network, capture, intercept, emulate, cookies, storage, clipboard, PDF, download and record inputs and answers. `BrowserAgentEnvironment` and `BrowserAgentMedia` live in `browser-automation.ts`. |
| `src/lib/browser/agent-observe-runtime.ts`, `agent-observe-end.ts` | P7 seams: `ObserveRuntime`, the profile data rule (`denyForeignData`), capture and write paths, the header deny-list, helper pages; the claim-end ender lists. |
| `src/lib/browser/agent-logs.ts`, `agent-har.ts`, `agent-intercept.ts` | Console and network reads, HAR capture, per-tab request rules. |
| `src/lib/browser/agent-environment.ts`, `agent-media.ts`, `agent-credentials.ts` | Offline, headers, geolocation, media (through `applyAppearance`), HTTP sign-in; `environmentOf` for status. `agent-media.ts` and `agent-credentials.ts` are leaves. |
| `src/lib/browser/agent-cookies.ts`, `agent-web-storage.ts`, `agent-clipboard.ts`, `tab-clipboard.ts` | Cookies, local and session storage, clipboard read and write, the tab's clipboard record. |
| `src/lib/browser/agent-pdf.ts`, `tab-print.ts`, `agent-full-page.ts` | `browser_pdf`, the `window.print` shim (chrome feature), the full-page screenshot (Orca structure port). |
| `src/lib/browser/agent-download.ts`, `tab-downloads.ts` | `browser_download`; agent downloads in the agent folder, `awaitTabDownload`, `saveBufferAsDownload`. |
| `src/lib/browser/agent-recording.ts`, `agent-recording-state.ts` | `browser_record` (t3code port) on the shared recording core (P16), and the leaf `pointerFor` and `browser_status` read through. |
| `packages/contracts/src/browser-capture.ts` | P16 capture and document schemas: capture name pattern, limits, frame rates, retention range, `BrowserCapture`, recording bodies, `BrowserDocumentRef`, document types and host suffix, route failure copy. |
| `src/lib/browser/captures/capture-store.ts` | The captures folder: names, write, list, path guard, delete, `.part` files and retention over user and agent captures. |
| `src/lib/browser/captures/tab-recording.ts` | The one recording core of a tab (t3code port): encoder page, screencast, drain, person and agent cursors, press ring, key badge, sensitivity check; `recordViewerInput`. |
| `src/lib/browser/captures/user-screenshot.ts`, `user-recording.ts` | A person's screenshot; a person's recording with its limits, lifecycle and the `recordingState` chrome feature. |
| `src/lib/browser/documents/document-grants.ts`, `document-reader.ts` | Document grants (Orca port) and local file reads with the CSP (Orca port). |
| `src/lib/browser/documents/document-route.ts`, `document-exit.ts` | The context route that serves document origins and blocks document exits, and the exit passes. |
| `src/lib/browser/documents/document-address.ts` | `file:///` addresses: resolution, the restore-list and history wrappers, the `tabDocument` chrome feature. |
| `src/dashboard/server/routes/browser-captures.ts`, `browser-documents.ts`, `src/cli/commands/browser-captures.ts` | The capture routes, document resolution for the tab routes and Share as artifact, `pan browser captures`. |
| `src/dashboard/frontend/src/lib/browserCapturesApi.ts`, `browserDocuments.ts`, `components/Stage/panes/browser/BrowserCaptureButton.tsx`, `BrowserCaptureToast.tsx`, `BrowserShareArtifactDialog.tsx`, `components/Settings/browser/CapturesSection.tsx` | The pane's capture button, toast and share dialog, Open in browser from the explorer, and Settings → Browser → Agents & memory → Captures. |
| `src/dashboard/server/routes/browser-agent-observe.ts`, `src/lib/mcp/tools-browser-observe.ts`, `src/cli/commands/browser-observe.ts` | The eleven observe routes, the `browser_*` observe tools, the `pan browser` observe verbs. |
| `src/dashboard/frontend/src/components/Stage/panes/browser/AgentBrowserCursor.tsx`, `BrowserAgentBadge.tsx`, `src/dashboard/frontend/src/lib/uiCommands/revealBrowserTab.ts`, `Settings/browser/AgentsPanel.tsx` | The agent cursor (t3code port), the badge, reveal, and Settings → Browser → Agents & memory. |
| `packages/contracts/src/browser-dev-servers.ts`, `browser-network.ts` | P11 wire schemas: `BrowserDevServer`, `BrowserDevServerList`, the stop input and errors; `BrowserNetworkSettings` and the upstream proxy schemes. `BrowserExecutionHost` lives in `browser.ts`. |
| `src/lib/browser/dev-servers/listeners.ts` | Listening TCP sockets: `/proc/net/tcp{,6}` (Linux), `lsof` (macOS), `netstat` + `tasklist` (Windows). Port of t3code `PortScanner.ts` / `windowsTcpListeners.ts`. |
| `src/lib/browser/dev-servers/attribution.ts`, `configured-ports.ts`, `web-probe.ts` | Which issue or conversation owns a listener (environment, then cwd), configured preview ports and stopped rows, the HTTP probe that keeps only web servers. |
| `src/lib/browser/dev-servers/dev-servers.ts` | `DevServers.list`: one scan cached 3 s, refused and own ports dropped, labels registered, linked machines' rows merged within 2.5 s. |
| `src/lib/browser/dev-servers/stop-server.ts` | Stopping a dev server's process group, with the shared-group refusals (t3code port). |
| `src/lib/browser/dev-servers/label-proxy.ts` | The `*.preview.localhost` label proxy (Orca port). |
| `src/lib/config-yaml/browser-network.ts` | `browser.network`: lenient load (one warning per invalid key), strict settings-door validation. |
| `src/lib/browser/execution-host.ts`, `host-errors.ts`, `stored-tabs.ts` | The owner's default execution host (D-10), explicit-host validation (D-12) and its errors, the stored `execution_environment_id`. |
| `src/lib/browser/partition-contexts.ts`, `network/webrtc-preference.ts` | Partitions keyed by (profile, execution host); the WebRTC preference written before each linked launch. |
| `src/lib/browser/network/profile-preferences.ts` | Reads and writes a partition's `Default/Preferences` before a launch; removes stored web push subscriptions (PAN-8201). |
| `src/lib/browser/engine-log.ts` | Chromium's own lines in `~/.overdeck/logs/browser-engine.log`, and `browserWarn`, which keeps them out of the dashboard log (PAN-8201). |
| `tests/e2e/browser/engine-connections.slow.test.ts` | Reads Chromium's net log and fails on a host that the engine contacts by itself (PAN-8201). |
| `src/lib/browser/network/tunnel-protocol.ts`, `tunnel-destination-policy.ts`, `upstream-proxy.ts`, `proxy-bypass-rules.ts` | The tunnel's frames and limits; the owner's destination policy and upstream proxy (Orca ports). |
| `src/lib/browser/network/linked-socks.ts`, `socks-request.ts`, `linked-failures.ts` | Home's loopback SOCKS5 servers, warm tunnels and recent failures (Orca ports), and the failure texts a linked tab shows. |
| `src/dashboard/server/ws-browser-tunnel.ts` | The owner's `/ws/browser-tunnel` door. |
| `src/lib/browser/bridge/bridge-protocol.ts`, `bridge-registry.ts`, `src/dashboard/server/ws-browser-bridge.ts` | The bridge's frames, the owner's registry of home bridges and the bridge rule (D-18), the owner's `/ws/browser-bridge` door. |
| `src/lib/browser/bridge/bridged-caller.ts`, `src/dashboard/server/services/browser-bridge-client.ts` | Home's bridged caller from its own records (D-19, D-25); opening bridges (D-20) and running bridged frames. |
| `src/dashboard/server/services/linked-browser-sync.ts` | Linked tabs follow their links: reload tunnel failures on reconnect, close partitions on unlink, keep the bridge. |
| `src/dashboard/server/routes/browser-dev-servers.ts`, `machines-dev-servers.ts`, `src/cli/commands/browser-dev-servers.ts` | The dev-server routes (local and machine doors), `pan browser ports` and `open-url`. |
| `src/dashboard/frontend/src/lib/browserDevServers.ts`, `Stage/panes/browser/BrowserEgressChip.tsx`, `Settings/browser/NetworkPanel.tsx` | Dev-server rows and `openDevServer` (D-24), the egress chip, Settings → Browser → Network. |
| `packages/contracts/src/browser-extension.ts` | P12 extension schemas (PAN-6048): ids, installs, per-profile state, views, status, previews, toolbar and menu items, failure codes and copy, limits, surface close codes, the Web Store link parser (Orca port). |
| `src/lib/browser/extensions/install-store.ts`, `policy.ts`, `errors.ts` | The `browser_extensions` and `browser_profile_extensions` tables and folders; the `browser.extensions` switch (config and managed policy); `BrowserExtensionError`. |
| `src/lib/browser/extensions/manifest.ts`, `permission-warnings.ts`, `match-pattern.ts`, `crx.ts`, `archive.ts`, `web-store.ts` | MV3 manifest reading, Chrome's permission wording, URL match patterns, CRX3 verification, archive extraction, Web Store download and update checks (Orca ports). |
| `src/lib/browser/extensions/prepare.ts`, `worker-shim-source.ts`, `page-shim-source.ts`, `manager-extension.ts` | Prepared folders (hard links plus the two shims), promoted grants, and the manager extension (`chrome.management.setEnabled`). |
| `src/lib/browser/extensions/partition-runtime.ts`, `browser-session.ts`, `extension-workers.ts`, `tab-identity.ts`, `page-adoption.ts`, `native-hosts.ts`, `runtime-registry.ts` | One partition's runtime: load, enable, disable, remove, reload under the partition lock; the limited browser session; worker change notices; `chrome.tabs` ids; extension-opened tabs; native host manifests. |
| `src/lib/browser/extensions/tab-extensions.ts`, `surfaces.ts`, `surface-input.ts`, `context-menu-items.ts`, `grants.ts`, `extension-pages.ts` | The extensions chrome feature: toolbar, actions, popups and side panels through the page session, context-menu items, permission prompts, the store bridge, extension pages in restore and history. |
| `src/lib/browser/extensions/service.ts`, `updater.ts`, `src/lib/browser/host-extension-seams.ts` | The `BrowserExtensions` service, the 5-hour updater with held updates, and the host seams (`extensionRuntime`, `openExtensionPage`). |
| `src/dashboard/server/routes/browser-extensions.ts`, `browser-agent-extensions.ts`, `browser-extension-surface.ts`, `src/lib/mcp/tools-browser-extensions.ts`, `src/cli/commands/browser-extensions.ts` | The admin routes, the agent routes, `/ws/browser-extension`, `browser_extensions`, `pan browser extensions` and `pan browser extension`. |
| `src/dashboard/frontend/src/components/Settings/browser/ExtensionsPanel.tsx`, `ExtensionDialogs.tsx`, `extensionsApi.ts`, `components/Stage/panes/browser/extensions/*` | Settings → Browser → Extensions, the install and update dialogs, and the pane's Extensions button, pinned icons, prompts, store bar, popup panel, side-panel dock and command shortcuts. |

## Engine order and start

`browser.engine: auto` uses Playwright's Chromium (`chromium.executablePath()` from `playwright-core` 1.66.1) when it exists, else `browser.executable`. `bundled` and `external` force one. The engine starts lazily, on the first operation that needs a page: building the host never launches Chromium and never fails, because the host is part of the dashboard's required layer graph. A start is single-flight. It resolves the engine, takes the profile lock (a live holder refuses with `profile_in_use`; a stale one has its Chromium reaped first), launches one persistent context for profile `default`, and remembers the last failure so `GET /api/browser/status` can report it. No launch reads CPU or memory pressure: a busy machine never stops the engine, a partition or the DevTools reader page from starting (PAN-6435).

**Engine installer (PAN-6336).** Overdeck installs Playwright's Chromium itself. A Chromium of Playwright counts as installed only with its `INSTALLATION_COMPLETE` marker (`accessEngine` in `engine.ts`, PAN-8319), because another process may still unpack it. Setup asks for the same marker, so a download that was cut off is done again (PAN-8320). When the engine resolves `engine_not_installed`, `server-browser.ts` asks `engine-installer.ts` (`onEngineMissing`), which starts a background install job (trigger `first-use`) and fails the operation fast with `engine_installing` (`fixCommand: null`). The job runs the unprivileged half of `runSetup` with output piped through `pipedSetupRun` (the child inherits the server's environment, so under the desktop app it keeps `ELECTRON_RUN_AS_NODE=1`), parses Playwright's `NN% of` progress lines, and kills a run after 15 minutes. Success is decided by resolving the engine again, not by setup's exit code; Linux root steps that remain become the job's `followUp`. At most one job runs per server process. Automatic triggers (`first-use`, and `boot` in the desktop app only, from `main.ts`) never run as root, never with `OVERDECK_PUBLIC_LINK_ONLY=1`, and `first-use` waits 10 minutes after a failed automatic job. **The first hour (PAN-8319):** while Home is simple, no conversation has an answer and none from the simple view has started, the boot does not ask. `viewer-download.ts` (`src/dashboard/server/services/`) asks when the first such conversation has started, on every system, also through `startAtBoot()` with its rules. The operator's **Install browser engine** button (`POST /api/browser/engine/install`, trigger `button`) refuses only root and reasons no download fixes. `GET /api/browser/status` carries the job as `install` (`Idle`, `Running{progress}`, `Succeeded{followUp}`, `Failed{message}`) and reports `engine_installing` for as long as a job runs, even once the executable exists, because Playwright extracts before it marks the install complete. `engine_installing` never feeds engine-loss recovery or the remembered last failure. Every finished job, and every download by `pan install` or `pan sync`, writes the install record `~/.overdeck/browser/engine-install.json`, which `pan doctor` reads. Each dashboard installs its own engine: a pane always talks to the dashboard that served it, so no route forwards an install to a linked machine.

## The engine's own connections and its log (PAN-8201)

Two things made the engine contact Google's push service (GCM):

1. **The policy listener of Chromium 153.** It registers every profile with GCM after a start. Chromium 161 registers only when a policy client exists, which no profile here has, so the engine update of v0.103.0 (PAN-7805) ended this one.
2. **A web push subscription, in every version.** With the notifications permission a site can call `pushManager.subscribe()`. Chromium then contacts `android.clients.google.com` and `mtalk.google.com:5228`, and does so again after each later start, because the profile stores the subscription.

Against the second one:

- Every launch passes `--disable-blink-features=AutomationControlled,PushMessaging`, as one switch because Chromium uses only the last one. `PushManager` does not exist in pages and workers, so a site sees a browser without push; `Notification` still works while the page is open. `--disable-notifications` would also remove `Notification`, and `--disable-background-networking`, which Playwright already passes, does not stop GCM.
- The switch does not stop the reconnect of a subscription that already exists, so `dropPushSubscriptions` removes `gcm.push_messaging_application_id_map` from `Default/Preferences` before each launch of a persistent partition. A profile that cannot be edited still opens.
- An extension opens no GCM connection by being installed, also with the `gcm` permission. It does when its own code asks for a token (`chrome.instanceID.getToken`), and Overdeck does not block that.

**Other connections.** Measured on Linux with Chromium 161: none in 10 minutes with one blank tab (default profile, shared browser, default profile with an extension) on a computer with a local resolver. With `8.8.8.8` or `1.1.1.1` as the system resolver, Chromium uses the encrypted DNS service of that provider. Overdeck keeps that, because it goes to the provider the computer already uses. It downloads no Safe Browsing lists, and Overdeck passes no argument about Safe Browsing.

**The engine's output.** Overdeck never streams Chromium's stderr, but Playwright appends its last lines to the message of an error ("Browser logs:", "Call log:"). So `browserWarn` (`engine-log.ts`), which every browser module uses as its `warn`, cuts an error's message before that part. The lines themselves go to `~/.overdeck/logs/browser-engine.log` (`<ISO time> [<profile or shared>] <line>`, cut at 2,000 characters, mode 0600); `log-rotation.ts` rotates it with the other logs of that folder. `ServerBrowserContexts` attaches each process to the file right after its launch, and writes the message of a failed launch before `diagnose` reads it. The lines come from Playwright's in-process `browserLogsCollector`, reached the way `stubWorkerBadges` reaches the session, because the public `logger` option gives only `api` lines. With another playwright-core shape nothing is written and the engine still runs; the browser spec pins the shape.

**A crash and a failed start** are each one line in the dashboard log. The crash line comes from the same stream: `<process did exit: …>` with an exit code other than 0 or a signal, and no earlier `<gracefully close start>`, `<forcefully close>` or `<kill>` of that process, so a restart prints none. A context's `close` event cannot say it, because Playwright writes the exit line after that event. The line for a failed start comes from `onEngineStartFailed` in `recovery.ts`: the reason and the message, once until the engine starts again, and none for `engine_installing`.

**When `engine-connections.slow.test.ts` names a host:** find out which feature of Chromium contacts it and switch that off. A host that has to stay goes into `ENGINE_OWN_HOSTS` in the test and into `configuration/network.mdx`.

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

## Finished work and the tab limit

A tab of a conversation or issue stays open when its pane closes, so tabs of finished work used to fill `browser.max_tabs`. PAN-7711 closes them. Nothing about "finished" is stored: `owner-work.ts` reads it each time.

- **Finished:** the conversation is archived, or the tracker says the issue is closed. An ended conversation that nobody archived is open. A linked conversation, a missing row and an issue whose state no reader holds are unknown. An unknown issue is asked for in the background at most once an hour. Only finished work loses a tab.
- **In use** (`useOf`, then `inspect`): a viewer or a desktop render, a `protect()` hold, a pending sign-in (`keepOpen`, also for a tab without a page), a page being made, unsent input, unmuted media, or a page that did not answer. The page checks are the probe of Memory Saver, and only live tabs of finished work are asked.
- **Closable:** finished, not in use, and `Live` or `Unloaded`. A `Crashed` or `Unavailable` tab may show its message on a screen without a viewer, so only a person closes it.

Three closers share one queue in `tab-reclaim.ts`, so two opens never count the same free place and two closers never take the same tab:

| Closer | When | What it closes |
| --- | --- | --- |
| Making room | `reserve()` for a pane, `atLimit()` for a popup, an extension page and an agent's `prepareOpen` | The oldest `Unloaded` tabs of finished work: as many as are missing, or none when that is not enough |
| Sweep | Every 10 minutes | Tabs 24 hours after the latest of: the work finished, the tab was opened, the tab was last on a screen in this server run |
| Bulk close | The button in the list | The listed tabs that are still finished and free |

Each close goes in this order: inspect the tab, write its row in `browser_closed_tabs`, look again without waiting (same page, still listed, not in use), close. If the row cannot be written, the tab stays. If the second look fails, the row goes away again. A tab can be on a screen without a viewer after a restart or a loss of the engine, until its pane attaches again. So making room and the sweep leave a tab alone for 2 minutes after it was on a screen, and close nothing in the first 2 minutes of the host.

`browser_closed_tabs` keeps owner, project, profile, machine, address and title of at most 500 tabs. Incognito, hidden and blank tabs and extension pages close without a row. A local document is kept as its `file:///` address. A person's own Close writes no row. Deleting a profile and clearing history delete the rows. The table is the only record: a warning names the tab id and the name of the error, never an address or a title.

## Memory Saver and restored history

`memory-saver.ts` drives Orca's idle-discard scheduler (`lifecycle/browser-page-idle-discard.ts`) directly instead of through an Electron renderer: `pageId` is the tab id, `guestId` the tab's page generation, `rendererId` 0. A page reports hidden when it goes live, visible while a viewer is attached, and visible-then-hidden on each view, which restarts its idle time. Idle time runs on the awake clock (`lifecycle/awake-clock.ts`): a 20 s heartbeat, and a gap of 60 s or more means the process did not run, so sleep is excluded. The host reads the clock every 60 s while it has live tabs, which keeps the heartbeat, and with it wake detection, running.

A due tab is admitted, then probed for protection: a main-frame POST and `protect()` holds come from host state. Input comes from a listener for trusted `input` and `change` events that `createTab` installs in an isolated world (`Page.addScriptToEvaluateOnNewDocument` with `runImmediately`), so it covers form fields, contenteditable and rich-text editors, and a script-prefilled field does not count. The probe reads that flag, unmuted media and a PDF in the same world in every frame (`Page.createIsolatedWorld`), so page script cannot redefine what it reads. A failed probe or one over 2 s counts as protected. A free saves `Page.getNavigationHistory` and the scroll position, closes the page and sets `Unloaded{freed}`.

Chromium cannot inject history entries over CDP, so a reloaded tab has one real entry. `restored-history.ts` keeps the saved `{ entries, index }`; back and forward past the real history run `location.replace(entry)` through `Runtime.evaluate`, so Chromium's own history stays at one entry, and a new real navigation drops the saved forward entries.

## Routes

| Method and path | Scope | Answer |
| --- | --- | --- |
| `GET /api/browser/status` | `read:state` | `BrowserHostStatus` (no URLs) |
| `POST /api/browser/engine/install` | `admin` | PAN-6336: 202 `{ engineReady: false, install }` (job started, or one already runs), 200 `{ engineReady: true, install }`, 409 `engine_not_installable` (a reason no download fixes, or the server runs as root) |
| `GET /api/browser/tabs` | `admin` | `{ serverEpoch, revision, tabs }`; `?conversation=`, `?issue=`, `?floating=1`, `&hidden=1` |
| `POST /api/browser/tabs` | `admin` | 201 snapshot; 400 `invalid_url` or `invalid_owner`, 404 `owner_not_found`, 409 `tab_limit_reached`, 503 `browser_unavailable` |
| `GET /api/browser/tabs/:tabId` | `admin` | snapshot (counts as a view); 404 `tab_not_found` |
| `DELETE /api/browser/tabs/:tabId` | `admin` | 204; 404 |
| `POST /api/browser/tabs/:tabId/navigate` | `admin` | snapshot; 400, 404, 503 |
| `POST /api/browser/tabs/:tabId/reload` | `admin` | snapshot; 404, 503 |
| `POST /api/browser/tabs/:tabId/history` | `admin` | snapshot; 400, 404, 409 `no_history` |
| `POST /api/browser/tabs/:tabId/load` | `admin` | snapshot; 404, 503 |
| `GET /ws/browser?tabId=` | `admin`, or a paired phone with `operate` | WebSocket stream (see [Stream protocol](#stream-protocol)); 400 without `tabId`, 404 to a plain GET; `authorizeBrowserViewerUpgrade` ([Phone (P15)](#phone-p15)) |
| `POST /api/browser/tabs/:tabId/file-chooser/:chooserId` | `admin` | multipart upload answering the page's file chooser: 204 (an empty form cancels), 404 `tab_not_found`, 409 `chooser_gone`, 413 `upload_too_large` (over 20 files or 100 MiB) |
| `GET /api/browser/history` | `admin` | `?project=&q=&order=recent\|frequent&limit=&cursor=` → `BrowserHistoryPage` |
| `POST /api/browser/history` | `admin` | restore one removed `BrowserHistoryEntry` for Undo → 201 `{ entry }` |
| `DELETE /api/browser/history/:entryId` | `admin` | `{ entry }`; 404 `history_entry_not_found` |
| `DELETE /api/browser/history` | `admin` | `?project=` → `{ removed }`; without a project clears all history. Clears the closed tabs too |
| `GET /api/browser/closed-tabs` | `admin` | `?conversation=` or `?issue=` → `{ tabs: BrowserClosedTab[] }`, newest first; 400 without exactly one owner |
| `DELETE /api/browser/closed-tabs/:closedTabId` | `admin` | `{ removed }` |
| `GET /api/browser/open-tabs` | `admin` | `BrowserOpenTabs`: every tab of every owner, hidden ones included; not a view of a tab |
| `POST /api/browser/open-tabs/close-finished` | `admin` | `{ tabIds }`, 1 to 64 → `{ closed, kept }`; 400 |
| `GET /api/browser/tabs/:tabId/downloads/:downloadId` | `admin` | the indexed saved file as an attachment; 404 |
| `POST /api/browser/tabs/:tabId/downloads/:downloadId/cancel` | `admin` | 204; 409 `download_not_in_progress` |
| `POST /api/browser/tabs/:tabId/downloads/:downloadId/reveal` | `admin` | 204 after revealing the file on the host; 404 |
| `POST /api/browser/tabs/:tabId/drop/:dropId` | `admin` | ticket-bound multipart file drop, staged under `~/.overdeck/browser/staging/drop-<uuid>/` for 60 s (PAN-6257), a folder no isolated agent can write, because Chromium reads the files by path; 204, 404, 409 `drop_gone`, 413 |
| `POST /api/browser/tabs/:tabId/design/capture` | `admin` | `{ target: 'elements', ids }` or `{ target: 'viewport' }` → 200 `image/png`; 400, 404, 409 `design_inactive`, `selection_gone`, 503 `capture_failed` |
| `GET /api/browser/tabs/:tabId/notes` | `admin` | `{ notes }` oldest first; 404 |
| `POST /api/browser/tabs/:tabId/notes` | `admin` | multipart `note` (`BrowserNoteCreate` JSON) and optional `markup` PNG (≤ 8 MiB) → 201 `BrowserNote`; 400, 404, 409 `notes_full`, `selection_gone`, `design_inactive`, 413 |
| `DELETE /api/browser/tabs/:tabId/notes` | `admin` | 204 (deletes every note of the tab) |
| `DELETE /api/browser/tabs/:tabId/notes/:noteId` | `admin` | 204; 404 `note_not_found` |
| `GET /api/browser/tabs/:tabId/notes/:noteId/screenshot` | `admin` | 200 `image/png`; 404 |
| `POST /api/browser/tabs/:tabId/note-images` | `admin` | multipart, one PNG, JPEG, GIF or WebP image (≤ 10 MiB) → 201 `{ id, name, path, mimeType }`; 400, 413 |
| `POST /api/browser/tabs/:tabId/notes/prepare` | `admin` | `BrowserNotesPrepareRequest` → 200 `BrowserNotesPrepared` (PAN-6041, see [Delivery (P5)](#delivery-p5)); 400 `bad_request`, 404 `tab_not_found` / `conversation_not_found` / `agent_not_found`, 409 `notes_gone` / `too_many_files` |
| `POST /api/browser/tabs/:tabId/screenshot` | `admin` | 201 `BrowserCapture`; 404 `tab_not_found`, 409 `tab_not_live`, 503 `capture_timeout` / `capture_failed` (P16) |
| `POST /api/browser/tabs/:tabId/recording` | `admin` | `{ action: 'start', keyStyle }` → 201 `{ startedAt, endsAt, frameRate, showInput }`; `{ action: 'stop' }` → 200 `{ capture, truncated }`; 409 `recording_active`, `recording_busy`, `recording_not_active`, `tab_not_live` (P16) |
| `GET /api/browser/captures` | `admin` | `BrowserCaptureList`, newest first, at most 200 (P16) |
| `GET /api/browser/captures/:name` | `admin` | the file streamed inline, single `Range`, `nosniff`, CSP `default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'`; 404 `capture_not_found` (P16) |
| `DELETE /api/browser/captures/:name` | `admin` | 204; 404 (P16) |
| `POST /api/browser/captures/:name/reveal` | `admin` | 204 after revealing the file on the host; 404 (P16) |
| `POST /api/browser/captures/prune` | `admin` | `{ removed }` (P16) |
| `POST /api/browser/tabs/:tabId/share-artifact` | `admin` | 200 `{ slug, url, created }`; 409 `not_a_document`, 422 `artifact_invalid` with `findings` (P16) |

P8 routes (all `admin`):

| Method and path | Answer |
| --- | --- |
| `GET /api/browser/profiles` | `BrowserProfileList` (a read: deletes nothing) |
| `POST /api/browser/profiles` | `{ name, bindTo? }` → 201 view; 400 `invalid_name`, 409 `profile_limit_reached` |
| `PATCH /api/browser/profiles/:profileId` | `{ name }` → view; 404 `profile_not_found`, 409 `profile_read_only` |
| `DELETE /api/browser/profiles/:profileId` | `{ closedTabs }`; 404, 409 |
| `POST /api/browser/profiles/:profileId/clear-cookies` | `{ scope: 'all' \| 'google' }` → `{ removed, reloadedTabs }` |
| `PUT /api/browser/profile-bindings` | `{ scope, profileId \| null }` → `{ ok: true }` |
| `GET` / `PUT /api/browser/settings` | `{ defaultProfileId, scope, identity }`; 400 `invalid_settings`, 422 `config_syntax_error` |
| `POST /api/browser/tabs/:tabId/reopen` | `{ profileId }` → 201 snapshot; 400 `same_profile` |
| `GET /api/browser/sites` | `?profile=` → `BrowserSiteSettings` |
| `PUT /api/browser/sites/permissions` | `{ profileId, origin, permission, decision: allow \| block \| ask }` → settings |
| `PUT /api/browser/sites/display` | `{ profileId, site, zoomPercent?, appearance? }` → settings (both null deletes) |
| `DELETE /api/browser/sites/certificates/:id` | `{ reloadedTabs }`; 404 `certificate_not_found` |
| `POST /api/browser/tabs/:tabId/permission` | `{ requestId, decision, remember }` → snapshot; 409 `request_not_pending` |
| `POST /api/browser/tabs/:tabId/certificate/trust` | 409 `certificate_trust_unavailable` (P8b seam; trust is not available yet, #6138) |

`POST /api/browser/tabs` also takes `profileId` (404 `profile_not_found` when unknown).

P16: `POST /api/browser/tabs` and `POST /api/browser/tabs/:tabId/navigate` also take
`{ document: { root, path } }` (an explorer root) or a `file://` `url`, which open a local document:
400 `invalid_document`, 403 `document_outside_projects`, 404 `document_not_found`; `url` and
`document` together is 400. `GET`/`PUT /api/browser/settings` also carry `captureRetentionDays`,
`recordingFrameRate` and `recordingShowInput`.

P11 (PAN-6047) routes:

| Method and path | Scope | Answer |
| --- | --- | --- |
| `GET /api/browser/dev-servers?issue=&conversation=&all=1` | `read:state` | `BrowserDevServerList`. The operator may ask for any owner (no filter = all); an agent only for owners in its scopes (`all` is 403 `browser_no_scope`). At most one filter (400). |
| `GET /api/browser/dev-servers?issues=PAN-1,PAN-2` | `read:state` | The lists of 1 to 10 issues in one `BrowserDevServerList`, each row with its issue as `owner` and each unreachable machine once. Operator only (403 `browser_no_scope`); 400 for a bad list or another filter beside it (PAN-7369). |
| `POST /api/browser/dev-servers/stop` | `admin` | 204; 400 `bad_request`, 404 `not-found`, 409 `shared-group`, 501 `unsupported`, 502 `signal-failed`; with `environmentId` it forwards to that machine (503 `machine-offline`) |
| `GET /api/machines/dev-servers` | `read:state` | Machine credential only (403 `machine-only`): this machine's rows with `machine: null` |
| `POST /api/machines/dev-servers/stop` | `operate` | Machine credential with operator access only (403 `machine-access-insufficient`); same answers as the local stop |
| `GET /ws/browser-tunnel`, `GET /ws/browser-bridge` | (upgrade) | See [Tunnel protocol](#tunnel-protocol) and [Bridge protocol](#bridge-protocol) |
| `GET /ws/browser-device-tunnel` | (upgrade) | A paired phone's tunnel to this machine's loopback; see [Phone (P15)](#phone-p15) |

`POST /api/browser/tabs` and `POST /api/browser/tabs/:tabId/reopen` take `executionHost` (operator only, D-12): 404 `machine_not_found`, 409 `machine_access_insufficient`, 400 `execution_host_unsupported` (incognito), 400 `same_partition` (reopen to the tab's own partition). `GET /api/browser/tabs` with an owner filter adds `defaultExecutionHost`. Loading a tab whose machine was unlinked answers 409 `execution_host_gone`.

Every mutation calls the dashboard mutation guard. The tab routes above stay `admin`: they are the operator's and the pane's. Agents use the agent routes below.

## Seams for later pillars

- **P2 (stream viewer, done in PAN-6038):** `ServerBrowser.attachViewer({ tabId, canOperate, maxWidth, maxHeight, quality })` returns a scoped `BrowserViewer { output, input }`; while any viewer is attached the tab is never freed. Tab events reach viewers as `tab`, `popup` and `gone` outputs.
- **P6 (agent browser tools, done in PAN-6042):** see [Agent browser control](#agent-browser-control-p6).
- **P7 (agent observe and environment, done in PAN-6043):** see [Agent observe and environment](#agent-observe-and-environment-p7).
- **P16 (captures and documents, done in PAN-6052):** see [Captures (P16)](#captures-p16) and [Documents (P16)](#documents-p16).
- **P8 (profiles):** every tab has a `profileId`, fixed at open. P8 added profiles, partitions and site settings; see below.

## Profiles and site settings (P8)

### Tables

`profile-store.ts` and `site-store.ts` create five tables in `overdeck.db` lazily with `runSchemaTopUp`, like `tab-store.ts`. Built-in profiles (`default`, `incognito`) are never rows. Rows decode one at a time; a damaged row is skipped with one warning per read.

```sql
CREATE TABLE IF NOT EXISTS `browser_profiles` (`profile_id` text PRIMARY KEY NOT NULL, `name` text NOT NULL, `kind` text NOT NULL, `owner_kind` text, `owner_ref` text, `source_json` text, `created_at` integer NOT NULL, `updated_at` integer NOT NULL)
CREATE TABLE IF NOT EXISTS `browser_profile_bindings` (`scope_kind` text NOT NULL, `scope_ref` text NOT NULL, `profile_id` text NOT NULL, `updated_at` integer NOT NULL, PRIMARY KEY (`scope_kind`, `scope_ref`))
CREATE TABLE IF NOT EXISTS `browser_site_permissions` (`profile_id` text NOT NULL, `origin` text NOT NULL, `permission` text NOT NULL, `decision` text NOT NULL, `updated_at` integer NOT NULL, PRIMARY KEY (`profile_id`, `origin`, `permission`))
CREATE TABLE IF NOT EXISTS `browser_site_display` (`profile_id` text NOT NULL, `site` text NOT NULL, `zoom_percent` integer, `appearance` text, `updated_at` integer NOT NULL, PRIMARY KEY (`profile_id`, `site`))
CREATE TABLE IF NOT EXISTS `browser_certificate_trust` (`id` text PRIMARY KEY NOT NULL, `profile_id` text NOT NULL, `origin` text NOT NULL, `error` text NOT NULL, `fingerprint256` text NOT NULL, `issuer` text NOT NULL, `subject` text NOT NULL, `valid_to` text, `created_at` integer NOT NULL)
CREATE UNIQUE INDEX IF NOT EXISTS `browser_certificate_trust_identity` ON `browser_certificate_trust` (`profile_id`, `origin`, `error`)
```

A trust record is unique per (profile, origin, error): trusting a new fingerprint replaces the row. A profile keeps at most 200 records; the 201st deletes the oldest. Deleting a profile deletes its rows in all five tables. Cookie counts, tab counts and "in use" are read live, never stored.

### Partitions

A partition is one Chromium user-data directory: the pair (profile, execution host). Each persistent partition is its own Chromium process (one Playwright persistent context); `incognito` is a non-persistent context on the shared browser, which retires 60 s after its last context. Directories sit directly under `~/.overdeck/browser/profiles`: `profiles/<enc(profileId)>` for this machine and the sibling `profiles/<enc(profileId)>@<first 16 hex of sha256(environmentId)>` for a linked machine (P11), so the host lock's leftover-Chromium reaper still matches every partition. `sweepUnlinkedPartitions` deletes `@` directories whose link is gone (on `GET /api/browser/profiles` and at server start).

**Close semantics (D-4).** A close the host asked for (restart, idle close, delete, incognito clear), and an unexpected close of any partition except the default one, unload only that partition's live tabs (`Unloaded{restored}`); the engine keeps running and the next use relaunches the partition. The host unloads the tabs before it closes the context, so the result never depends on Playwright reporting the context close in the same turn as its pages' closes. An unexpected close of the default partition is still an engine loss, and the lost engine's other partitions are closed with it. A non-default partition with no live tab closes after 60 s (`PARTITION_IDLE_CLOSE_MS`), also when it was opened without a tab, and never while a page is being made in it. The incognito context closes when its last tab closes.

**Profile resolution** (`profile-resolution.ts`, the host's `resolveProfile` dependency): the owner's own binding, the owner's project binding, the scope rule's managed profile (`m-project-<key>` or `m-issue-<ID>`, created on first use), `browser.default_profile`, then `default`. A binding to a deleted profile is skipped. Managed profiles whose workspace or project is gone are deleted when they have no tabs (open or restorable). The sweep runs once at server start; a read never deletes. A profile is deleted only when its owner is known to be gone: an owner lookup answers present, gone or unknown, and a missing, empty or unreadable `projects.yaml`, an unresolvable project or any filesystem error other than `ENOENT` is unknown, which keeps the profile.

### Per-tab guards

`installTabGuards` (`tab-guards.ts`) runs for every new page, after the identity is applied. A guard that fails to install is logged and never fails the tab; the others still install. Its handle is `tab.guards`.

- **Navigation gate** (`navigation-gate.ts`, D-6). `Fetch.enable` for `Document` requests at the request stage on the tab's own CDP session. A paused main-frame request gets the site rule's identity (`Emulation.setUserAgentOverride`), the site's stored appearance (`Emulation.setEmulatedMedia`, `prefers-color-scheme`) and zoom, then continues with matching identity headers. A paused subframe request continues with rewritten headers only when the site rule differs from the mode (Chase iframes in `standard`). Every paused request is continued exactly once. Chromium holds renderer-bound Emulation commands during a navigation and delivers them at commit, so the gate sends them, continues, then awaits them (awaiting first deadlocks the navigation); `framenavigated` applies the display again. Before every navigation the host starts itself (`openTab`, `navigate`, `loadTab`) it calls `tab.guards.prepare(url)`, which applies the destination's settings while no navigation is in flight, so that document's first script sees them (CP-A, below).
- **Permission shim** (`permission-shim.ts`, D-7). `Runtime.addBinding` with a per-process random name, and `Page.addScriptToEvaluateOnNewDocument` (`runImmediately`) of a page-world script that wraps `getUserMedia`, `getCurrentPosition`/`watchPosition`, `Notification.requestPermission` and `clipboard.read`/`readText`, and rejects `getDisplayMedia` with `NotAllowedError` (P16 keeps this: people capture on the host, pages never capture). Each wrapper calls the binding with `{ id, permission }` and waits; the host answers by calling the per-process resolver in the caller's execution context, then the wrapper calls the original API. The host takes the origin from the main frame's URL, never from the payload. A stored or session decision answers at once; otherwise the request joins the tab's FIFO queue (duplicates join), the head is published as the snapshot's `permissionRequest` and a `siteState` event, and it is dismissed after 60 s or when the main frame loads a new document. Decisions are applied with Playwright grants (`site-permissions.ts`): `clearPermissions`, the `clipboard-write` baseline, one `grantPermissions` per allow, when a partition context first opens and after every change. Session decisions live until the partition closes.
- **Certificate failures** (`certificate-trust.ts`, D-8). Every certificate error is cancelled on the tab's own session (`Security.setOverrideCertificateErrors`). A cancelled URL is remembered for 10 s, and `tab-page.ts` turns a main-frame `ERR_ABORTED` that matches one into `LoadFailed { description: 'net::<error>' }` and the snapshot's `certificateError`, whose details (issuer, subject, validity, SHA-256 fingerprint, base64 SHA-256 SPKI hash) come from the fingerprint probe (`tls.connect`, verification off, 5 s timeout, a cache of at most 64 origins for 60 s). The next main-frame navigation clears it. **Trusting a certificate is not available in P8** (operator decision 2026-12-05, after the security re-check of PR #6105; follow-up #6138): every failure reports `trustable: false` with a reason, and the trust route answers 409 `certificate_trust_unavailable`. Trust must be bound to the exact certificate Chromium received, for one (profile, origin, error), and P8 has no way to do that: CDP shows no certificate while a certificate error is pending (`Network.getCertificate` returns nothing then, and hangs while a document response is held at the Fetch response stage; Chromium reports the certificate only after the page commits), and `--ignore-certificate-errors-spki-list` is unsafe as a trust store — `services/network/ignore_errors_cert_verifier.cc` hashes every certificate the server presents (intermediates included), checks before normal verification, clears every error on a match and ignores the hostname. The trust store, forget route and Settings table stay as seams for #6138.

**Hazard for P2 and P3.** `page.setViewportSize` drops the zoom override that `applyZoom` sets with `Emulation.setDeviceMetricsOverride`. Any code that calls `page.setViewportSize` must call `applyZoom(tab, tab.zoomFactor * 100)` afterwards, as t3code's `applySetting` does.

### Seams for later pillars

- **P8b (in-pane UI, #6071):** snapshot fields `certificateError` and `permissionRequest`, the `siteState` tab event, `POST …/permission`, `POST …/certificate/trust` (409 until #6138), `POST …/reopen`, and `NewProfileDialog`'s `extraUseFor` prop.
- **P9 (cookie import):** the `imported` kind and `source_json` (`ProfileStore.updateProfile` sets kind and source), `GOOGLE_COOKIE_DOMAINS` / `isGoogleCookieDomain`, `ServerBrowser.partitionContext(profileId)`, and the Session & cookies panel for its rows.
- **P11 (network, done in PAN-6047):** partitions are keyed by (profile, execution host); see [Linked partitions](#linked-partitions).
- **P6 (agent control):** `BrowserProfiles.resolveProfile(owner)` for agents' tabs, and the `admin` rows to lower.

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
| CP-C | trust, then load succeeds; forget plus a partition restart makes the next load fail | Superseded: trusting is not available in P8 (see Certificate failures). The slow test now checks that the failure carries the probe's fingerprint and SPKI hash, that trust answers `certificate_trust_unavailable`, and that a reload fails the same way. |

**Why CP-A (b) is partial.** While a navigation is in flight, Chromium holds renderer-bound `Emulation` commands (`setEmulatedMedia`, `setUserAgentOverride`, `setDeviceMetricsOverride`) sent on the page's CDP session until the new document commits. They then reach that document around its first scripts. Awaiting their answers before `Fetch.continueRequest` deadlocks the navigation. So the gate sends the settings, continues the request, then awaits the answers, and `framenavigated` applies the display again. Settings sent before a navigation starts do persist into the next document, across sites too. So the host calls `tab.guards.prepare(url)` before every navigation it starts itself (`openTab`, `navigate`, `loadTab`), and those pages see their site's settings from the first script. Request headers are rewritten in the gate either way, so the server always sees the right identity. Only a page script that reads `prefers-color-scheme`, `navigator.userAgentData` or the zoom once, at startup, after a link click or redirect to another site, can see the previous site's value.

## Chrome features (P3)

P3 keeps browser chrome out of the host monolith. `TAB_CHROME_FEATURES` registers the `tab-*.ts`
modules in a fixed order. A feature can install on a live page, send current state when a viewer
attaches, handle one chrome input and dispose before the page closes. An install failure is warned
and does not fail the tab. `chrome-input.ts` offers each supported message to the registry until one
handles it; `chrome-output.ts` sends state either to every viewer or only to the controller.

`chrome-probe.ts` creates one `overdeck-chrome` isolated world per page and binds
`__overdeckChrome` only in that world. The document-start script reports link hover, unhandled page
context menus, page-first find/zoom shortcuts, copied text and media audibility. Find answers come
from `Runtime.evaluate`, not the binding. Page JavaScript cannot observe or replace the binding.

Viewport changes have one order: set the page size, set touch emulation for phone or tablet
presets, reapply the site's zoom, then broadcast the CSS layout size after zoom. Fill follows the
controller's pane; preset and freeform sizes ignore pane resizes. Mute is page-level because the
streamed Chromium process produces no host audio: it mutes existing and newly playing media in the
isolated world, restores each element's prior state on unmute, persists the tab setting, and
reapplies it after reload or restore.

P3 adds two stores to `overdeck.db`:

| Table | Identity and retention |
| --- | --- |
| `browser_history` | One row per project/profile/URL, with visit count and last-visited time. Ephemeral profiles never write. The store keeps at most 50,000 rows and prunes the oldest 1,000 when full. |
| `browser_favicons` | One PNG data URL per origin. Ephemeral profiles never write. The store keeps at most 5,000 rows and prunes the oldest entries. |

### P3 checkpoint results

The real-Chromium checks ran on Linux with Chromium 153. All selected primary paths passed, so no
fallback route or main-world script was added.

| Checkpoint | Result |
| --- | --- |
| CP-F find highlights | Pass. `tab-find.slow.test.ts` painted CSS Custom Highlights from the isolated world, counted open-shadow-root matches, wrapped, and left the DOM unchanged. |
| CP-P PDFs | Pass. `tab-pdf.slow.test.ts` kept the PDF URL, produced a non-blank streamed frame and created no download. Chromium's inline viewer ships; `/api/browser/tabs/:tabId/document` was not needed. |
| CP-D file drop | Pass. `tab-drop.slow.test.ts` delivered a file's name and size through `Input.dispatchDragEvent`; the file-input fallback was not needed. |
| CP-M media mute | Pass. `tab-audio.slow.test.ts` muted media from the isolated world, restored pre-muted elements correctly and reapplied mute after reload. |
| CP-H Project Home sources | Pass. `BrowserHomeCard` uses each feature's `resourceDetails.hasWorkspace` flag and queries the first five running workspaces. With no dev servers and no recent pages, it shows “Dev servers and pages you visit appear here.” |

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
| `selectMenu`, `externalApp`, `dashboardHandoff` | `id`, `index`; `id`, `open`; `id`, `open` |
| `adjust` | optional `viewport`, zoom `in`/`out`/`reset`, `appearance` or `muted`; any viewer with `canOperate` |
| `dropStart` | page CSS `x`, `y` and file `count`; controller only |
| `find`, `findStop` | text, direction and find-next state; or stop; controller only |
| `editCommand` | `undo`, `redo`, `cut`, `copy`, `paste` or `selectAll`; controller only |
| `contextAction` | `menuId` and `copyImage` or `saveImage`; controller only |
| `paste` | text and optional HTML; controller only |
| `probe` | `x`, `y` (page CSS px): is the point editable? Controller only; answered at once, outside the `human` lane (P15) |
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
| `dashboardHandoff{id, route, connect, origin}`/`dashboardHandoffClosed{id}` | only the viewer whose click raised it; never re-offered on a handoff |
| `popup{tabId}` | the tab adopted a popup |
| `stats{latencyMs}` | after a probe round trip, at most once a second and only on a change of 5 ms or more |
| `unavailable{reason, message, fixCommand, libraries?}` | once, before close 4503 |
| `tabs{tabs}` | owner tabs on attach and after owner-tab changes; latest-only under backpressure |
| `linkHover{url}` | link under the pointer, or null; every viewer; latest-only |
| `shortcut{action}` | an unhandled page-first find or zoom shortcut; controller only |
| `probe{x, y, editable}` | the answer to this viewer's `probe` only; `editable: false` when the evaluation fails (P15) |
| `contextMenu{id,x,y,linkUrl,imageUrl,selectionText,editable}` | an unhandled page context-menu request; controller only |
| `clipboard{text?,image?}` | copied page data; controller only |
| `findResult{text,activeIndex,total,capped}` | current find result; controller only |
| `downloads{items}` | the tab's latest download rows; every viewer; latest-only |
| `dropTicket{id,expiresAt}` | a 60-second ticket bound to the requesting viewer and control generation |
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

**CP-A (Effect sockets).** The route is an Effect route because it needs the `ServerBrowser` service. The three browser sockets share `src/dashboard/server/routes/browser-socket-loop.ts` (PAN-4551). `receiveLoop` takes `socket.reader`, which performs the handshake, so it runs before the first write; it then hands each frame to the route in order, and every close ends it. `queueingWriter` puts a message into the buffer of the connection without waiting: the writer of Effect waits until the client has taken the data, and then the 8 MiB limit, which reads the `writableLength` of the raw socket, could never be reached. The route tests prove that binary writes arrive as binary, that `Socket.CloseEvent` closes with its code, and that a viewer that stops reading is disconnected. The raw `ws` fallback was not needed.

## Control and lanes

Every live tab has a `SessionControl` (`session-control.ts`). Its controller is a viewer id, or nobody; an agent assigned with `setAgent` acts while no viewer controls the tab. Every handoff bumps `generation`, and work queued under an older generation fails with `BrowserControlInterrupted`.

- **Lanes (D-5):** viewer input runs on `human`; P6 agent tools will run on `agent`; REST and CLI mutations (`navigate`, `reload`, `history`, `load` of a live tab) run on `system` through `runOnSystemLane`, so they never overtake viewer input queued before them (FR-14); reads use `observe` and skip the queue. Hover moves and same-direction wheel ticks waiting in the queue merge (`humanLatest`).
- **Auto-take (D-6):** the first operating viewer of an unclaimed tab takes control on attach; later viewers watch. Any viewer may take control from another viewer or an agent (last taker wins; t3code refuses a takeover from another viewer). A controller that disconnects leaves the tab unclaimed at once, and its held keys and buttons are lifted before anyone else's input runs.
- **Restore after a disconnect (PAN-6951):** `disconnectViewer` waits `CONTROL_RESTORE_DELAY_MS` (5 s), then gives control to the sole operating viewer still attached. The delay lets a pane that reloads or is enlarged reconnect and take its own tab back on attach. Nothing is restored when an agent is assigned, when two or more operating viewers remain (the delay starts again when departures leave one), or when any take, release or claim changed the generation meanwhile. `releaseControl` is deliberate and never starts a restore. The restore does not wait for the drain, because a running click may be blocked on a dialog the new controller must answer; the lane still runs the drain before the new controller's input. Input sent while the tab was unclaimed is dropped, never replayed.
- **Paused input (PAN-6952):** `BrowserStreamView` shows `BrowserPausedPrompt` on a canvas click, on a key and on a paste while this viewer is not the controller. `pausedInputOf` gives one of five reasons (`connecting`, `read-only`, `agent`, `another-viewer`, `unclaimed`); `read-only` (`!canOperate`) wins over the controller. The prompt sends only `takeControl`, on its own button, and closes once a `control` message says `controller: 'you'`. The sentinel is `readOnly`, not `disabled`, for a watcher, so a keyboard user can still Tab to it. Native tabs and the phone's mini player never show it.
- **Agents (D-7):** `claimForAgent` sets the agent and its label and broadcasts `controller: 'agent'` with `agent: {id, label}`; it is refused with `BrowserControlBusyError` while a viewer controls the tab.

## Page prompts

Prompts are held on the server and offered to the controller; a handoff re-offers a pending file chooser or external-app prompt with a new id, so the previous controller's answer no longer applies.

- **JS dialogs (`page-dialogs.ts`):** `page.on('dialog')` holds `alert`, `confirm`, `prompt` and `beforeunload` as the tab's one dialog, shown in every viewer's `control` with the page origin. Only the controller's `dialog` input answers it, outside the queue, because queued input may wait on the dialog. A closing tab accepts `beforeunload` at once.
- **HTTP auth (`document-fetch.ts`):** `Fetch.enable` on the tab's CDP session for document requests with `handleAuthRequests`; every paused request is continued (by the P8 navigation gate when it is installed, which also rewrites identity headers; otherwise by this module). A challenge becomes an `auth` dialog ("<origin> asks you to sign in. It says: <realm>") answered with `ProvideCredentials` or `CancelAuth`; a second challenge while a dialog is pending is cancelled; a new main-frame navigation abandons it. Navigations wait with `settleOnAuth`, so a sign-in prompt ends the wait. Credentials go to Chromium only. **CP-B:** `document-fetch.slow.test.ts` proved `Fetch.authRequired` fires on the tab's own session while ordinary pages still load; the dedicated-session fallback was not needed. Playwright's own session also intercepts, because every context has a route, and since Chromium 161 its "no opinion" on a challenge ends it; `stubWorkerBadges` therefore turns `handleAuthRequests` off for that session (PAN-7805).
- **File chooser (`file-chooser.ts`):** a chooser that opens while a viewer controls the tab is offered to it (`accept` cut to 1024 chars); the upload route reads the parts into memory and hands them to the page as buffers; nothing is written to disk (PAN-6257). A chooser that opens with no controller is dropped, which leaves the input doing nothing, as in headless Chromium.
- **`<select>` (`select-menu.ts`):** a controller's left press on a dropdown select is guarded (page handlers run, the native popup does not open); on release the visible options and the select's box go to that viewer as `selectMenu`. Multiple, list-box, disabled, customizable and over-10 000-option selects keep the real press. A main-frame navigation, release or handoff withdraws the menu.
- **External apps (`external-app.ts`):** `Page.frameRequestedNavigation` on the main frame to a scheme other than `http`, `https`, `about`, `data` becomes an `externalApp` prompt; `DENIED_POPUP_SCHEMES` and `blob:` never prompt. Open makes the client call `window.open` on the viewer's device (D-14). **CP-C:** `external-app.slow.test.ts` proved the event fires in headless Chromium 153 for a `mailto:` link click and for `location.href = 'slack://open'`; the isolated-world fallback was not needed. Chromium emits a main-frame `request` for such a URL, so `tab-page.ts` ignores requests to schemes a tab cannot load, and the tab stays on its page.
- **Dashboard hand-off (`dashboard-handoff.ts`, PAN-6219):** the navigation policy blocks every dashboard URL in a tab, so a link such as Bots Together's "Set up in Overdeck" (`https://overdeck.localhost/bots?connect=hermes`) would end on an error page. Instead, a document-start script (`dashboard-handoff-script.ts`) runs in its own isolated world `overdeck-handoff`, which page script cannot see, and reports through the world-scoped binding `__overdeckHandoff`. Only the top frame listens, with one `window` `click` listener in the bubble phase, so the page's own listeners run first. It cancels the click with `preventDefault()` and reports the URL only when the event is trusted and not already cancelled, uses the primary button with no modifier key, targets an `<a href>` without `download`, has an effective target (the anchor's, else `<base target>`) of `''`, `_self`, `_top` or `_parent`, and names a hand-off route. The allow-list has one route: path exactly `/bots`, no fragment, and a query that is empty or exactly one `connect` naming a Bots page platform (`BOT_PLATFORM_IDS` in contracts). Any other dashboard URL is not cancelled and stays blocked. A URL is a dashboard URL when its origin is a trusted origin or its host is one of the policy's blocked hosts on any port; the config is baked into the script when the tab is created, and the page matcher is a plain-JavaScript copy of `matchDashboardHandoff` (`dashboard-handoff-match.ts`), kept equal by a shared table test. The host re-validates each report, then offers a `dashboardHandoff` prompt only when the tab is not in the Agents profile (which never gets the script) and the controlling viewer released the left button or pressed Enter on the tab within the last 2 s (`activatedAt`, which `viewer-input.ts` stamps before it sends that input, because Chromium raises the click while it processes it). A report the host declines, such as an agent's click, is a no-op: nothing loads and nothing is replayed. The prompt is never re-offered to another controller; it closes when answered, when a newer hand-off replaces it, when the main frame navigates, and when the page closes. The wire carries the route and platform ids, never the page's URL, and Open makes the client build the path (`dashboardHandoffPath`) and load it with a full same-origin navigation (`window.location.assign('/bots?connect=hermes')`), so the route reads its own link as in an ordinary browser.

  **CP-A (planning probe, Chromium 153 outside the host):** `Page.frameRequestedNavigation` fires for a link click, but reports `reason=anchorClick` for a script `a.click()` too, and a navigation allowed to start ends on the policy's error page. An isolated-world listener sees `event.isTrusted` and its `preventDefault()` keeps the tab on its page with no request issued, so the design uses it.

  | Case | `frameRequestedNavigation` | Tab URL after 1.2 s | Dashboard reached |
  | --- | --- | --- | --- |
  | Trusted mouse click on the link | `anchorClick`, `currentTab` | `chrome-error://chromewebdata/` | no |
  | Script `a.click()` | `anchorClick`, `currentTab` | `chrome-error://chromewebdata/` | no |
  | Script `location.href = …` | `scriptInitiated` | `chrome-error://chromewebdata/` | no |
  | Trusted click on a `target=_blank` link | none on the opener; a popup opened | opener unchanged | no |
  | Isolated-world listener `preventDefault()` on a trusted click | none | unchanged | no |
  | Same listener, script `a.click()` (untrusted, not cancelled) | `anchorClick` | `chrome-error://chromewebdata/` | no |

  **WI-7 (real host, Chrome for Testing 153.0.8010.12):** `dashboard-handoff.slow.test.ts` drives the real host and viewer input against a stand-in dashboard that every policy layer blocks. A viewer click or Enter on the allow-listed link prompts once and the tab stays on its page; a page-script `a.click()` and a `/settings` link do not prompt and end on the blocked load error; a `target=_blank` link does not prompt on the opener; the stand-in dashboard receives no request. The planned path shipped: the world-scoped binding is added before the tab's first navigation, so no fallback was needed.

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
  during it resumes Design Mode with the selection and receives the current state; so does a viewer
  that control is restored to (PAN-6951). Another viewer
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

What the install leaves in the page (an exception to NFR-4, which covers the overlay): the script
stays registered for the tab's lifetime, so after the first start every document of the tab gets, at
document start, `__REACT_DEVTOOLS_GLOBAL_HOOK__` (bippy's), react-grab's pass-through
`requestAnimationFrame`/`cancelAnimationFrame` wrappers and the non-enumerable `__overdeckPageWorld`;
the first capture that reads default styles appends react-grab's off-screen style-probe `<iframe>` to
`document.body`. The iframe is not removed after a capture: react-grab caches it, and a removed
iframe breaks the next capture. A real-Chromium comparison showed no other DOM or stylesheet change.
`features/browser.mdx` Limits states this for users.

Since react-grab 0.2 (PAN-7815) the first element capture on a page also loads the page's scripts and
their source maps again, to find the source files of the components. The requests go to the addresses
that the page loaded its scripts from, and a second capture sends none; react-grab has no option
against them. A source map that hangs would hold react-grab for 8 seconds, past the 5-second limit of
`element-capture.ts` for the whole answer. So `elementContext` waits 3 seconds for react-grab, then
answers with the component name and path of the fiber chain and an empty stack.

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

## Agent browser control (P6)

PAN-6042. Agents act on the same server tab the operator streams.

### Agent routes

| Method and path | Scope | Answer |
| --- | --- | --- |
| `GET /api/browser/agent/status` | `read:state` | The current or `?tabId=` tab: URL, title, loading, control, dialog, file chooser, viewport, profile, the caller's tabs |
| `GET /api/browser/agent/tabs` | `read:state` | The caller's in-scope tabs |
| `GET /api/browser/agent/notes` | `read:state` | `?tabId=` or every in-scope tab with notes: `{ tabs: [{ tabId, url, title, notes, markdown }] }` (PAN-6041) |
| `POST /api/browser/agent/open` | `tell` | 201, status of the opened or reused tab |
| `POST /api/browser/agent/close` | `tell` | 204 |
| `POST /api/browser/agent/release` | `tell` | 204 |
| `POST /api/browser/agent/navigate` | `tell` | Status and effects |
| `POST /api/browser/agent/snapshot` | `read:state` | Masked snapshot with refs, `untrusted: true` |
| `POST /api/browser/agent/screenshot` | `read:state` | Image, or `{ unchanged: true }` |
| `POST /api/browser/agent/act` | `tell` | `{ result?, effects }` |
| `POST /api/browser/agent/query` | `read:state` | `{ value, untrusted: true }` |
| `POST /api/browser/agent/evaluate` | `tell` | `{ value, untrusted: true }` |
| `POST /api/browser/agent/wait` | `read:state` | `{ ok: true }` |
| `POST /api/browser/agent/dialog` | `tell` | Status |
| `POST /api/browser/agent/resize` | `tell` | `{ tabId, setting, viewport }` |
| `POST /api/browser/agent/appearance` | `tell` | `{ tabId, colorScheme }` |
| `GET /api/browser/agent-access` | `admin` | `BrowserAgentAccessSettings` |
| `PUT /api/browser/agent-access` | `admin` | Settings; 409 `browser_policy_locked` |

Errors carry a PRD D-24 code in `error` with a message that names the next step.

### Caller, scope and control

- **Caller (D-3).** From the credential, never the body: an agent token is that agent or
  conversation; the internal token or root session with `x-overdeck-browser-agent: <id>` acts as
  that agent (the CLI sends it from `OVERDECK_AGENT_ID`); root without it, or a trusted local
  caller, is the operator; any other credential is `browser_agent_only`.
- **Conversation ids.** `getConversationByAgentId` finds the conversation with or without the `conv-`
  prefix, exact name first: the Flywheel's row is stored as `conv-flywheel`. Code that needs the stored
  name reads it with `callerConversationName(caller)`; it never strips the prefix itself (PAN-6885).
- **Scope (D-4).** An issue agent reaches its issue's tabs; a conversation its own and its issue's.
  Floating tabs are never in an agent's scope. An out-of-scope tab is `tab_not_found`.
- **Current tab (D-6).** Last used, else the one tab a person watches, else the only tab; several
  is `browser_tab_required`, none `browser_no_tab`.
- **Control (D-5).** Reads run on the `observe` lane, also while a person controls the tab.
  Mutations claim the tab (`claimForAgent`, which also publishes the snapshot `agent` field and
  re-applies the tab's address blocks) and run on the `agent` lane; a person in control gives
  `browser_human_control`, another agent `browser_agent_mismatch`. A claim holds a Memory Saver
  protection. The 60 s sweep closes agent tabs idle 30 minutes that nobody watches and releases
  idle claims. The operator caller runs on the `system` lane.
- **Profiles (D-9).** Agent tabs open in `agentProfileFor(owner)`. A tab in another profile is
  usable only while a person watches it, and never for `evaluate` or `wait fn`.
- **Gate (D-11).** `browser.agent_access` and the managed policy decide per call.

### Sign-ins (PAN-7797, PAN-7838)

An agent asks for a sign-in in one of two places. The default is the **person's own browser**: the agent gives a public
address (`url`), the person opens it there, and a helper in their Chrome (`delegate_task` with `chrome: true`) goes on. With
`browser: 'overdeck'` and a reason (`why`) it is the **agent's tab in Overdeck's browser**. Both are rows of kind `sign-in` in
`agent_requests`: the first has `url` and no tab, the second has `sign_in` facts and no `url`.

**In the own browser.** Overdeck cannot see that browser, so only Done, Decline, 24 hours and the end of the asker end the
request. `sign-in/own.ts` (`OwnSignIns`, one instance in `services/sign-ins.ts`) looks once a minute while a request is pending
and sends the agent the result after 10 s if it has not read it. `routes/sign-ins-start.ts` resumes it at the start of the
dashboard. `agentRoute` answers these requests before the access check and the bridge (`beforeBrowser`), so an agent whose browser
use is off, or whose browser is on another machine, can ask too. The address may carry state: it is in the row and in
`GET /api/agent-requests`, and never in a log line, an activity entry or a message.

**In Overdeck's browser.** A person signs in on the agent's tab, and the agent goes on there. The request is a row of kind
`sign-in` in `agent_requests` (`tabId`, `startOrigin`, `why`, `doneUrl` without query and hash; never more of an address).
`sign-in/watch.ts` (`SignInWatch`) belongs to the agent browser's runtime and holds every pending request.

| Method and path | Scope | Answer |
| --- | --- | --- |
| `POST /api/browser/agent/sign-in` | `tell` | 201 `{ requestId, status, message, next }`; 200 for the request that is pending already |
| `GET /api/browser/agent/sign-in/:id/wait` | `read:state` | The status after at most 50 s; at the end with `message`, and with `tabId` when it had a tab |

Both are off the bridge's list, so an agent on a linked machine gets 501 `browser_bridge_unsupported` for a sign-in on a tab. A person's answers are
in [DASHBOARD-AUTH.md](DASHBOARD-AUTH.md) "Agent requests".

- **Start, in this order:** store the row; block the tab; release the asker's claim, so that the first viewer gets control by
  itself; end the agent's captures and recordings.
- **Block.** `AgentBrowser.resolveTarget` refuses the tab, and each tab whose `openerTabId` chain reaches it, with
  `browser_sign_in_pending`. `status`, `close` and `release` pass. `status` and `tabs` then give only the origin and no title.
  Work that was already running on the tab ends with the same error instead of an answer.
- **Look.** One 1 s interval for all requests, and none without one. A look never loads a tab, so a start of the dashboard
  starts no Chromium. It reads the page only after a person has controlled the tab, and never a value. `sign-in/finish.ts`
  decides: no visible password or code field in any frame, no address that names a step of a sign-in, no open window of
  the sign-in, and the page at `doneUrl` or back on the site it started on. That must hold for 3 s on one navigation.
- **End, in this order:** the person's control ends; the console and network entries of the tab and its windows go (a redirect
  carries codes); the row is settled, which lifts the block. Done, Decline, a closed tab, 24 hours and the end of the asker
  take the same way. If the agent has not read the result after 10 s, it gets a message.
- **No rule closes the tab.** `SignInWatch.holds` answers the idle rule of agent tabs (`AgentSessionsHost.held`) and the
  closers of finished work (`keepOpen`). Idle time starts again at the end of the sign-in. The watch arms stored requests at
  the start (`routes/sign-ins-start.ts`), before the closers begin after 2 minutes.
- **A lost tab.** A tab that is closed says so and settles `tab-closed`. One that is only missing, for example after a
  restart, leaves the request pending. The sign-in screen then calls `POST /api/agent-requests/:id/sign-in/open`:
  `tabFor` opens the start origin in the agent's profile and scope, and the request, the block and the result move to that tab.

### Navigation policy

Hard blocks for every tab: the dashboard API port(s) and supervisor (+1), the dev UI port,
CLIProxy, the key proxy, the default-port trusted-origin hosts and the Traefik apex, link-local
and metadata addresses. The private-network rule applies in the Agents profile and while an
agent drives a tab. Enforcement layers:

1. **PAC** at browser launch (`--proxy-pac-url`, `--proxy-bypass-list=<-loopback>`). Chromium never
   sends loopback addresses through it, so it blocks names, including names that resolve to
   private addresses.
2. **Context request routing** (CP-6A fallback 1, `makeContextBlocks`): Playwright `route` and
   `routeWebSocket` on every context before any page; it also sees service-worker requests.
3. **Per-tab CDP blocks** (`Network.setBlockedURLs`) plus the document check: the tab's document
   `Fetch` consumers (`document-fetch.ts`, `navigation-gate.ts`) fail a blocked document,
   redirect hops included (`isBlockedDocument`).
4. **Named URLs** (`browser_open`, `browser_navigate`) are checked with DNS before navigating.

The dashboard hand-off (PAN-6219, see Page prompts) changes none of these layers. It reads the
clicked URL in the page and cancels the click before any request exists, so it adds no exception
to any block: a dashboard page still never loads inside a tab.

### P6 checkpoint results

| Check | Result |
| --- | --- |
| CP-6A request-level blocking | All ten paths (navigation, redirect last hop, link, page fetch and `<img>`, blob Worker, service worker, cross-site iframe, WebSocket, popup, trailing-dot apex) blocked with all layers and without the PAC. The PAC alone blocks only the apex name; the CDP blocks alone miss workers, service workers, iframes, WebSockets and popups. Fallback 1 is in place. |
| CP-6B `aria-ref` locators | Hold: a snapshot ref clicks through `aria-ref=`. |
| CP-6C icon-only clickables | Hold: a `div` with a click handler and `cursor: pointer` gets a ref. |

The table is kept in `src/lib/browser/__tests__/agent-browser.slow.test.ts`.

### Seams for later pillars

- **P3 (tab strip):** `BrowserAgentBadge` and the snapshot `agent` field (tab event `agent`).
- **P7 (observe, done in PAN-6043):** see [Agent observe and environment](#agent-observe-and-environment-p7).
- **P10 (vault):** withheld page text and the `passkeyRequest` effect are not reported yet.
- **P11 (network, done in PAN-6047):** agents on linked machines reach this browser through the
  [bridge](#bridge-protocol), and `browser_open` takes an `environment-port` target. The loopback
  rule was not narrowed to discovered dev-server ports; it stays as P6 shipped it.

## Cookie import (P9)

PAN-6045 imports cookies from browsers on the dashboard's machine (Chrome family, Firefox and Zen,
Safari) and from JSON files into a P8 profile, and keeps session cookies across engine restarts.

**Check, then run.** `check` validates the source and profile (a requested profile directory must be
one the listing returns), refuses a running browser, missing Full Disk Access, an app-bound Windows
profile or a denied policy, copies the cookie database into a private 0700 directory under
`~/.overdeck/browser/import-tmp/` (the browser's own file is never opened; the copy is deleted in a
`finally`), reads and decrypts it, and plans the import (`import-plan.ts`: Google exclusion, expiry,
cookie-prefix rules, partition keys). The cookies stay in server memory under a random `checkId`
for 10 minutes, at most 4 checks at once. The response holds counts and up to 12 domain names, never
a value. `run` validates the target (never Incognito; a new profile is created with kind `imported`
and its source), answers `202` at once and writes in the background, not tied to the request: under
the profile's cookie mutation lock, it clears the imported domains only, writes in batches of 100
(one at a time when a batch is refused) and counts imported cookies by one read-back. A partition
that was cold is closed again so Chromium flushes the cookies to disk. The finished run drops its
cookies, keeps its status for 10 minutes, and adds a row to `browser_cookie_imports`:

```sql
CREATE TABLE IF NOT EXISTS `browser_cookie_imports` (`id` integer PRIMARY KEY AUTOINCREMENT, `profile_id` text NOT NULL, `profile_name` text NOT NULL, `source_label` text NOT NULL, `imported` integer NOT NULL, `skipped` integer NOT NULL, `created_at` integer NOT NULL)
```

The newest 50 rows are kept; deleting a profile keeps its rows.

| Route | Body → answer |
| --- | --- |
| `GET /api/browser/cookie-import/sources` | → `BrowserCookieImportSourceList` |
| `POST /api/browser/cookie-import/check` | `BrowserCookieImportCheckInput` → `BrowserCookieImportCheck` |
| `POST /api/browser/cookie-import/:checkId/run` | `{ target }` → 202 `BrowserCookieImportRunStatus` |
| `GET /api/browser/cookie-import/:checkId` | → `BrowserCookieImportRunStatus` |
| `POST /api/browser/cookie-import/open-full-disk-access` | → 204 (macOS) |

A policy refusal is 403 `cookie_import_disabled`, an expired check 404 `check_not_found`, every other
failure 409 `cookie_import_failed` with `reason`, `title` and the approved `message`. All five routes
are `admin`; agents get no import route or tool.

**Session cookies.** `session-cookies.ts` keeps each non-isolated, non-incognito partition's session
cookies in `<partition dir>/overdeck-session-cookies.json`: restored in `onContextOpen`, saved every
30 s when they changed and in the new `onContextClosing` hook, which `ServerBrowserContexts` awaits
(at most 5 s) before it closes a partition on purpose (`closeContext`, shutdown). `onContextOpen`
receives the isolation key so isolated shared contexts are skipped. Saves and restores take the
cookie mutation lock; `BrowserProfiles.clearCookies` clears under it and then rewrites the snapshot,
so a stale snapshot cannot bring cleared cookies back. The host seams `saveSessionCookies` and
`setSessionCookiesEnabled` carry the import service's save and the Settings toggle.

**Seam for P8b.** Every entry point opens the wizard with
`useCookieImportWizard.getState().open({ targetProfileId?, opener? })`
(`src/dashboard/frontend/src/lib/cookieImportWizardStore.ts`); P8b's profile chip menu calls it with
the chip's profile.

### P9 checkpoint results

- **CP-P9-1 macOS Keychain prompt:** not run (no Mac available during PAN-6045). Unit tests cover the
  `security` exit codes and the 30 s timeout; the fallback copy applies.
- **CP-P9-2 Windows DPAPI and app-bound detection:** not run (no Windows machine). Unit tests cover
  the DPAPI unwrap and app-bound detection.
- **CP-P9-3 "Open a tab with this profile" without an opener:** the fallback shipped: the done step
  creates the tab in the profile, navigates to the command deck, opens the floating owner's pane in
  the active deck and toasts "Opened a tab with {profile}.".
- **CP-P9-4 Linux listing:** not run during PAN-6045: the running dashboard serves `main`, which
  has no cookie-import route until this change ships. Run the read-only
  `pan browser import-cookies --list` after the release.
- **CP-P9-5 Linux locked keyring:** unit tests cover `Unlock` + `Prompt` with a fake bus; not run
  against a locked keyring.


## Passwords and passkeys (P10)

PAN-6046 adds a password manager and passkey handling to the server-owned browser, ported from Orca
(`scripts/upstream-ports.json`). Saved passwords never reach the dashboard except one explicit,
re-authenticated reveal.

| Module | Owns |
| --- | --- |
| `packages/contracts/src/browser-passwords.ts` | Wire schemas, the four stream inputs and outputs, copy, the Orca passkey helpers, the page-script protocol types |
| `src/lib/browser/passwords/os-seal*.ts`, `key-store.ts` | The per-home master key in the OS key store; AES-256-GCM `seal`/`unseal` |
| `src/lib/browser/passwords/vault-file.ts`, `vault-store.ts`, `vaults.ts`, `import-merge.ts` | Vault format, the per-profile store (one promise chain per vault), the registry, merge rules |
| `src/lib/browser/passwords/reauth.ts`, `run-process.ts` | System-password verifiers, grace, attempt limit, fill tickets |
| `src/lib/browser/passwords/login-tracker.ts`, `save-decision.ts`, `payloads.ts` | Orca's login tracker, save-or-update table and report readers |
| `src/lib/browser/passwords/chromium-import.ts`, `csv-import.ts` | The two import readers (Chromium reads through P9's sources, copies and keys) |
| `src/lib/browser/passwords/service.ts` | The `BrowserPasswords` Effect service the routes use |
| `src/dashboard/frontend/src/browser-page/passwords/*` → `design/password-detector.generated.ts` | The detector page script |
| `src/lib/browser/tab-passwords.ts` | `TabChromeFeature`: detector install, context check, tracker, save prompt, suggestions, fill |
| `src/lib/browser/passkey-watch-script.ts`, `tab-passkeys.ts` | The passkey watch and its `TabChromeFeature`; `passkeyRequestOf`, `cancelPasskeyRequest` |
| `src/dashboard/server/person-credential.ts` | `isPersonCredential`, `credentialKey` |
| `src/dashboard/server/routes/browser-passwords.ts`, `browser-password-import.ts` | Vault, re-auth and import routes |
| `frontend/.../panes/browser/passwords/*`, `frontend/.../Settings/browser/Password*.tsx`, `lib/browserPasswordsApi.ts` | Pane save card, key icon, fill dropdown, system-password dialog, passkey banner; Settings section |

**Vault and seal.** `<OVERDECK_HOME>/browser/passwords/<encodeURIComponent(profileId)>.vault.json`
holds `{ version: 1, format: 'overdeck-browser-passwords-v1', index, passwords, notes }`: the index
(entries and never-save origins) and each password and note are sealed separately, each with the
binding `[kind, id, origin]` in the plaintext, so a value copied under another entry does not open.
Sealed values are `'v1.' + base64(iv ‖ tag ‖ ciphertext)` (12-byte IV, AAD
`overdeck-browser-passwords-v1`). Writes go to a temp file renamed into place (0600; directory 0700).
A missing file is an empty vault; an unreadable or unopenable one answers `unreadable` or `keyLost`
and is never overwritten. Incognito has no vault; deleting a profile deletes its vault.

The master key (32 random bytes per Overdeck home, `homeTag = sha256(browserHome)[0..16]`) lives in
the Linux Secret Service (attributes `{ application: 'overdeck', purpose: 'browser-passwords', home }`),
the macOS login Keychain (`security`, the key on stdin only) or a Windows DPAPI blob. It is created
only when the store has none and no vault exists, read back before use, loaded once and cached; a
failure is held 30 s so a locked keyring does not prompt at every field focus.

**Threat model.** Sealing protects vaults at rest (a copied disk, a backup, another OS user). The
person gate (D-8) keeps agent and CLI tokens, the internal token, linked machines and connectors out
of every password route and stream output, and the agent sandbox hides the passwords directory; it
is not a boundary against an unsandboxed process running as the server's OS user, which can open the
same key store and mint a root dashboard session. Reveal and Copy need the OS password, which an
agent does not know; with "Ask for your system password before filling" on, every fill needs it too,
which closes the fill path. With that setting off (the default), such a process could fill a saved
login into a page it controls and read the field.

**Detector.** The bundle runs in the isolated world `overdeck-passwords` of every document's top
frame (`Page.addScriptToEvaluateOnNewDocument`), observes nothing until the host calls `enable` on
DOMContentLoaded, and reports through the world-scoped binding `__overdeckPasswordsReport` as JSON
`{ kind, payload }`. The host accepts a report only from the main frame's `overdeck-passwords`
context (`Page.createIsolatedWorld` returns it; dropped at each main-frame navigation) and takes the
origin from the main frame's URL. `typed`, `submitted` and `fieldFocused` count only while a person
viewer controls the tab, so agents' typing is never offered and agents never get a dropdown.

**Person viewers.** `/ws/browser` marks a viewer `person` when its credential is `root-session`,
`device` or `phone`. Password outputs go to person viewers; password inputs from any other viewer,
or from a person who does not control the tab, are dropped.

| Stream message | Direction | To / from |
| --- | --- | --- |
| `passwordSavePrompt { prompt }` | output | person viewers, on change and attach |
| `passwordField { field }` | output | the controlling person |
| `passwordFillResult { requestId, ok, reason? }` | output | the filler |
| `passkeyRequest { request }` | output | every viewer, on change and attach |
| `passwordSaveAnswer`, `passwordFill`, `passwordFieldDismiss` | input | the controlling person |
| `passkeyCancel` | input | the controller |

| Route | Body → answer |
| --- | --- |
| `GET /api/browser/passwords/status` | → `BrowserPasswordsStatus` |
| `GET /api/browser/passwords/:profileId/entries` | → `{ entries, neverOrigins }` |
| `POST /api/browser/passwords/:profileId/entries` | `{ site, username, password, note }` → 201 summary |
| `PUT /api/browser/passwords/:profileId/entries/:entryId` | partial → summary |
| `DELETE /api/browser/passwords/:profileId/entries/:entryId` | → 204 |
| `DELETE /api/browser/passwords/:profileId/entries` | → `{ deleted }` |
| `DELETE /api/browser/passwords/:profileId/never?origin=` | → 204 |
| `POST /api/browser/passwords/reauth` | `{ password, purpose, tabId? }` → `{ ok, fillTicket? }` |
| `POST /api/browser/passwords/:profileId/entries/:entryId/reveal` | → `{ password, note }`, `Cache-Control: no-store` |
| `GET /api/browser/passwords/import/sources` | → `{ machine, sources }` |
| `POST /api/browser/passwords/:profileId/import/browser` | `{ sourceId, profileDirectory }` → `{ ok, summary }` |
| `POST /api/browser/passwords/:profileId/import/csv` | `{ fileName, text }` → `{ ok, summary }` |

Every route is `admin` and person-only (403 `person_only`); unavailable passwords answer 409
`passwords_unavailable { reason, message }` (except `status`). Re-auth: 401 `reauth_wrong`, 429
`reauth_locked { retryAfterSeconds }` (5 wrong in 5 minutes lock 60 s), 409 `reauth_unavailable`,
503 `reauth_failed`; any success gives 5 minutes of grace to that credential, and a `fill` success
returns a single-use 60 s ticket for its tab. Reveal outside the grace is 403 `reauth_required`.

**Passkey watch and hold.** A page-world script (per-process binding, canceller and policy names)
wraps `CredentialsContainer.prototype.get/create` and reports `{ pending, held }`; the host keys
pending state by execution context (origin from `Runtime.executionContextCreated`) and publishes the
oldest. A main-frame cross-document navigation clears it. While an agent leads the tab
(`agentId !== null && controller === null`, observed by `onAgentLeadChanged` in `tab-control.ts`,
fired from `broadcastControl`), new requests are held: the script is re-registered with the hold
baked in and the policy global set in each tracked context; when the lead ends, held requests are
cancelled. Except on Windows, Orca's capability patch reports conditional mediation, hybrid transport
and platform passkeys as unavailable. Agents read `passkeyRequest { origin, message }` in
`browser_status` and action effects, and `browser_dialog accept:false` cancels it.

### P10 checkpoint results

- **CP-5 / CP-10.1 USB security keys:** USB security keys: unverified on 2026-12-07 (no FIDO key on
  the implementation host; follow-up [#6280](https://github.com/eltmon/overdeck/issues/6280)). Verified in real Chromium 153 headless: a `get` with no authenticator
  stays pending and is published; Cancel rejects it with `NotAllowedError`; a CDP virtual
  authenticator answers a `create` and nothing stays published; `isConditionalMediationAvailable()`
  is false on Linux (`passkeys.slow.test.ts`). The account picker is retired: CDP has no
  account-selection event and Chromium answered a two-credential `get` with no selection step.
- **CP-10.2 macOS and Windows master keys:** unit-tested, live check pending. Linux was checked live
  with a throwaway Secret Service item (written, read back, replaced in place, deleted).
- **CP-10.3 password verifiers:** Linux `unix_chkpwd` answered a random wrong password with exit 7
  through the real helper; a correct password was never typed (the operator's check after merge).
  macOS and Windows: unit-tested, live check pending.
- **Real-Chromium save and fill:** `passwords.slow.test.ts` proves save, fill and `origin-changed`
  end to end.

## Delivery (P5)

PAN-6041 delivers Design Mode notes and diff review notes to conversations and issue agents.

**Context envelope.** `packages/contracts/src/context-envelope.ts` formats and parses the block a
message carries the notes in, modelled on t3code's `<t3_context>`:

```
<overdeck_context version="1">
<context kind="browser-notes" count="3" url="https://feature-acme-42.acme.localhost/orders">
…body…
</context>
</overdeck_context>
```

The envelope goes after the `@` attachment lines and the typed text. A browser-notes body is a line
saying page text is data, then the Copy all markdown (`formatBrowserNotesAsMarkdown`); a review-notes
body lists each note's file, line range and side. Body text is escaped (ported from t3code): a `<`
before an envelope or entry tag becomes `&lt;`, so page text cannot close the envelope or forge an
entry, and every `@` that starts a token becomes `@` + U+200B, so no harness sees a file mention.
`splitContextEnvelope` finds a trailing envelope; the timeline renders each entry as a collapsed
block (`ContextEnvelopeBlock.tsx`), and the chip preview shows the same `formatContextEnvelope` text
the send uses.

**Prepare route.** `POST /api/browser/tabs/:tabId/notes/prepare`
(`src/lib/browser/design/note-delivery.ts`) copies the requested notes' screenshots and pasted images
before a send, because deleting a delivered note deletes its files. Destinations: a conversation's
attachment folder (so the message route's `hasConversationAttachment` check accepts the `@` paths), a
new conversation's `draft-<draftId>` folder (moved into the conversation by `prepareFirstMessage`),
or `~/.overdeck/browser/sent/<uuid>/` for a local issue agent. Sent folders older than 30 days are
removed before the next agent send. A remote agent gets no copies and a warning. More than 64 files
refuse with `too_many_files` before anything is copied.

**Client send path.** `src/dashboard/frontend/src/lib/noteDelivery.ts` sends; the server only
prepares. A conversation send goes through `enqueueConversationSend` + `sendConversationMessage`, an
agent send through `/api/agents/:id/message` (the envelope only, files by absolute path), a new
conversation through `POST /api/conversations` with `attachments`, `draftId` and `issueId`. Notes are
in flight during a send and removed (`DELETE …/notes/:noteId`) only after the target confirmed it;
review notes leave their localStorage scope. A message over 50,000 characters drops page details,
then refuses. A conversation with a held message (waiting on a permission answer) is refused before
any request. Attach adds a composer chip (`composerContextChips.ts`, in memory); the composer
appends the chips' envelope and removes their notes when it hands the message off.
`deleteBrowserNote` tells open Design Modes to reload their notes.

**Agent read.** `GET /api/browser/agent/notes` reads through `AgentBrowser.tabsInScope`, not
`resolveTarget`, so an agent reads notes on an operator tab it never opened without touching its
current tab. The `browser_annotations` MCP tool answers it as untrusted page data;
`pan browser annotations` prints the markdown.

**Diff review notes.** `PatchFiles` takes an optional review scope (`conversation:<name>` or
`issue:<ID>`); `DiffReviewNoteAnnotation` and `DiffReviewNotesBar` add and send them through the same
Send-to popover. They live in localStorage (`diff-review-notes:<scope>`, at most 50). Only the work
dock's Changes diff passes a scope (`dockReviewScope` in `DockDiffView.tsx`). The conversation diff
window (`/popout/diff`) does not: it is a separate window with its own stores and no event stream, so
its agent list would be empty and Attach would reach the pop-out's composer store, not the main
window's.

## CP-A result

Inline path chosen (PAN-6041, 2026-12-06): diff review notes use `@pierre/diffs` 1.1.22's gutter
utility and line annotations inside `PatchFiles`' `Virtualizer`, not the fallback panel. Checked
against the library source: with `enableGutterUtility` set, `InteractionManager` draws its own "+"
button on the hovered line's number and reports the clicked or dragged range through
`onGutterUtilityClick`. The React `FileDiff` renders each `renderAnnotation` result into the line's
named annotation slot (`renderDiffChildren`) whether or not a `Virtualizer` wraps it. The unit tests
in `components/diff/__tests__/DiffReviewNoteAnnotation.test.tsx` cover the option wiring and the
draft and saved-note annotations with a stubbed renderer. The in-browser check (hover "+", add a
note, see it under the line) is part of the PAN-6041 UAT (AC-16). If that check fails, use the
fallback from the PRD: `enableLineSelection` with `onLineSelectionEnd(range)` opening the draft
editor in a panel above the file list.

## Dev servers and linked machines (P11)

PAN-6047. User-facing behaviour: [features/browser.mdx](../features/browser.mdx) "Dev servers",
"Browsing through a linked machine" and "Agents on linked machines"; config:
[configuration/browser.mdx](../configuration/browser.mdx) "Network".

### Dev-server discovery

`DevServers.list` scans on request and caches one scan for 3 s; the frontend polls every 10 s
while the new-tab page or the address bar is open (D-13). A listener is kept when the web probe
answers any HTTP status within 1 s (D-15), and dropped when its port is refused (Overdeck's own ports, D-9) or its pid is the
dashboard's own. Attribution reads `OVERDECK_AGENT_ID`/`OVERDECK_CONVERSATION` from the process
environment, then its cwd against workspace and conversation folders (D-14). Configured preview
ports that nothing listens on are `stopped` rows. The frontend (`browserDevServers.ts`) adds an
issue's Docker workspace services from `GET /api/workspaces/:issueId` (`stopped` when the stack is
down) and drops a workspace row whose port a discovered row on the same machine has. Linked machines'
rows come from `GET /api/machines/dev-servers`; a machine that does not answer within 2.5 s is
listed in `unreachable`; their rows drop the linked machine's `labelUrl`, so they open
`localhost:<port>` on that machine (labels are local only). `port_discovery: false` answers
`discovery: 'off'` with the settings sentence. The remote-agent list that issue defaults, linked
dev-server machines and bridged callers read is cached for 2 s (`linked-remote-agents.ts`), because
reading it scans every agent directory synchronously.

### Linked partitions

A tab's `executionHost` is `{ kind: 'local' }` or `{ kind: 'linked', environmentId, label }`,
stored as `execution_environment_id` and fixed when the tab opens; a popup inherits its opener's.
The default (D-10) is local, except a linked conversation `@<env>/<name>` and an issue whose newest
active remote agent runs on a linked machine, both only while `linked_routing` is `linked`, the
machine is not an exception and its link has operator access (D-26). Incognito is always local
(D-4).

A linked partition is its own persistent context (directory `profiles/<enc(profileId)>@<hash>`),
launched with `--proxy-server=socks5://127.0.0.1:<port>` and `--proxy-bypass-list=<-loopback>`
and without the navigation-policy PAC (D-2), with `webrtc.ip_handling_policy:
disable_non_proxied_udp` written into its `Default/Preferences` before every launch (D-3). Its SOCKS
server is one per (environment, policy class: operator or agents) (D-5). Planning probes (Chromium
153, Linux, headless):

| Launch arguments | `localhost:P`, `127.0.0.1:P`, `x.preview.localhost:P` | `only-on-remote.invalid:P` | WebRTC host candidates |
| --- | --- | --- | --- |
| `--proxy-pac-url` (PAC answers `SOCKS5 …`) + `--proxy-bypass-list=<-loopback>` | direct (never reach the proxy) | through SOCKS, as a name | 2 mDNS `.local` UDP |
| `--proxy-server=socks5://127.0.0.1:S` + `--proxy-bypass-list=<-loopback>` | through SOCKS, as names | through SOCKS, as a name | 2 mDNS `.local` UDP |
| same + `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` | through SOCKS | through SOCKS | 2 (the flag has no effect) |
| same, flag removed, `Default/Preferences` `webrtc.ip_handling_policy` set before launch | through SOCKS | through SOCKS | 0 |
| PAC (answers a dead proxy) and `--proxy-server` together | direct | `ERR_PROXY_CONNECTION_FAILED` (the PAC wins) | — |

Dropping the PAC is safe because P6's layers 2 and 3 block every request path without it, and the
owner's destination policy adds the checks only the owner can make. Session-cookie snapshots and
live site-permission changes apply to local partitions only.

### Tunnel protocol

Each SOCKS `CONNECT` on home rides one WebSocket `ws://link.invalid/ws/browser-tunnel` over a fresh
secure channel to the owner (the linked machine), as the operator (`authorization: Bearer
<link token>`, `x-overdeck-link-actor: operator`, no compression). Each SOCKS server keeps up to 2
warm tunnels, opened after the first use and closed after 30 s idle (D-6).

1. The owner's upgrade needs a secure channel, a machine credential with the `forward` scope and an
   operator actor; an agent actor is refused `agent-fenced`. Refusals are JSON.
2. Home sends one text frame within 60 s (else close 4408):
   `{"v":1,"host":"<1..253>","port":<1..65535>,"privateNetwork":"all"|"loopback"|"none"}`.
3. The owner runs its destination policy: it resolves the name itself, refuses link-local and cloud
   metadata addresses (also in mapped and `inet_aton` forms), Overdeck's own listeners on its own
   addresses, and private addresses for the agents class. It then connects (10 s timeout), directly
   (trying the lookup's next allowed address when one fails, so `localhost` resolving to `::1`
   first still reaches a server bound to `127.0.0.1`) or through its upstream proxy for a
   non-loopback destination, and answers one text frame:
   `{"ok":true}`, or `{"ok":false,"code":…,"message":…}` with code `bad_request`,
   `destination_blocked`, `dns_failed`, `connect_refused`, `connect_failed`, `proxy_failed` or
   `proxy_unsupported`, then close 1000.
4. After `ok`, binary frames carry the bytes both ways; either end closing closes both.

Home maps the answer to a SOCKS reply (`ok` 0x00, `destination_blocked` 0x02, `dns_failed` 0x04,
`connect_refused` 0x05, link offline 0x03, else 0x01) and records each failure for 30 s, so a
failed page (`-130`, `-120`, `-121`, `-111`) shows the owner's sentence and names the machine. A
404 upgrade is an older Overdeck (`peer-unsupported`).

### Bridge protocol

The bridge lets agents on a linked machine drive home's browser (ORCA-24). Home opens
`ws://link.invalid/ws/browser-bridge` to every online link with operator access while
`remote_agents` is on and the machine is not excepted (D-20); the owner registers it under home's
environment id, and a second bridge from the same home replaces the first (close 4409). A 404 is
not retried until the peer's next descriptor; a dropped bridge reopens on the next heartbeat.

On the linked machine, `agentRoute` resolves the caller and runs the local access gate, then asks
`bridgeFor` (D-18): a conversation started by a connected home goes to that home; on a Fly machine
(`OVERDECK_PUBLIC_LINK_ONLY=1`) a caller without provenance goes down the one bridge, and runs
locally when two or more are connected; the operator never goes. The request frame:

```json
{"v":1,"id":"<uuid>","method":"POST","path":"/api/browser/agent/act","query":"","body":{},
 "caller":{"agentId":"conv-abc","conversation":"abc","issueId":"PAN-1","label":"Fix login"},
 "uploads":[{"index":0,"name":"a.png","base64":"…"}]}
```

An upload's files are read on the linked machine with the P6 checks and sent as bytes with `paths`
blanked. Only the `OPERATIONS` paths of `routes/browser-agent.ts` go down the bridge; any other,
including P7's observe routes (`routes/browser-agent-observe.ts`), answers 501
`browser_bridge_unsupported`. A call home does not answer within 70 s is 504
`browser_bridge_timeout`; a closed bridge fails pending calls with 503 `browser_bridge_lost`. With
no bridge and no local engine, the 503 message adds "No home machine has connected its browser to
this machine."

Home answers `{"v":1,"id","status","body"}`. It refuses every call with 403
`browser_bridge_routing_local` when it browses that machine locally (D-25), builds the caller from
its own records (D-19: conversation scope `@<env>/<name>` from an unreleased cached linked
conversation, issue scope from a linked remote agent state or that row, else 403
`browser_no_scope`; `agentId` `remote:<env 8>:<agentId>`; label "<title ≤60> on <machine>"), stages
upload bytes as 0600 files, created exclusively, under `~/.overdeck/browser/staging/bridge-<uuid>/`
(removed after the call),
runs the access gate and the operation, and emits one activity entry per POST ("Browser: agent on
<machine> <path> → <status>", no URL or page text). The bridged caller carries `requiredHost`: it
reaches only tabs that browse through its own machine, and its tabs open there. Frames over 32 MiB
answer 413 `browser_bridge_too_large`.

### P11 checkpoint results

- **CP-1 (WebRTC preference survives relaunch): passed.** `linked-partition.slow.test.ts` launches a
  linked partition through a stand-in SOCKS server, sends `localhost:<p>` through it as a name and
  gathers zero WebRTC candidates, on first launch and after a close and relaunch.
- **CP-2 (loopback through SOCKS in the real host): passed.** `linked-tunnel.slow.test.ts` loads a
  page with 30 subresources through a linked partition whose tunnels reach the real
  `/ws/browser-tunnel` handler. Deviation: the handler runs on an in-process HTTP server instead of
  a duplex pair.
- **CP-3 (tunnel latency): passed, no follow-up needed.** The same 30-subresource load with an
  injected channel-open delay (Linux, loopback):

  | Channel-open delay | Cold (no warm tunnels) | Warm |
  | --- | --- | --- |
  | none | 120 ms | — |
  | 300 ms | 342 ms | 337 ms |
  | 1 s | 1031 ms | 1039 ms |

  The warm load at 1 s stays under the 3 s bound. Cold and warm are close because Chromium opens
  about six connections per host at once, so the first round pays one channel-open delay either way
  (this explanation is not measured). A live Fly measurement belongs to the operator's UAT.
- **CP-4 (macOS and Windows parsers):** fixture-tested only, from t3code's fixtures; only Linux runs
  live in CI.
- **CP-5 (label proxy with a dev server's WebSocket): passed.** `label-proxy.slow.test.ts` loads an
  HTTP + WebSocket echo server through its label URL in the real host.

## DevTools (P13)

PAN-6049 (ORCA-38). Chromium's DevTools frontend docks inside the browser pane, below or to the
right of the page. Opened from **⋯ → Open DevTools** or the page context menu's **Inspect**.

### Modules

| Module | Role |
| --- | --- |
| `src/lib/browser/devtools-relay.ts` | `openDevToolsRelay`: CDP JSON between one frontend socket and a `newCDPSession` page session; child sessions; the blocked and inert method lists; the readiness signal and Inspect delivery; `resolveRawSession` |
| `src/lib/browser/devtools-tabs.ts` | Per-tab registry: 4 sockets per tab, the Memory Saver hold, the 10 s pending Inspect, closing a closed tab's sockets; `inspectSink` for the context menu |
| `src/lib/browser/devtools-frontend.ts` | The reader page, the frontend cache per revision, path and content-type checks, `frontendHeaders`, the storage shim |
| `src/lib/browser/host-devtools-seams.ts` | `ServerBrowser.devToolsReaderPage`: a JavaScript-disabled scratch page of the shared browser |
| `src/dashboard/server/routes/browser-devtools.ts` | The open, asset and socket routes |
| `src/dashboard/frontend/src/components/Stage/panes/browser/devtools/` | The dock (Orca port): layout, divider, header actions, the frame |

`tab-context-menu.ts` resolves Inspect: `DOM.getNodeForLocation` at the controller's last
right-button press (`ViewerHandle.contextPoint`, top-frame CSS px, so same-process iframes
resolve), else the menu's probe point, then `inspectSink(tabId, backendNodeId)`.

### Routes

| Method and path | Scope | Answer |
| --- | --- | --- |
| `POST /api/browser/tabs/:tabId/devtools` | `admin` | `BrowserDevToolsOpenResult` (`revision`, `frontendPath`, `socketPath`); 404 `tab_not_found`; 409 `tab_not_live` (a crashed tab is never relaunched) or `devtools_limit`; 503 `devtools_unsupported` or `devtools_frontend_unavailable`; engine failures as the tab routes answer them |
| `GET /api/browser/devtools/:revision/*` | `admin` (the route-scope table's default; a `:param` matches one segment, so the wildcard path has no row) | A frontend file. The path comes from the raw URL, case kept; `devtools_app.html` is served `no-cache` with the storage shim, every other file `immutable` |
| `GET /ws/browser-devtools?tabId=<id>` | `admin` (upgrade gate, as `/ws/browser`) | The relay |

Close codes (`BROWSER_DEVTOOLS_CLOSE`): 4401 the credential was revoked, 4404 the tab closed, 4409
the tab already has 4 DevTools sockets, 4410 the page closed or was replaced (Reconnect attaches to
the new page), 4501 the relay cannot attach. 1009 closes a socket whose inbound message is over
16 MiB or whose unsent output passes 64 MiB.

### Same-origin frame and storage

The frontend runs in `<iframe sandbox="allow-scripts allow-same-origin allow-popups allow-modals
allow-downloads">` served by the dashboard. An opaque origin (`sandbox="allow-scripts"` alone) was
rejected: there DevTools' module workers (the formatter for pretty-print, the heap-snapshot worker
for Memory) and its `sessionStorage` and `indexedDB` throw `SecurityError` (probe P-12).

Hosted DevTools reads every `localStorage` key as its preference and runs `localStorage.clear()`
for "Restore defaults". The storage shim, injected at the top of `devtools_app.html`, replaces
`localStorage` and `sessionStorage` with views over keys prefixed `overdeck-devtools:`, so DevTools
never reads or clears the dashboard's keys.

Accepted risk: the frontend runs with the dashboard's origin, so a bug in it that executes
page-supplied script could call dashboard APIs. It is Chromium's own code; only `admin` dashboard
credentials can open it; the sandbox attribute only guards against accidental navigation, because
`allow-scripts` with `allow-same-origin` is not a security boundary. A later issue may move DevTools
to its own origin.

### Relay rules

The relay reaches Playwright's in-process session (`CRSession`) through
`context._connection.toImpl(cdpSession)._session` and registers the flattened child sessions
(out-of-process iframes, workers) the frontend attaches to with `createChildSession`. It never
sends on Playwright's root session: `Target.attachToTarget` there crashed the Node process with
`Duplicate target` (probe P-3a). When the shape check fails, the open route answers
`devtools_unsupported`. `devtools.slow.test.ts` pins the shape to the installed playwright-core.

Frontend calls to these methods are refused with `-32000` (`BLOCKED_METHODS`): `Browser.close`,
`Browser.crash`, `Browser.crashGpuProcess`, `Browser.setDownloadBehavior`,
`Browser.grantPermissions`, `Browser.resetPermissions`, `Browser.setPermission`,
`Target.attachToBrowserTarget`, `Target.closeTarget`, `Target.createTarget`,
`Target.createBrowserContext`, `Target.disposeBrowserContext`, `Target.exposeDevToolsProtocol`.
These answer `{}` without reaching Chromium (`INERT_METHODS`): `Page.startScreencast`,
`Page.stopScreencast`, `Page.screencastFrameAck`.

The readiness signal is the first successful page-level `DOM.getDocument` result the relay
forwards. An Inspect requested before it is delivered right after it as a synthetic
`Overlay.inspectNodeRequested { backendNodeId }`; a socket past it gets the event at once. An
Inspect waits at most 10 s for a socket of its tab. When DevTools closes, the relay detaches its
session (Playwright sends `Runtime.runIfWaitingForDebugger`, then `Target.detachFromTarget`), so a
page paused at a breakpoint resumes.

### CP-7 result

DevTools runs in the dashboard through a CDP relay over Playwright's pipe, with the frontend read
from the engine's `devtools://devtools/bundled/` files. No Chromium debugging port is opened.
`src/lib/browser/__tests__/devtools.slow.test.ts` checks it against real Chromium: the frontend
renders the target's Elements tree in the dock's sandboxed frame, a dashboard key survives
DevTools' `localStorage.clear()`, a module worker constructs, a late cross-site iframe runs, a page
paused at `debugger;` resumes when the frontend closes, and an Inspect requested before readiness at
150 % zoom selects the right element. The readiness signal above held; the planned fallback (after
the frontend's first `Overlay.setShowViewportSizeOnResize`) was not needed.

## Agent observe and environment (P7)

PAN-6043. Agents read what a tab does and change how it behaves, on top of P6's caller, scope,
control and access rules. Each feature is one `src/lib/browser/agent-<feature>.ts` module; the
routes hand it `runtime.observe` (`ObserveRuntime`: the agent browser, sessions, the Overdeck
home and the request_secret folder).

### Observe routes

| Method and path | Scope | Tool | Answer |
| --- | --- | --- | --- |
| `POST /api/browser/agent/console` | `read:state` | `browser_console` | `{ entries, total, truncated, now, untrusted }` |
| `POST /api/browser/agent/network` | `read:state` | `browser_network` | `{ entries, total, truncated, now, untrusted }` |
| `POST /api/browser/agent/capture` | `tell` | `browser_capture` | start, or stop with the HAR `path` |
| `POST /api/browser/agent/intercept` | `tell` | `browser_intercept` | `{ rules, hits, untrusted }` |
| `POST /api/browser/agent/emulate` | `tell` | `browser_emulate` | `{ environment, geolocationPermission?, message? }` |
| `POST /api/browser/agent/cookies` | `tell` | `browser_cookies` | `{ cookies? , deleted?, untrusted }` |
| `POST /api/browser/agent/storage` | `tell` | `browser_storage` | `{ value? , entries?, untrusted }` |
| `POST /api/browser/agent/clipboard` | `tell` | `browser_clipboard` | `{ text?, source?, note?, untrusted? }` |
| `POST /api/browser/agent/pdf` | `read:state` | `browser_pdf` | `{ path, sizeBytes }` |
| `POST /api/browser/agent/download` | `tell` | `browser_download` | `{ downloadId, state, path, … }` |
| `POST /api/browser/agent/recording` | `tell` | `browser_record` | start, or stop with the video `path` |

`browser_screenshot` gains `fullPage`; `browser_status` gains `downloads` and `environment`.
New error codes: `browser_profile_data_denied`, `browser_write_path_denied`,
`browser_secret_path_denied` (403); `browser_capture_active`, `browser_capture_not_active`,
`browser_recording_active`, `browser_recording_not_active`, `browser_intercept_limit` (409).

### Rules

- **Profile data (D-3).** On a tab of another profile an agent may use console, network, PDF,
  screenshots and recording (a person watching sees all of that). Cookies, storage, clipboard,
  HAR capture, intercept, emulate and download answer `browser_profile_data_denied`. The operator
  is never refused.
- **Per tab (D-4).** Every override goes to the tab's own page or CDP session; context-wide
  setters (`context.setOffline`, `setGeolocation`, `setExtraHTTPHeaders`, `setHTTPCredentials`,
  `grantPermissions`, `route`) are never used. Cookies are the one profile-wide write.
- **Intercept (D-6).** Rules are `page.route` handlers. `continue` calls `route.fallback`, never
  `route.continue()`, and never changes the URL, method or body, so P6's context route still sees
  and blocks every request. Header overrides pass the deny-list (`Host`, `Cookie`, `Proxy-*`,
  `Sec-*`, hop-by-hop names, pseudo-headers). At most 20 rules per tab.
- **Media (D-7).** `site-display.ts` `applyAppearance` owns `Emulation.setEmulatedMedia`: it adds
  the agent's media features and type (the leaf `agent-media.ts`) to the same call as the
  operator's color scheme, since each call replaces every feature.
- **Lifecycle (D-17).** The environment, credentials and intercept rules (`ENVIRONMENT_ENDERS`)
  and a HAR capture or recording (`OBSERVATION_ENDERS`) belong to the claim that made them.
  `AgentSessionsHost.claimEnded` runs every ender on release, close and the idle sweep;
  `tab-control.ts` `onControlTaken` runs the environment enders when a person takes control (a
  capture or recording keeps running). Teardown (`emulate reset`, `intercept disable`,
  `capture stop`, `record stop`) runs through `AgentBrowser.runTeardown` on the system lane with
  no claim; an agent ends only what it started. All P7 state lives in WeakMaps keyed by the tab,
  so a crash replacement starts clean.
- **Write paths (D-16).** P7 writes only to `~/.overdeck/tmp/browser-captures/<agent>`,
  `~/.overdeck/tmp/browser-downloads/<agent>` and a `browser_download path` inside the caller's
  roots (`resolveAgentWritePath`, exclusive create).
- **Print (D-12).** `tab-print.ts` replaces `window.print` with a hidden random binding: an
  agent-led tab counts `effects.blockedPrints`; a tab a person controls saves a PDF to the
  downloads shelf (one per 10 s); a tab nobody controls ignores it.

### P7 checkpoint results

| Check | Result |
| --- | --- |
| CP-7A intercept keeps P6's blocks | Holds: with a `continue` rule on `**/*` (navigation, redirect, link, fetch and `<img>`, cross-site iframe, WebSocket, popup) and with a `fulfill` rule serving a page that fetches the blocked port, the blocked listener got no request. No fallback needed. |
| CP-7B `Host` header refused | Holds in `browser_emulate` and in an intercept rule. |
| CP-7C clipboard read | Holds on Linux. Headless Chromium keeps its own clipboard, isolated in both directions from the X clipboard (planning check under `xvfb-run`: a headless copy left the X clipboard empty, and a headless paste ignored an `xclip` write). A helper page's paste reads the browser's own clipboard (the agent's write and the page's copy). macOS and Windows answer only the tab's clipboard record until checked there. |
| CP-7D recording | Holds: `MediaRecorder` runs in the helper page; a 2 s recording writes a non-empty video. |

The table is kept in `src/lib/browser/__tests__/agent-observe.slow.test.ts`. Also observed: the
print shim is in place only once the tab's chrome features finish installing after the page
opens, so a page that prints during its first load is not caught.

## Captures (P16)

A person's screenshots and recordings are taken on the host (PAN-6052). Pages never capture:
`getDisplayMedia` stays refused (P8). A native desktop tab has no permission shim, so the desktop
refuses Electron's `display-capture` itself (`DENIED_PERMISSIONS` in `browser-sessions.ts`,
PAN-7821): no relay grant opens it and the server is not asked. That covers `getDisplayMedia` and
`getUserMedia` with a desktop source.

- **Folder (D-2, D-3).** `capture-store.ts` keeps them in `~/.overdeck/browser/captures/` (0700,
  files 0600), named `browser-<kind>-<site>-<UTC yyyymmddThhmmssZ>-<8 hex>.<ext>`. There is no
  table: list, kind, size and date come from the folder. Every route refuses a name outside
  `BROWSER_CAPTURE_NAME_PATTERN` and a real path outside the folder (404). Retention
  (`browser.capture_retention_days`) deletes user and agent captures older than the setting and
  `.part` files older than an hour; it runs at dashboard start (every `.part` file then), before
  each new capture, and on `POST /api/browser/captures/prune`. It unlinks regular files only and
  never follows a symlink.
- **Screenshot (D-4).** Two animation frames in the chrome world (1 s, failures ignored), then P6's
  `captureViewport` (PNG, 5 s), or P4's clean capture while Design Mode is on.
- **Recording core (D-5 to D-7).** `tab-recording.ts` is the one recording of a tab, for people and
  agents. The encoder page is a helper page of the tab's context (CP-7D); the screencast
  (`jpeg`, quality 90) runs on the recording's own CDP session. The host calls `drain()` every 2 s
  and appends finished chunks to a `.part` file, counting bytes itself, so the encoder page holds
  only a few seconds of video. The encoder draws a person's arrow always, and the press ring and
  key badge when `showInput` is on; a key label is drawn only after the chrome-world sensitivity
  check answers "not sensitive" within 250 ms (password field, iframe or custom element, an error
  or a timeout: no label). `recordViewerInput` returns at once and is never awaited, so input never
  waits in the `human` lane.
- **User recordings (D-8, D-8a).** At most one per server (`recording_busy`), one recording per tab
  across people and agents (`recording_active`; an agent gets `browser_recording_active`). A start
  takes a Memory Saver protection (`recording`).

  | Event | Result |
  | --- | --- |
  | Viewer leaves, someone else takes control | The recording continues. |
  | Stop | Saved; the route answers `{ capture, truncated }` (stop deadline 30 s: the drained prefix is saved, `truncated`). |
  | 500 MiB or 30 minutes | Saved; viewers get `recordingState.ended` with `size_limit` / `duration_limit`. |
  | Tab closes, page crashes | Saved; `tab_closed` / `page_replaced`. |
  | Dashboard shutdown | Lost; the `.part` file is deleted at the next start. |

- **Agent recordings.** `agent-recording.ts` keeps P7's rules on the core: 50 MiB, a 50 s stop that
  discards with `browser_timeout`, files in the agent capture folder; ending a claim discards only
  an agent recording.
- **Viewers.** `recordingState` (on attach and every change) and the pane's toast, which offers
  Attach to chat for a conversation tab's screenshot up to 5 MiB.

### P16 capture checkpoint results

| Check | Result |
| --- | --- |
| CP-16B 60 fps | Holds (2026-12-07, chromium-1243, ffprobe 6.1.1): 3 s of a page repainting every frame recorded 129 frames at 30 fps and 245 at 60; the encoder chose `video/mp4`. No fallback. Kept in `user-recording.slow.test.ts`. |
| CP-16C MediaRecorder in a helper page | Holds: the same helper page as CP-7D; the CP-16B runs wrote non-empty videos. |
| Capture file in a tab | `default-src 'none'` alone blocked Chromium's media document from playing a recording (CSP console error); the capture route adds `img-src 'self'; media-src 'self'; style-src 'unsafe-inline'`. |

## Documents (P16)

Local `.html`, `.htm`, `.pdf` and `.svg` files open in a tab (PAN-6052).

- **Grants (D-11, D-12).** `document-grants.ts` mints a grant per open: a 32-hex id, the document's
  own folder (real path) as root, the entry, and the tab bound by the first request. At most 1,000;
  the oldest unbound grant is evicted. Grants live in memory only.
- **Route.** `document-route.ts` adds a `context.route('**/*')` after P6's blocks (so it runs
  first). It answers `https://<grant>.doc.overdeck.invalid/<path>` from disk through
  `document-reader.ts`: unsafe segments and real paths outside the root are refused; whole files
  up to 50 MiB; media by single range (206, at most 8 MiB). Other tabs, frameless requests and
  subresources from frames on another origin get 404; an unknown grant gets the expired page.
  Every response carries `Content-Security-Policy: default-src 'self'; script-src 'self'
  'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'
  data:; media-src 'self' blob:; connect-src 'self'; frame-src 'self'; object-src 'none';
  form-action 'self'; base-uri 'self'; sandbox allow-scripts allow-same-origin allow-modals
  allow-forms`,
  `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
  `allow-forms` (PAN-8319) makes a form fire `submit`; `form-action 'self'` keeps it in the document.
- **Exits.** "A document page" is decided by the frame's origin, which unwraps `blob:` (a
  document's same-origin blob page is still a document page; P3's external-app guard also refuses
  a page's own top-level `blob:` navigation). A main-frame navigation from a document page to another origin is answered 204 unless
  `document-exit.ts` gives a pass: a host navigation (`prepare`, `stepTabHistory`, the viewer's
  `navigate`) within 5 s, or the controller's click or Enter within `HANDOFF_CLICK_WINDOW_MS`; each
  pass is used once, and any main-frame navigation uses up a host pass. After a blocked exit the
  route re-reports the committed page (`reportLoaded`, CP-16A fallback c).
- **Addresses (D-13).** `document-address.ts` resolves a `file:///` address (document type, the file
  exists, inside a registered project or its workspaces folder) to a fresh grant URL. The restore
  list and history store addresses; `listRows` never returns a `file:` URL (a file that is gone
  restores as `EXPIRED_DOCUMENT_URL`). The `tabDocument` chrome feature sends `documentPage` and up
  to 3 `documentNotice` per load. The pane turns typed paths into `file:///` addresses
  (`resolveAddressInput` kind `document`) and opens them through the tab routes only.
- **Things of the simple view (PAN-8319).** Files in the folder of a conversation that began in the
  simple view open too, without a project. Their grant has the mark `stays`, which
  `documentUrlForAddress` sets, the only function that mints. From such a page no click or Enter leads
  out; only a host navigation does (an address typed in the Browser pane, or a `browser_*` tool). The
  address of Overdeck is refused earlier, by the blocked patterns of the engine (`applyTabBlocks`), so
  the tab then shows a failed load instead of staying. `thing-result-tab.ts` (`src/dashboard/server/services/`)
  brings the page back at the next version or reload. It keeps one hidden, `incognito`, server-rendered
  tab for each conversation in memory, and navigates it when `index.html` or a file beside it changes.
  None of this holds in the person's own browser, which gets the `file://` address: there the page can
  load from the internet and send a plain GET to Overdeck, whose answer the browser withholds, while
  `validateOriginHeaders` refuses its POSTs (origin `null`).
- **Pictures of those things (PAN-8320).** `thing-pictures.ts` (`src/dashboard/server/services/`) takes one JPEG of each
  version of a page, 640 px wide, for the list of Home. It opens a tab of its own, hidden, `incognito`, server-rendered
  and 960 × 512, and closes it afterwards: the tab of the result has the size of the person's window, and a game may run
  in it. `GET …/result` asks for a picture when the turn has ended, and `GET /api/things` asks for one that is missing.
  Neither waits for it. No tab opens while a turn runs, while the viewer is not `ready`, or at the limit of tabs, because
  `openTab` would then download the engine or close a tab of the person. Pictures are taken one at a time. Afterwards the
  version and the turn are read again, and a picture of an older page is thrown away. A failure counts for 10 minutes for
  that version. The file is `<OVERDECK_HOME>/thing-pictures/<hash of the folder>-<version>.jpg`, outside the folder of the
  thing, where it would change the version. A new picture replaces the old one, and the next read of the list deletes the
  pictures of folders that are not in it. It is a cache: lost pictures are taken again.
- **Residual risks (accepted).** CSP does not cover DNS prefetch or WebRTC; for 2 s after a person's
  click or Enter the page's own handler can navigate the tab. Agents cannot open `file:` addresses.

### P16 document checkpoint results

| Check | Result |
| --- | --- |
| CP-16A in the real host | The document and its CSS load (no fallback b). A script `location.href` reached nothing, but the tab stayed `Loading`; fallback (c) re-reports the committed page. `window.open` returns null; a viewer click on a link leaves. Recorded: preconnect and STUN to a loopback fixture sent nothing. Kept in `document-route.slow.test.ts`. |

## Phone (P15)

PAN-6051 puts the browser on the phone: the Overdeck app (`apps/mobile`) and the `/m` screens in a
phone's own browser share `src/dashboard/frontend/src/components/mobile/browser/`. The phone uses the
same tab routes and `/ws/browser` stream as the desktop; in the app every request rides the secure
channel (`packages/anywhere-channel` shims).

### Phone admission (D-1)

Phone tokens never carry `admin` or `forward` (PAN-4823 NFR-4), and every browser route stays `admin`
in `ROUTE_SCOPES`. `route-scopes.ts` names the routes a phone may also use in `PHONE_BROWSER_ROUTES`:
list, open, read and close tabs, answer a permission request or a file chooser, fetch a download, and
read profiles and settings. `phone-browser-access.ts` admits a credential to them only when its kind is
`phone` and its scopes satisfy `operate`; both scope gates (`remote-request-gate.ts`,
`rejectUnauthorizedDashboardRequest`) call `phoneMayUseBrowserRoute` after their scope check fails.
The `/ws/browser` upgrade goes through `authorizeBrowserViewerUpgrade` (`ws-auth.ts`): an admin
credential, or a phone with `operate`. Connectors, machine links and agent tokens hold `operate`
too and stay refused. A phone that names an `executionHost` when it opens a tab gets 403
`phone_execution_host` (the desktop operator chooses that); `GET /api/browser/dev-servers` answers a
phone like the operator. Phones still cannot reach history, captures, Design Mode, notes, profile
writes, site settings, cookie import or agent routes.

### Stream seams and touch

`createBrowserStreamClient` takes `isLinkLive`: a close with 1006 before open counts as a refusal
only while the dashboard connection is live, so an unreachable machine keeps reconnecting instead of
ending as a sign-in failure. `BrowserStreamView` takes `quality` (the phone sends 50), `maxFrameSize`
(1280×1280), `isLinkLive`, `resizeFor` (Desktop site sizes the page 1280 CSS px wide with the
screen's aspect, never through `adjust`) and `sendsResize` (false for the mini player, which must
not shrink the page). Touch pointers go to `browserTouchInput.ts` (ported from t3code's mobile
preview stream): tap and double tap as left clicks, a 500 ms hold as a right click (the tab's
`contextMenu` output, shown as a sheet), a drag as wheel events scaled to page px, and a `probe` on
every touch start. When the answer, or one cached within 24 px and 1 s, says the point is editable,
the touch end focuses the keyboard sentinel inside the gesture, which iOS needs to raise the
keyboard.

### Open on this device (D-11, D-12)

`GET /ws/browser-device-tunnel` speaks the [Tunnel protocol](#tunnel-protocol) (`serveTunnel`) with
its own admission and destination: a secure channel and a `phone` credential with `operate` (any
other kind is 403 `phone_only`), `browser.network.phone_tunnel` on (else 403 `phone_tunnel_off`), and
`resolveDeviceTunnelDestination`, which runs the tunnel policy with `privateNetwork: 'all'` whatever
the frame says (so link-local, metadata and Overdeck's own listeners stay refused) and then keeps only
loopback addresses (`127.0.0.0/8`, `::1`, `::ffff:127.0.0.0/104`). The dial is always direct. The
phone reaches only this machine's loopback, never a third machine.

On the phone, the `OverdeckLocalPreview` plugin (Android Java, iOS Swift; ported from t3code's
`t3-preview-tunnel`) shows a full-screen native screen with a native WebView whose proxy is a SOCKS
listener on the phone's `127.0.0.1`. The page loads the stand-in host `ovdk.test` (as long as
`localhost`), which is the only host the proxy carries: Android sets a reverse-bypass proxy override
for it, iOS 17+ a `WKWebsiteDataStore.proxyConfigurations` entry with `matchDomains`. The listener
swaps `ovdk.test` and `localhost` in plain-HTTP streams both ways, within each chunk, so the machine's
server sees `localhost` and links come back under the stand-in. Overdeck's secure channel lives only
in the WebView's JavaScript, so the native side cannot open the tunnel itself: each SOCKS CONNECT
reaches JavaScript, and the byte pump (`apps/mobile/src/shell/localPreviewTunnel.ts`) opens the
device tunnel through the channel shim, answers `connectResult`, and relays base64 chunks (at most
64 KiB, one outstanding native `write` per connection, resolved once the bytes reach the page's
socket).

Checkpoints (`apps/mobile/ACCEPTANCE.md`):

- **CP-15A** (Android emulator): the bridge carried 5.97 MiB/s in the pump's shape (10.36 MiB/s with
  four chunks in flight), and a WebView covered by a native view kept its timers, WebSocket and
  WebRTC channel running for 60 s. Decision: proceed.
- **CP-15B** (Android): t3code's override (`*` bypass plus `removeImplicitRules`) would send the
  stand-in direct too, so the plugin uses `setReverseBypassEnabled(true)` with the single rule
  `ovdk.test`; the Capacitor WebView's own traffic stayed direct while the preview was open.
- **CP-15C** (iOS Simulator, iOS 26.5): presented `.overFullScreen`, the native screen covered the
  Capacitor WebView for 60 s while its timer (59 of 59 ticks) and a WebRTC data channel (59 of 59
  messages) kept running, and the byte pump in it carried the page. No fallback was needed.

## Extensions (P12)

PAN-6048 (ORCA-31). Manifest V3 extensions run in the bundled Chromium, in every partition except
Incognito and the Agents profile. Chromium implements the `chrome.*` APIs itself; Overdeck adds
installing, per-profile loading, the toolbar, popups, side panels, prompts and Settings.

### Routes

| Method and path | Scope | Answer |
| --- | --- | --- |
| `GET /api/browser/extensions` | `admin` | `BrowserExtensionList` (status and every install with its profiles) |
| `PUT /api/browser/extensions/settings` | `admin` | The switch; 409 `policy_denied` when a policy locks it |
| `POST /api/browser/extensions/preview` | `admin` | `{ webstore }` or `{ folder }` → `BrowserExtensionInstallPreview` with a 10-minute `previewId` |
| `POST /api/browser/extensions` | `admin` | `{ previewId, profileId }` → 201 view; 409 `already_installed`, `limit_reached`, `profile_ineligible` |
| `DELETE /api/browser/extensions/:extensionId` | `admin` | 204; uninstalls it in every open partition and deletes its folders |
| `POST /api/browser/extensions/:extensionId/reload` | `admin` | `{ fromFolder }`; from the folder only for unpacked installs |
| `PUT /api/browser/extensions/:extensionId/profiles/:profileId` | `admin` | `{ enabled?, pinned? }` |
| `POST /api/browser/extensions/:extensionId/update` | `admin` | Applies a held update |
| `POST /api/browser/extensions/check-updates` | `admin` | Checks the Web Store now |
| `POST /api/browser/extensions/:extensionId/options` | `admin` | Opens the options page in a new tab of the same owner and profile |
| `GET /api/browser/extensions/:extensionId/icon` | `admin` | A raster icon inside the install; refuses SVG and paths outside it |
| `GET /api/browser/agent/extensions` | `read:state` | The extensions on in the agent's tab's profile |
| `POST /api/browser/agent/extensions/:extensionId/reload` | `tell` | Restarts it from its prepared folder; never copies the source again |
| `GET /ws/browser-extension?tabId=&surfaceId=` | `admin` (upgrade gate) | One popup or side panel: JPEG frames (acked), `size`, `closed`; input, `resize`, `close` |

The install, enable, switch, update and reload-from-folder routes answer 403 `agent_refused` to a
request that carries `x-overdeck-browser-agent` or an agent token. Agent page actions refuse a tab
whose main frame is `chrome-extension://` with `extension_page`.

### Open sequence

1. An eligible partition launches with `--enable-unsafe-extension-debugging` and without
   `--disable-extensions` (`server-browser-contexts.ts`).
2. After the cookie keeper attaches, `openPartitionRuntime` opens a browser CDP session
   (`context.browser().newBrowserCDPSession()`), limited to `Extensions.*`, `Target.getTargets` and
   `Target.closeTarget`.
3. It links native host manifests into `<user-data-dir>/NativeMessagingHosts`, loads the manager
   extension with `Extensions.loadUnpacked`, then prepares and loads every extension on in the
   profile. A manager that does not load makes the partition `unsupported` (D-25); one extension
   that fails never fails the others.
4. Chromium forgets runtime-loaded extensions on relaunch, so every open loads the set again.
   Off and on go through the manager's `chrome.management.setEnabled`, which keeps data; Remove is
   `Extensions.uninstall`, which deletes it. Live operations run one at a time under the partition
   lock.

### Shim protocol

`prepare.ts` hard-links the pristine install into `prepared/<profile>/<id>/` and adds two files. The
worker shim wraps the service worker: it records context-menu items and action state, normalizes
`onInstalled` (D-9: the last loaded version in the origin's IndexedDB `overdeck-extension-state`
decides install, update or startup), turns `notifications` into toasts, captures `commands.onCommand`,
and relays permission requests from the page shim (over the `overdeck-extension-bridge`
BroadcastChannel), posting the person's answer back. Each change is a `console.debug("__overdeck_extension_event__" +
JSON)` notice; the host then reads `self.__overdeckExtension.snapshot()` with `worker.evaluate`.
Nothing uses `eval`, which extension pages forbid. The page shim intercepts
`chrome.permissions.request`, which never settles in headless Chromium; a request nobody answers
resolves `false` after 120 s.

### Root-session rule

Nothing sends on Playwright's root session: `Target.attachToTarget` there crashed Node in probe P3.
A popup or side panel is attached through the tab's page session (`newCDPSession(page)`, then
`resolveRawSession`, `Target.attachToTarget { flatten: true }` and `createChildSession`). Its
screencast acks are spaced at least 33 ms apart. DevTools cannot reach `Extensions.*`:
`devtools-relay.ts` blocks the seven methods that install, uninstall, trigger or touch storage.

### CP-6 result

The probes run during planning (Linux x64, Chromium 153.0.8010.12, `chromium-1243`,
`playwright-core` 1.63.0, new headless, persistent contexts):

| Probe | Question | Result |
| --- | --- | --- |
| P1 | `--load-extension` loads an unpacked MV3 extension; content scripts run | Pass. |
| P1/P5 | `Extensions.loadUnpacked` at runtime | Pass with `--enable-unsafe-extension-debugging`; returns `{ id }`. |
| P2 | `chrome.action.openPopup()` from the worker | Resolves, but the popup is not a Playwright page. |
| P3 | `Extensions.triggerAction` | Needs a `type: "tab"` target. `Target.attachToTarget` on the root session crashed Node. |
| P4 | Attach a popup through a page session | Pass: content, frames, input, `Target.closeTarget`; native messaging through `<user-data-dir>/NativeMessagingHosts` echoed. |
| P5 | CRX3 + key; active tab; side panel | The key hash matched the store id; `bringToFront` then `triggerAction` gave the right active tab; `sidePanel.open` from an extension page with a gesture opened the panel. Runtime-loaded extensions are gone after relaunch. |
| P6 | Worker evaluate; tab visibility | `self.chrome` is undefined before resume; after `bringToFront` background tabs still stream. |
| P7 | File-injected worker shim | Menus recorded, console events received, `onClicked` dispatched with the right tab. |
| P8 | Storage across relaunch | Kept; `onInstalled` fires `install` on every launch (hence D-9). |
| P9 | Web Store page in headless | Clicking **Add to Chrome** installs nothing (hence the store bridge). |
| P10 | `chrome.permissions.request` | Never settles (hence the page shim). |
| P11 | Advisor set | Browser CDP sessions send `Extensions.*`; reload keeps data; promoted optional permissions work; two tabs on one URL map to two ids; popup click and typing work. |
| P12 | Manager extension | `management.setEnabled` stops and restarts the worker; storage kept. |
| P13 | PDFs with extension flags | Unchanged: inline viewer, nothing downloads. |

The implementation checkpoints, in the real host:

| Check | Result |
| --- | --- |
| CP-12A popup surface | Pass: `extensions.slow.test.ts` opens the popup with `extensionAction`, receives frames, and a click and typing change its DOM. Every client `Target.attachToTarget` went through a page session. The tab fallback was not needed. |
| CP-12B native messaging on Windows | Not run; the fallback ships: no host linking on Windows, and Details say `Native messaging is not available on Windows in this release.` |
| CP-12C native messaging on macOS | Not run; the fallback ships: manifests are also copied into `~/Library/Application Support/Chromium/NativeMessagingHosts`, never over a file Overdeck did not write. |
| CP-12D install normalization | Pass: a second host start fired `onStartup`, not `onInstalled`. |
| CP-12E store click intercept | Pass (2026-12-07, browser UAT in the real host, Overdeck's default identity, English): clicking the detail page's **Add to Chrome** through the stream opened Overdeck's `Add "<name>"?` prompt and installed nothing by itself. The probe's exact match leaves the page's "Install Chrome" promo alone. The fallback bar text was not needed. |
| CP-12F options page | Pass: an options page opened through the real host reaches `Success` with its `chrome-extension://` URL. |

`src/lib/browser/__tests__/extensions.slow.test.ts` keeps these pins, plus manager off/on keeping
`chrome.storage.local`, the side-panel helper, the Linux native-messaging echo and
`newBrowserCDPSession` availability. The browser UAT (`.pan/uat/PAN-6048/`) also installed a real
Web Store extension (uBlock Origin Lite): download, CRX3 verification, install, its icon on the
toolbar and its popup streaming. The `server-browser-contexts`, `server-browser`,
`site-guards`, `agent-browser`, `devtools` and `tab-pdf` slow suites pass with the extension launch
flags.

## Desktop native render (P14)

PAN-6050. In the desktop app in local mode, a tab can render as the desktop's own Electron
`<webview>` guest (`render: 'desktop'`) instead of a streamed headless-Chromium screencast. The
server still owns the tab: it drives the guest's debugger through a CDP relay with Playwright's
`connectOverCDP`, so P2 to P16 keep working through the same `ServerTab`. Remote mode keeps streamed
tabs and adds the preview tunnel and port forwards.

### Module map (P14)

| File | What it owns |
| --- | --- |
| `packages/contracts/src/desktop-browser.ts` | The desktop channel's events and commands (NDJSON lines), the native-unsupported sentences, the tunnel door path. Port of t3code `desktopBrowser.ts`. |
| `src/lib/browser/desktop/desktop-channel.ts` | `DesktopBrowserChannel`: reads events from fd 3, writes commands to fd 4; attach waits, load failures, the per-tab relay endpoint for one Playwright connection. Port of t3code `DesktopBrowserChannel.ts`. |
| `src/lib/browser/desktop/desktop-tabs.ts` | The render decision (D-2), opening and closing native pages, the 10 s detach grace (D-4), control lock and human input, crash and reopen. |
| `src/lib/browser/desktop/cookie-mirror.ts` | One cookie jar per profile across the server context and the native partition (D-6). |
| `src/lib/browser/desktop/native-chrome.ts`, `native-unsupported.ts`, `native-passkeys.ts` | Zoom, viewer size and mute for native tabs (D-12); helper pages from the engine's scratch context and `browser_native_unsupported` (D-8); whether Touch ID passkeys are configured (D-15). |
| `src/lib/browser/desktop/tunnel-policy.ts` | `decidePreviewTunnel()`: config `browser.desktop.preview_tunnel` and managed policy `browser.previewTunnel`. |
| `src/dashboard/server/ws-browser-desktop-tunnel.ts` | The preview tunnel door `/ws/browser-desktop-tunnel` (D-13). |
| `apps/desktop/src/browser/desktop-browser-host.ts` | The desktop side of the channel: guests by tab, the relay per tab, cookies, permissions, downloads, zoom and audio. Port of t3code `DesktopBrowserHost.ts`. |
| `apps/desktop/src/browser/cdp-relay.ts` | Makes one guest's `webContents.debugger` look like a Chrome browser endpoint. Port of t3code `CdpRelay.ts`. |
| `apps/desktop/src/browser/browser-sessions.ts`, `webview-guard.ts` | Minted partitions `persist:overdeck-browser-<hex20>` (D-5) and `will-attach-webview` hardening. |
| `apps/desktop/src/browser/partition-blocks.ts` | The navigation policy's addresses, refused on the tab's Electron session (PAN-8474). |
| `apps/desktop/src/browser/guest-*.ts`, `pip-window.ts`, `primary-paste.ts` | Guest input, shortcuts, windows, downloads, context menu and spelling, picture in picture, primary paste. |
| `apps/desktop/src/browser/loopback-tunnel.ts`, `socket-owner.ts`, `local-preview-window.ts`, `port-forwards.ts`, `preview-tunnel-main.ts` | Remote mode: the SOCKS listener, the owner check, the local preview window and forwarded ports (D-13). |
| `apps/desktop/src/browser/passkeys.ts`, `web-links.ts` | Touch ID passkeys (D-15) and the macOS default browser (D-17). |
| `src/dashboard/frontend/src/components/Stage/panes/browser/native/` | The webview host layer (`DesktopWebviewHost`, mounted in `App.tsx` so guests survive deck switches) and each pane's `NativeBrowserSlot`. |

### Desktop channel wire

The desktop spawns the server with two extra pipes (`OVERDECK_DESKTOP_BROWSER_EVENTS_FD=3`,
`OVERDECK_DESKTOP_BROWSER_COMMANDS_FD=4`). Each line is one JSON object.

| Direction | Messages |
| --- | --- |
| desktop → server (fd 3) | `hello` (version, `touchIdPasskeys`), `hostReady`, `attached`, `detached` (reason), `cdp` (relay message), `loadFailed`, `shown`, `humanInput`, `openTab` (a guest's new-tab request), `download`, `audible`, `permissionRequest`, `cookiesChanged`, `cookieList` |
| server → desktop (fd 4) | `createTab` (url, partition, display), `closeTab`, `cdp`, `release`, `pointer`, `viewerSize`, `turn`, `zoom`, `audio`, `permissionDecision`, `replaceCookies`, `applyCookies`, `listCookies`, `controlLock` |

Lines carry no cookie values except the cookie commands, and never a CDP message of another tab.

### Render decision and lifecycle

A tab renders natively when all of these hold (D-2): the desktop said `hello` on the channel, its
host layer is ready, `browser.desktop.native_render` is on, the URL is not a local document (P16),
and the request did not ask for `server`. Tabs that agents open follow the same rule since PAN-8474
(`AGENT_TABS_RENDER_NATIVELY`, which rests on CP-14.6). A tab whose desktop does not attach within 10 s opens streamed with
the notice "Opened as a streamed tab: the desktop app did not respond." A dashboard reload or a
closed window detaches the guests; within 10 s the host layer re-attaches and each tab reloads
natively at its last URL, after that it reopens streamed. Stream this tab and Render natively
reopen the tab in the other mode at the same URL. A guest no pane shows is parked inside the
window, transparent and under the dashboard: Chromium stops painting a guest outside the window,
which would give agents and other viewers no frames.

### Address blocks on a native tab

The navigation policy's layer 1, the PAC script, exists only in the server's Chromium. Layer 2,
`Network.setBlockedURLs` on the tab's CDP session, misses workers, service workers and WebSockets. So
`createTab` carries `partition.blockedUrls`, the patterns of `partitionBlockPatterns`
(`navigation-policy.ts`), and `partition-blocks.ts` compares them with every request of the partition
in `webRequest.onBeforeRequest`. A redirect is refused earlier, in `onHeadersReceived`, from the
`Location` of the answer: with a debugger attached, Electron 45 sent about one redirected request in
ten before the refusal of `onBeforeRequest` arrived. The hard rules go to every profile,
the private-network rules to the agents profile. A name is resolved with the session's resolver and its
addresses are compared too, except on a partition that goes through a proxy, where the other machine
resolves it. Every `createTab` replaces the rules of its partition. An error in the hook refuses the
request.

### Relay mappings and the cookie mirror

The relay (D-7) also maps `Storage.getCookies`, `Storage.setCookies` and `Storage.clearCookies` to
the guest's `Network.getAllCookies`, `Network.setCookies` and `Network.clearBrowserCookies`, and
`Browser.grantPermissions`/`resetPermissions` to the partition's permission grants. Creating or
closing other targets throws "Not supported for a desktop tab: <method>".

The cookie mirror (D-6) keeps one jar per (profile, execution host). Whenever both the server
context and the native partition are live, it reads both jars and merges per cookie key against
the base of the last sync: changed on one side only, that side wins (deletions included); changed
on both, the server side wins. It writes the result to both sides before the joining side serves a
tab. The base is `<OVERDECK_HOME>/browser/cookie-mirror/<hex20>.json` (0600, hashes only, never
values). Incognito is mirrored with no base file. Local storage, IndexedDB, cache and service
workers stay per engine.

### What works on a native tab

| Feature | On a native tab |
| --- | --- |
| Agent actions, snapshot, waits, evaluate, upload, screenshots (P6) | unchanged, over the relay |
| Screencast to other viewers (P2) | unchanged |
| Dialogs, HTTP auth, select menus, file pickers (P2) | HTTP auth goes through the host. JavaScript dialogs are a known regression: Electron cancels them in the guest at once (`confirm` returns `false` in about 5 ms, `alert` returns, `prompt` throws because Electron has no `prompt`), whether a person or an agent triggers them, before CDP can hold them; the host therefore holds none. Select menus and file pickers produced no host output; that they show as native UI was not observed (the test runs under Xvfb). |
| DevTools (P13) | unchanged (CP-14.3 passed) |
| PDF (P7) | `browser_native_unsupported` (CP-14.5 failed) |
| Recording encoder, helper pages (P7, P16) | the engine's scratch context; without the engine, `browser_native_unsupported` and Stream this tab |
| Agent clipboard (P7) | `browser_native_unsupported` |
| Profiles, clear cookies, cookie import (P8, P9) | through the cookie mirror |
| Spelling (P3 menu) | native tabs only |

**Pane windows (PAN-6404).** In the desktop app a Browser tab opened in a pane window
(`/popout/pane`, PAN-6387) is streamed: `isNativeBrowserHost()` (`lib/desktopBrowserBridge.ts`) is
false on `/popout/pane`, so `BrowserPane` renders the stream view there, and the frames come from the
guest that stays in the dashboard window. The page is not reloaded and keeps its state. The guest
cannot move into the pane window without a reload, because a `<webview>` guest belongs to one
window. When the tab is detached the dashboard window unmounts its `NativeBrowserSlot`, and
`DesktopWebviewHost` parks the guest at the size the streamed viewer reported. Known limit: keep
the dashboard window open; while it is minimized or hidden, Chromium can stop painting the guest,
and the picture in the pane window can stop updating.

### Preview tunnel and forwards (remote mode)

`/ws/browser-desktop-tunnel` takes plain sockets only, a person credential (`root-session`,
`device`, `phone`) with the `forward` scope, and loopback destinations (`127.0.0.1`, `::1`,
`localhost`) other than Overdeck's own ports, while `decidePreviewTunnel()` allows it (re-checked
every 30 s, close 4403). The desktop's SOCKS listener and forwarded ports serve only clients of the
same OS user (`/proc/net/tcp*` on Linux, `lsof` on macOS; Windows has no check).

### P14 checkpoint results

| Check | Result |
| --- | --- |
| CP-14.1 relay handshake | Passed on Electron 45.8.2 with playwright-core 1.66.1 (`relay-handshake.slow.test.ts`). |
| CP-14.2 hidden guests paint | A guest outside the window stops painting; parked guests now sit inside the window at opacity 0 (`native-compat.slow.test.ts`). |
| CP-14.3 DevTools over the relay | Passed: a `/ws/browser-devtools` session on a native tab evaluates. |
| CP-14.4 Touch ID entitlement | Not checkable from a Linux host; fallback: no keychain group is injected. Unit-tested, live check pending. |
| CP-14.5 PDF over the relay | Failed: a guest has no `Page.printToPDF`. Fallback: `browser_pdf` answers `browser_native_unsupported`. |
| CP-14.6 agent address blocks without the PAC | Passed with the partition hook (PAN-8474): in a tab of the built app, an agent's page asks for the dashboard's port and for a private address by navigation, iframe, image, fetch, redirect, worker, service worker and WebSocket, and neither server gets a request (`native-blocks.slow.test.ts`). `desktop-build.yml` runs it on Linux, macOS and Windows. Run 53260301481 on commit `9389cf4c427` decided it: Linux, macOS and Windows each passed all four tests, none skipped. Agent-opened tabs render natively. |
| Window reload | The tab returns natively at its last URL in about 3 s. |
| Zoom per tab | Zooming one native tab leaves a tab on another port of the same host at 100 %, also after a reload (`native-compat.slow.test.ts`). Electron 43 zoomed both (PAN-7821). |
| JavaScript dialogs (§4 rule) | Not native UI: Electron cancels them in the guest (see the table above). Open: how to restore them. |
