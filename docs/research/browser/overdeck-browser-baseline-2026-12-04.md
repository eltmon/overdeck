# Overdeck: current browser / web-preview support (as of main @ 32bef5a4f85, 2026-12-04)

Scope: read-only audit of /home/eltmon/Projects/overdeck for gap analysis against Orca and t3code.
Legend: **[code]** = verified in source; **[issue/PRD]** = stated in issue or PRD text only (not built).

---

## TL;DR

- The only in-dashboard "browser" is `BrowserPane`: a **37-line sandboxed `<iframe>`** with no URL bar, no back/forward/reload, no title/URL tracking, and no agent control. Nothing in `apps/desktop` special-cases it, so Electron shows the same iframe.
- Electron (`apps/desktop`) has **no `<webview>`, `WebContentsView`, `BrowserView`, `persist:browser` partition, or `remote-debugging-port`**. Its window hardening sends every non-dashboard http(s) navigation and `window.open` to the **system browser**.
- Workspace dev-app previews are **links that open in a new tab** (`frontendUrl` via Traefik `https://feature-<issue>.<domain>`). There is no in-dashboard preview and no injecting proxy.
- **No annotation, element-picker, or Agentation code exists.** PAN-2685's PRD (proxy plus overlay plus `/api/issues/:id/annotations`) is fully unbuilt.
- Agents get browsers out-of-band, and none of these is wired to the dashboard's BrowserPane:
  - Playwright MCP: declared by the **test role** (`@playwright/mcp@0.0.78`). An operator-level Playwright entry in `~/.claude/mcp.json` is forced to `--isolated` by `pan sync` and copied to remote VMs.
  - gstack's "browse" skill-pack runtime.
  - `pan computer`: desktop accessibility-tree control, which can drive an *external* browser window.
- There is **no cookie import or shared browser profile** for previews. Cookie code is limited to dashboard auth (`overdeck_session`) and the Electron remote partition.
- Composer attachment path exists and is reusable: files are uploaded to `~/.overdeck/conversation-attachments/<conv>/`, `@<serverPath>` tokens are appended to the message, and the server rewrites them per harness. `composerCitations` (quote plus comment, persisted per conversation) is the closest existing analogue to "annotations into the composer".

---

## 1. What exists

### 1.1 BrowserPane (Stage pane type `browser`) [code]
- `/home/eltmon/Projects/overdeck/src/dashboard/frontend/src/components/Stage/panes/BrowserPane.tsx` (37 lines)
  - Renders `<iframe src={browserInitialUrl} sandbox="allow-scripts allow-forms allow-popups">`, styled by `.browserFrame` (100% w/h, no border) in `Stage/stage.module.css:610`.
  - `safeHttpUrl()` accepts only http(s), because the URL is persisted in localStorage and could be poisoned.
  - The sandbox deliberately **omits `allow-same-origin`**, so framed pages run with an opaque origin and get no cookies or localStorage. Logged-in apps and most SPAs that rely on storage break.
  - Shows "No web page to display." when no URL is set.
- Test: `/home/eltmon/Projects/overdeck/src/dashboard/frontend/src/components/Stage/panes/BrowserPane.test.tsx`. It covers three cases: the iframe renders with its src, the sandbox lacks same-origin, and the empty state plus `javascript:`/`data:` rejection.
- Pane model: `/home/eltmon/Projects/overdeck/src/dashboard/frontend/src/lib/panesStore.ts`. `PaneType` includes `'browser'`, and the only browser field is `browserInitialUrl?: string` (line 65). There are no `url`/`title`/`favicon`/history fields. `browser` is **not** in the dedupe/singleton list (line ~372), so every open creates a new pane.
- Dispatch: `/home/eltmon/Projects/overdeck/src/dashboard/frontend/src/components/Stage/index.tsx`. `renderPane()` has `case 'browser'`, the label is `'Web'`, and the Stage More menu has a "Web page" action (line 519).

**How it gets opened.** This is the full list of openers: a frontend-wide grep for `browserInitialUrl|paneType: 'browser'` finds only these. All [code].
| Entry point | File | URL passed |
|---|---|---|
| Stage More menu → "Web page" | `Stage/index.tsx:519` | none → empty state |
| Project home "Web page" (`onWebPage`) | `Stage/ProjectHome.tsx:172` | none → empty state |
| Issue overview action `browser` | `Stage/IssueOverview.tsx:94` | none → empty state |
| Issue overview Launcher "web" intent | `Stage/IssueOverview.tsx:110` + `Stage/HomePane/launcherActions.ts` | `webSearchUrl(query)`: the typed URL if it looks like a URL, else `https://www.google.com/search?q=…` |
| Home composer launcher | `components/home/HomeComposer.tsx:167` | `openWeb: () => {}` (no-op) |

So the **only** way to reach a non-empty BrowserPane is to type a URL or search in the issue Launcher. A Google search result **probably** refuses framing (X-Frame-Options), and so would many real sites. This is expected from their headers; I did not test it at runtime. There is no in-pane UI to change the URL after opening.

- `openBeside` (`Stage/StageDeckContext.tsx:41`, implemented in `Stage/index.tsx`; documented in `docs/DASHBOARD-ARCHITECTURE.md` "Frame seams (PAN-5287)") opens **code panes only** (`{ rootId, path, line?, preview?, besidePaneId? }`). It does not open browser panes; a browser pane is a generic `openPane(...)` tab.
- `docs/DASHBOARD-ARCHITECTURE.md` mentions the browser pane only in passing (line ~3264: no-project deck "More ▾ → Web page"). It has no architecture section for it.
- Design doc `/home/eltmon/Projects/overdeck/docs/design/pan-1549-workspace-panes.html` lists `BrowserPane — embedded web view` as a reserved pane type (lines ~213, 376). PAN-1549 is CLOSED; the BrowserPane follow-up is #1550.

### 1.2 Electron desktop shell [code]
Files: `/home/eltmon/Projects/overdeck/apps/desktop/src/{main.ts,preload.ts,protocol.ts,window-security.ts,csp-policy.ts,connection.ts,...}`
- Windows are plain `BrowserWindow`s that `loadURL` the dashboard, with `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, and **no `webviewTag`** (main.ts ~228, ~600).
- grep shows no `<webview>`, `WebContentsView`, `BrowserView`, `remote-debugging-port`, `DevToolsActivePort`, or `persist:browser` anywhere in `apps/desktop/src`. The only `appendSwitch` is `class` (Linux WM class).
- `window-security.ts` (PAN-5756):
  - `guardNavigation()`: `will-navigate`, `will-redirect` and `setWindowOpenHandler` keep the window on the exact dashboard origin. **Any other http(s) URL goes to `openExternal` (system browser).**
  - `installPermissionHandlers()`: only media, clipboard, notifications and fullscreen, and only for the dashboard's main frame. Subframes (an iframe BrowserPane) are refused every permission.
  - `installDashboardCsp` / `csp-policy.ts` sets **script-src only** (`'self'` plus inline hashes and `wasm-unsafe-eval`), `worker-src`, `object-src 'none'` and `base-uri`. There is **no `frame-src`**, so iframes to arbitrary http(s) are not blocked by the desktop CSP.
- Partitions: local windows use the default session. Remote-dashboard windows use an in-memory `remote-<environmentId>` partition (`connection.ts`), and the device cookie is set via `ses.cookies.set`. Nothing creates a browsing partition.
- **Correction to #1550's Electron note:** #1550 says `setWindowOpenHandler` and permission handlers "don't exist". Both now exist in `window-security.ts`, but they serve the **opposite** policy (send everything external out). A `<webview>` BrowserPane must enable `webviewTag`, add a separate partition with its own permission and window-open policy, and exempt it from `guardNavigation`.

### 1.3 Workspace dev-server previews [code]
- Per-workspace frontend URL: `/home/eltmon/Projects/overdeck/src/dashboard/server/routes/workspaces/workspace-data.ts:528` builds `` `https://${featureFolder}.${dnsDomain}` ``, served by Traefik (TLS with local certs).
- The UI opens it **in a new tab**:
  - `components/CommandDeck/ProjectTree/FeatureAppLink.tsx` (anchor, or `StartAppButton` → `window.open(frontendUrl,'_blank','noopener,noreferrer')`)
  - `components/AwaitingMergePage.tsx` ("Open the workspace's frontendUrl in a new tab so the user can UAT").
- Wake host: `/home/eltmon/Projects/overdeck/src/dashboard/server/routes/workspace-wake.ts` (PAN-5649). When an idle-stopped stack's `feature-<issue>` host is hit, Traefik's low-priority wake router sends it to the dashboard, which starts the stack and serves a reload page. This is not a proxy of app content.
- Linked-machine port forward ("Open preview"): `components/chat/OpenPreviewPopover.tsx`, `src/dashboard/server/ws-forward.ts` (`/ws/forward?port=`), `forward-ports.ts` and `services/port-forwards.ts` (PAN-4650). These forward a remote machine's dev-server port to `127.0.0.1:<localPort>` and then call **`window.open(url, '_blank')`**. Again a new tab, not embedded.
- **Existing in-process reverse proxy (reuse candidate):** `/home/eltmon/Projects/overdeck/src/dashboard/server/routes/knowledge-viewer.ts`. `setupKnowledgeViewerProxy()` (wired in `server.ts:215`) routes by **Host subdomain** (`projectFromKnowledgeViewerHost`), proxies HTTP plus WebSocket upgrades to a local Open Knowledge server, and applies auth and Origin checks. It **passes through** `x-frame-options`/CSP (`RESPONSE_HEADER_ALLOWLIST`, lines ~65-80). Separately, `services/knowledge-viewer.ts` `responseAllowsEmbedding()` probes those headers to decide whether `KnowledgePage.tsx` can iframe it. This is the same subdomain-proxy shape PAN-2685's D-1 wants, but it does no HTML injection.
- No generic dev-server proxy, no HTML rewriting, and no overlay injection exist. `preview-proxy.ts`, `src/dashboard/overlay/`, `routes/annotations.ts`, `PreviewTab.tsx` and any `preview-feature-` Traefik router are **all absent**.

### 1.4 Agent-side browser automation [code]
- **Test role Playwright MCP:** `/home/eltmon/Projects/overdeck/roles/test.md` frontmatter `mcpServers: - playwright: … "@playwright/mcp@0.0.78"`. The role contract "Browser UAT Contract" requires an isolated browser per session and forbids sharing another agent's cookies, profile or tabs. It is the only role file that declares Playwright.
  - `/home/eltmon/Projects/overdeck/src/lib/agents/runtime-command.ts` (~820-870) flattens role `mcpServers` into the spawn config (PAN-2698 fixed Codex roles missing it; CLOSED).
- **Operator-level Playwright MCP:** `/home/eltmon/Projects/overdeck/src/lib/claude-mcp.ts` provides `ensurePlaywrightIsolation()` and `getIsolatedPlaywrightMcpConfig()`.
  - `pan sync` (`src/cli/commands/sync.ts:610-624`) adds `--isolated` to the Playwright entry in `~/.claude/mcp.json` when present.
  - `src/lib/remote/vm-setup.ts:140-146` copies that Playwright entry, isolated, to remote VMs.
  - Any Claude-harness agent that loads the user MCP config can therefore have Playwright too. Overdeck does not ship or require it; it only normalizes it.
- `/home/eltmon/Projects/overdeck/src/lib/cloister/playwright-mcp-reaper.ts` is a hygiene job for Playwright MCP processes; from its name and caller (`hygiene-scheduler.ts`), it reaps orphans.
- `src/cli/commands/resources.ts` labels `playwright-mcp` and `chrome-devtools-mcp` processes in the resources view (recognition only; there is no integration).
- **gstack browser runtime:** `/home/eltmon/Projects/overdeck/src/lib/skill-packs/browser.ts` + `gstack.ts` (PAN-4730). This is a skill pack whose `browser` / `browser-opt-in` skills call gstack's "browse" binary once the pack-browser runtime is built.
- **`pan computer`** (computer use): `/home/eltmon/Projects/overdeck/src/lib/computer-use/**`, docs `/home/eltmon/Projects/overdeck/configuration/computer-use.mdx`. It is off by default and vendors **Orca's** computer-use helpers (Linux AT-SPI/XTest/xdotool, macOS daemon, Windows via WSL2). Agents read accessibility trees, click, type and screenshot **native windows, including an external browser window**. It has no CDP or DOM access and no tie-in to BrowserPane.
- Playwright is a root dependency (used by tests, `src/lib/artifacts/thumbnails.ts`, etc.). No `connectOverCDP` or `remote-debugging` exists anywhere in `src`/`roles`/`sync-sources`.
- Claude-in-Chrome is an operator-side MCP in the harness. Overdeck has no code wiring to it.

### 1.5 Annotation / element picker / Agentation [code]
- grep for `agentation|elementFromPoint|__reactFiber|element.?picker|annotation-overlay|preview-feature` over `src apps sync-sources` finds **nothing** except one unrelated `elementFromPoint` in a Playwright test (`tests/pan-4266-model-picker.spec.ts`). "Agentation" appears only in `.pan/backlog/sequence.md` (PAN-2295 row 549, size L, `needs-refinement`).
- Closest existing analogue: **composer citations**. `/home/eltmon/Projects/overdeck/src/dashboard/frontend/src/lib/composerCitations.ts` (PAN-4642) stores per-conversation pending citations `{source: message|file, quote, comment}` in localStorage. `CitationTargetContext` lets *another pane* (the editor Preview) push a citation into a conversation's composer via `addCitation(...)`, and the citations are serialized on send (`citationFormat.ts`; documented in DASHBOARD-ARCHITECTURE "Preview" citation section ~line 906). An annotation could become a new `CitationSource` kind (e.g. `kind: 'element'`).

### 1.6 Cookie handling [code]
- Dashboard auth cookie: `overdeck_session` (`src/dashboard/server/routes/dashboard-auth.ts:19,107`, HttpOnly, SameSite=Strict), plus `dashboard-session.ts`, `pairing.ts`, and terminal cookies in `codex-auth.ts`.
- Electron remote partition device cookie (`apps/desktop/src/connection.ts:67`).
- **Nothing** for a browsing surface: no cookie import from Chrome/Firefox profiles, no persistent browse partition, no per-workspace cookie jars. PAN-1761 (CLOSED) covered the api-* origin session cookie in workspace containers. Note that the iframe sandbox (no `allow-same-origin`) prevents framed sites from having cookies at all.

### 1.7 Composer attachment / image pipeline [code]
- Store: `/home/eltmon/Projects/overdeck/src/dashboard/frontend/src/lib/composerStore.ts`. Actions are `enqueueAttachments(conversationName, files)`, `updateAttachment`, `removeAttachment` and `consumeAttachments`. Each `PendingAttachment` has `previewUrl` (object URL) and `serverPath`, and the store is in-memory only.
- Upload: `POST /api/conversations/:name/upload-image` (multipart `file` + `mimeType`; `src/dashboard/server/routes/conversations.ts:539`, route scope `tell`). Undo is `POST …/delete-image`. Files land under `~/.overdeck/conversation-attachments/<conv>/` (`src/dashboard/server/services/conversation-attachments.ts:10,61`), with types from `src/lib/overdeck/attachment-extensions.ts`.
- Serve: `GET /api/conversations/:name/attachments/:file` (`routes/conversation-attachments.ts`; images inline, other types as downloads).
- Send: `components/chat/ComposerFooter.tsx:506-512` appends `@<serverPath>` tokens to the message text. Server side, `src/lib/overdeck/conversation-message.ts:351` `transformMessageForHarness()` leaves them for harnesses with native attachment delivery and otherwise rewrites them to "Use the Read tool to inspect these attached files: - <path>…". `partitionAttachmentsForModel()` drops images for models without `supportsImages`.
- UI: `ComposerAttachmentStrip.tsx`, `ComposerPromptEditor.tsx` (paste/drop), `ImageLightbox.tsx`, `EditFromHereDialog.tsx`.
- Issue-agent (non-conversation) delivery: `deliverAgentMessage(agentId, message: string, caller, deliveryMethod?, opts?)` in `/home/eltmon/Projects/overdeck/src/lib/agents/delivery.ts:378`. `DeliverAgentMessageOptions` (line 118) carries only Kimi context and an idempotency key, with no attachment or image field, so delivery is **text-only**. Images must be passed as file paths in the text (PAN-2685 plans exactly this).
- **Implication:** an annotation or screenshot feature can (a) upload a PNG via `upload-image` and call `enqueueAttachments`/set `serverPath`, plus (b) add a citation-like structured block, both into a *conversation* composer; or (c) for a running *issue work agent*, write files to disk and send paths via `deliverAgentMessage`.

---

## 2. How operators use the dashboard (constraint) [docs]
- README: "Dashboard runs at https://overdeck.localhost (or http://localhost:3011)". `pan up` serves it to a regular browser tab, which is the universal path on every platform.
- Desktop app is optional (`/home/eltmon/Projects/overdeck/features/desktop-app.mdx`, `docs/DESKTOP-APP.md`): it runs its own embedded server on `127.0.0.1:7825` and loads the same React frontend (`overdeck://` protocol in packaged builds). It has no build for Intel Mac, Linux ARM or Windows ARM ("use the dashboard in a browser with `pan up`"). `pan up` launches the app if installed (`--no-open` to skip). `npx overdeck serve` is documented as "the browser experience".
- Also: the `/m` phone browser shell; remote/Anywhere dashboards viewed through the relay; and the Capacitor mobile app (`apps/mobile`, `capacitor.config.ts`).
  - The mobile app ships its own bundled shell (`webDir: 'dist'`) rather than pointing `server.url` at a dashboard.
  - It already uses `@capacitor/browser` (`presentationStyle: 'popover'`, i.e. the system in-app browser) for sign-in (`apps/mobile/src/shell/signIn.ts`) and account pages (`apps/mobile/src/shell/accountDeletion.ts`).
- `docs/research/t3code-drift-plan.md` §6.11 says "Overdeck currently ships as a CLI + browser dashboard, not a desktop app". **This is stale**: the Electron shell now exists.
- **Consequence:** any Electron-only browser (webview/WebContentsView plus CDP) covers only desktop users. The browser-tab dashboard needs a different mechanism (iframe plus an injecting same-site proxy, a CDP-screencast relay, or open-external). #1550 calls this the "runtime split".

## 3. Architectural constraints worth noting
- iframe limits: X-Frame-Options/CSP `frame-ancestors` on real sites; with the current sandbox (no `allow-same-origin`), framed apps have no cookies or storage. Adding `allow-same-origin` is safe only when the framed origin differs from the dashboard origin. Workspace hosts `feature-<issue>.<domain>` differ from `overdeck.<domain>` but are same-site, so SameSite cookie behavior matters.
- No navigation API on a cross-origin iframe: back/forward/URL tracking needs a proxy-injected script and postMessage, or Electron webview events.
- Electron `guardNavigation` and per-window permission handlers must be extended for any webview (subframes are currently denied all permissions).
- Dashboard server proxies are wired as raw Node `server.on('request'|'upgrade')` wrappers before the Effect router (knowledge viewer, workspace wake). New proxies follow that pattern and are boot-path changes.
- Remote/Anywhere: forwarded previews go through `/ws/forward` with `forward` scope and the agent fence. An embedded preview for remote machines needs that path too.
- Containerized workspaces: #2809 (OPEN) shows the Vite/Traefik WS proxy dropping Origin (403) and node-pty musl issues, which matter for HMR passthrough through any new proxy.

## 4. What's missing (vs. an Orca/t3code-class browser)
- In-pane chrome: URL bar, back/forward/reload, loading state, title and favicon, open-externally, devtools.
- Persisted navigation state (`url`/`title` on the pane), multiple browser tabs, popup → new-pane handling.
- Quick links to workspace previews (`feature-<issue>`, UAT stacks) inside the browser pane. Today these exist only as new-tab links.
- An embedding that works for real apps: an Electron `<webview>`/`WebContentsView` with a persistent partition, or a same-site injecting proxy for the browser-tab dashboard.
- Cookie and session persistence or import for the browsing surface.
- Agent control of the *operator's visible* browser: no CDP endpoint exposed, and no MCP tool that targets BrowserPane. Agents use their own isolated Playwright or gstack browsers.
- Element picking, annotation, screenshot capture into the composer, and Agentation integration: none exist.
- Console and network capture for agents from the preview.

## 5. Related issues (state as of 2026-12-04)
| # | State | Title / what it plans |
|---|---|---|
| **2295** | OPEN (enhancement, needs-design; backlog row 549, size L, needs-refinement) | Built-in browser surface openable like terminal/Claude/Codex: nav bar, per-workspace shortcuts (UAT stacks, `pan.localhost`, `api-*`). The embedding model is **undecided** (sandboxed iframe vs embedded Chromium/webview vs driving Claude-in-Chrome). Part 2 is **native Agentation** via its MCP/webhook/API, delivering annotations to a chosen agent through `deliverAgentMessage`, feature-detected. |
| **1550** | OPEN | FilesPane + BrowserPane spec. The FilesPane half is superseded by #5183 (CLOSED, per comment). BrowserPane spec: Electron `<webview partition="persist:browser">`, `BrowserPane{url,title,faviconUrl,customLabel}`, UA/Sec-CH-UA spoofing (anti-captcha), clipboard-only permissions, popup interception to a new pane (Google about:blank pattern), `remote-debugging-port=0` + `DevToolsActivePort` so agents can CDP into the pane. Browser-context fallback options: sandboxed iframe / rewriting proxy / Playwright-CDP screencast relay / open-external. Recommendation: webview+CDP on desktop, plus CDP relay or open-external in the browser; spike first. Its "not built" list is partly stale (see 1.2). |
| **2685** | OPEN (PRD `/home/eltmon/Projects/overdeck/.pan/drafts/PAN-2685.md`, also on the `overdeck-state` branch) | Annotated live preview (Codex-style). A **Preview tab in IssueMissionControl** iframes `preview-feature-<issue>.{domain}`. The dashboard server **reverse-proxies** it to the Traefik `feature-<issue>` host, injects `/__overdeck/annotation-overlay.js` into HTML, strips CSP and XFO, and passes HMR WebSockets through. The overlay does hover highlight, click-to-pin, Shift+drag regions, a selector builder, `outerHTML`, bbox, and a React-fiber `_debugSource`/owner-chain mapping. It talks to the dashboard through origin-checked postMessage. `POST /api/issues/:issueId/annotations` returns 422 or 409 when no work agent is running and never auto-spawns. Server-side Playwright captures numbered screenshots, and one formatted message goes out via `deliverAgentMessage`. Out of scope: rrweb for remote, CDP screencast, Electron WebContentsView, stagewise (AGPL). **Nothing implemented**, and the PRD's line refs date from July 2026. |
| 2809 | OPEN | Live-terminal Playwright UAT blocked in containers (node-pty musl; Vite/Traefik WS drops Origin → 403). Relevant to proxy/HMR passthrough. |
| 1049 | OPEN | Spike: evaluate Tauri v2 desktop shell (affects which webview API a desktop browser would use). |
| 4823 | OPEN | Native mobile app (Capacitor). Another runtime where webview/iframe constraints differ. |
| 4733 | OPEN | Move browser e2e specs into a gating test-e2e lane (testing infra, not a feature). |
| 1549 | CLOSED | Workspace Panes / Stage shell; reserved the `browser` pane type. |
| 1761 | CLOSED | Conversations endpoints 403 in workspace/UAT containers (session cookie on `api-*` origin). Cited by #2295 for cookie/origin handling. |
| 5183 | CLOSED | File explorer (Orca/t3code parity). Supersedes the #1550 FilesPane half. |
| 2698 | CLOSED | Codex role spawns got no MCP servers (test role Playwright missing). |

Other open search hits (2554, 1844, 3016 URL deep-linking; 2514 traffic inspector; 1685 per-model vision audit, relevant to image attachments) are tangential.

**The three issues propose different embedding models and have not been reconciled:**
- #2295 leaves the model open (iframe / webview / Claude-in-Chrome) and wants Agentation.
- #1550 picks Electron webview plus CDP, with a fallback for the browser tab.
- #2685 picks an iframe plus an injecting subdomain proxy (browser-tab friendly), builds its own overlay instead of using Agentation, and targets the issue cockpit Preview tab rather than the Stage BrowserPane.

Any plan should pick one model per runtime and decide whether the annotation overlay is home-built (#2685) or Agentation (#2295).
