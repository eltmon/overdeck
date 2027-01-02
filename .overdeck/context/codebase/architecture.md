# Architecture

Overdeck is a multi-agent orchestrator for AI coding work: a CLI (`pan`), a
dashboard server, a React frontend, and a fleet of coding agents hosted on a
terminal backend (Herdr by default, tmux when `terminal.backend: tmux`).

## Top-level layout

| Path | What lives there |
| --- | --- |
| `src/cli/` | Commander-based CLI. `index.ts` declares the eager verbs and calls `groups.register('<key>')` for each on-demand group in `command-groups.ts` (PAN-4195), which loads a group's module only when argv names it; root help renders from generated stubs (`command-group-help-stubs.generated.ts`) instead (PAN-6443). `cli-preflight.ts` answers `--version` and forwards isolated-agent verbs (never a `--help`/`-h` request) before the program is built, and `cli-run.ts` loads telemetry only after the command; `commands/` holds per-verb modules (doctor, install, memory, task…). |
| `src/lib/` | Core domain logic shared by CLI and server. The big ones below. |
| `src/lib/browser/` | Server-owned Chromium browser host (PAN-6037, epic PAN-6035): `ServerBrowser` Effect service (`server-browser.ts`) owning the engine, tabs (conversation / issue / floating owners), popups, crash recovery, Memory Saver and the `browser_tabs` restore list in `overdeck.db`; routes in `dashboard/server/routes/browser.ts`, CLI `pan browser`. P2 (PAN-6038) streams a tab over `GET /ws/browser` (`routes/browser-stream.ts`; `viewer.ts`, `viewer-input.ts`, `session-control.ts`, page prompts) to the stream-viewer pane `frontend/.../Stage/panes/BrowserPane.tsx` + `panes/browser/*`. P3/P4/P8 add chrome features (`tab-*.ts`, `TAB_CHROME_FEATURES` in `tab-chrome.ts`), Design Mode (`design/`), profiles and site settings. P6 (PAN-6042) agent control: `agent-*.ts`, routes `routes/browser-agent.ts` (`/api/browser/agent/*`), MCP `src/lib/mcp/tools-browser.ts` (`browser_*`), CLI `src/cli/commands/browser-agent.ts`. P7 (PAN-6043) agent observe and environment: `agent-logs.ts`, `agent-har.ts`, `agent-intercept.ts`, `agent-environment.ts`, `agent-recording.ts` and siblings over `agent-observe-runtime.ts`, routes `routes/browser-agent-observe.ts`, MCP `tools-browser-observe.ts`, CLI `browser-observe.ts`. Ports of t3code/Orca carry provenance headers (`scripts/upstream-ports.json`). P5 (PAN-6041) prepares notes for delivery (`design/note-delivery.ts`, `POST …/notes/prepare`); the envelope is `@overdeck/contracts` `context-envelope.ts`. See `docs/BROWSER-ARCHITECTURE.md`. P13 (PAN-6049) docked DevTools: `devtools-relay.ts`, `devtools-tabs.ts`, `devtools-frontend.ts`, routes `routes/browser-devtools.ts` (`POST /api/browser/tabs/:tabId/devtools`, `GET /api/browser/devtools/*`, `/ws/browser-devtools`), frontend `panes/browser/devtools/`. P11 (PAN-6047) adds dev-server discovery (`dev-servers/`, `routes/browser-dev-servers.ts`), linked-machine browsing over SOCKS and `/ws/browser-tunnel` (`network/`, `ws-browser-tunnel.ts`) and the remote-agent bridge (`bridge/`, `ws-browser-bridge.ts`, `services/browser-bridge-client.ts`). P10 (PAN-6046) passwords and passkeys: `passwords/` (os-seal, vaults, re-auth, tracker, import readers, `service.ts`), `tab-passwords.ts`, `tab-passkeys.ts`, `passkey-watch-script.ts`, routes `routes/browser-passwords.ts` and `routes/browser-password-import.ts` (`/api/browser/passwords/*`), frontend `panes/browser/passwords/` and `Settings/browser/Password*.tsx`. P15 (PAN-6051) puts the browser on the phone: phone admission to the viewer routes (`dashboard/server/phone-browser-access.ts`), the editable `probe` (`editable-probe.ts`), and `/ws/browser-device-tunnel` (`ws-browser-device-tunnel.ts`, `network/device-tunnel-policy.ts`) for Open on this device; screens in `frontend/.../components/mobile/browser/`. P9 (PAN-6045) cookie import: `cookie-import/*`, routes `routes/browser-cookie-import.ts`, CLI `browser-import-cookies.ts`. P16 (PAN-6052) captures and local documents: `captures/*`, `documents/*`, routes `routes/browser-captures.ts`, `browser-documents.ts`, CLI `browser-captures.ts`. P12 (PAN-6048) Manifest V3 extensions: `extensions/*` (install store, CRX and Web Store, prepared folders with worker and page shims, the per-partition runtime, toolbar, popups and side panels through the tab's page session), `host-extension-seams.ts`, routes `routes/browser-extensions.ts`, `browser-agent-extensions.ts`, `/ws/browser-extension`, MCP `tools-browser-extensions.ts`, CLI `browser-extensions.ts`, frontend `Settings/browser/ExtensionsPanel.tsx` and `panes/browser/extensions/`. P14 (PAN-6050) desktop native render: `desktop/` (`desktop-channel.ts` over inherited fds 3/4, `desktop-tabs.ts` render decision and grace, `cookie-mirror.ts`, `native-*.ts`, `tunnel-policy.ts`), the tunnel door `ws-browser-desktop-tunnel.ts`, desktop side `apps/desktop/src/browser/` (CDP relay, host, sessions, guests, PiP, preview tunnel, forwards, passkeys, web links), frontend `panes/browser/native/` (webview host layer in `App.tsx`) and `Settings/browser/DesktopPanel.tsx`. PAN-6336 engine installer (`engine-installer.ts`, `engine-install-step.ts`, `setup-root-steps.ts`): first-use, button and desktop-boot install jobs, the `POST /api/browser/engine/install` route and the `pan install`/`pan sync` step. |
| `src/lib/arch-map/` | Architecture maps and the impact engine behind `pan map` (PAN-6658): the map format's validator (`validate.ts`), `.pan/maps/` storage (`store.ts`), globs and box assignment (`match.ts`), read-only git primitives (`git-reads.ts`), the proposed / in-progress / made sources (`source-plan.ts`, `source-issue.ts`, `source-history.ts`), `computeImpact` (`impact.ts`), the impact-request builder shared by the CLI and the dashboard (`request.ts`, PAN-6711) and the explorer open targets for each change (`open-targets.ts`). The dashboard routes are `dashboard/server/routes/arch-maps.ts`; the dashboard tab lives in `dashboard/frontend/src/components/arch-map/` (PAN-6725). Types in `@overdeck/contracts` `arch-map.ts`. `generate/` holds the map generator behind `pan map generate` (PAN-6712): layout detectors, import and topic edges, and box building. See `features/architecture-maps.mdx`. |
| `src/lib/backlog/` | Backlog sequencing: `sequencer-agent.ts` spawns the one-shot `sequencer` role run (agent id `sequencer-<projectKey>`, one per project), `backlog-input.ts` builds its manifest, `sequence-io.ts` + `sequence-canonical.ts` are the write door for `.pan/backlog/sequence.md` (plan-home aware), `pickup.ts` + `pickup-input.ts` decide what starts (`selectStartable`), `backlog-auto-trigger.ts` starts automatic incremental passes. Routes in `dashboard/server/routes/backlog.ts`. See `docs/BACKLOG-SEQUENCING.md`. |
| `src/lib/tickets/` | Find a ticket's PRs and branches by key, read-only (PAN-6984): the key matcher (`ticket-key.ts`), the GitHub and GitLab forge sources (`ticket-github-source.ts`, `ticket-gitlab-source.ts`, built per listing repo by `ticket-forge-sources.ts`), remote-branch reads (`ticket-remote-branches.ts`) and the 4-at-once, 20-second-budget search `findTicketWork` (`ticket-work-search.ts`). Served by `GET /api/tickets/:key/work` (`dashboard/server/routes/tickets.ts`). |
| `src/dashboard/server/` | Effect.js HTTP server + raw WebSocket terminal streaming. Entry `main.ts`, routes in `routes/`, services in `services/`. Runs ONLY as built `dist/dashboard/server.js` under Node 22. |
| `src/dashboard/server/sharing/` | Shared Sessions host WebRTC (PAN-4474): `peer-hub.ts` (one werift peer per host-admitted viewer, six channels, reads only `control` and `drafts`), `conversation-bridge.ts`, `terminal-bridge.ts` (PAN-4477: a watching viewer's read-only terminal from a Herdr observe stream or a tmux hub listener), `timelapse-bridge.ts` and `timelapse-share.ts` (PAN-6708: a timelapse share's build wait, sanitized export data and read-only hub deps), `channel-writer.ts`; owned by `ShareManager` in `services/share-host.ts`. Viewer side: `services/share-join.ts` + frontend `components/chat/sharing/` (`SharedTerminalView.tsx` for the terminal). Terminal PTYs: `pty-hub.ts` (tmux, one PTY per session, many `/ws/terminal` clients plus read-only listeners) and `pty-hub-attach.ts` (hub PTY start, `subscribeToTmuxHub`) vs per-client Herdr bridges in `ws-terminal.ts`. See `docs/SHARED-SESSIONS.md`. |
| `src/dashboard/frontend/` | React + Zustand + Vite SPA. Components under `src/components/`. |
| `packages/contracts/` | Shared types/schemas (`@overdeck/contracts`) used by server + frontend (e.g. `Harness` union at `src/types.ts:49`). |
| `packages/anywhere-channel/` | `@overdeck/anywhere-channel` (PAN-4833): the secure-channel protocol (`noise.ts`, `wire.ts`, `initiator.ts`) for server and phone, behind a crypto port. Entries `.` (core), `./node` (`nodeCrypto`), `./web` (`webCrypto`, `openSecureChannel`, `RtcDuplexWeb`, `DirectoryWebClient`, `createMachineDialer`, `createChannelPool`, `ChannelWebSocket`, `installChannelShims`). Source exports, bundled into the server; own `typecheck:anywhere-channel` lane; CP-1 harness under `cp1/`. See its `README.md`. |
| `apps/mobile/` | `@overdeck/mobile` (PAN-4837): the Capacitor 8 phone app (`ai.overdeck.app`). A Vite web build that renders the frontend's `/m` screens over `@overdeck/anywhere-channel/web` shims; shell screens in `src/shell/`, the `OverdeckKeys` native plugin in `android/` and `ios/`, push registration in `src/native/push.ts`; on iOS the `NotificationService` extension (`ios/App/NotificationService/`) decrypts notifications through the shared `OverdeckPush` Swift package (`ios/OverdeckPush/`, PAN-4838) and, behind the `OverdeckNotificationFiltering` Info.plist gate (off until Apple grants the filtering entitlement), drops paused or muted ones using the Keychain mirror the app writes via `OverdeckKeys.mirrorNotificationPrefs` (`src/shell/notificationPrefsMirror.ts`, PAN-6649). The `OverdeckAppearance` plugin and `src/shell/appearance.ts` (PAN-5041 light mode) own the System/Light/Dark setting. The setting's store is shared with `/m` from `src/dashboard/frontend/src/lib/appearance.ts` (PAN-5208). The `OverdeckLocalPreview` plugin (`android/…/LocalPreview*.java`, `ios/App/App/LocalPreview*.swift`) and the byte pump `src/shell/localPreviewTunnel.ts` (PAN-6051) open a machine's loopback dev server in a native WebView. Own `typecheck:mobile` lane and Vitest config; CI job `mobile-android`. See its `README.md`. Simulator stand-in harness: `scripts/anywhere/phone-sim-*` (PAN-5043). The `/m/timelapse` screen (`components/mobile/timelapse/`, PAN-6709) maps `@overdeck/timelapse` to its source like contracts. |
| `packages/okf/` | `@overdeck/okf` (PAN-6403): the standalone wiki viewer (`npx @overdeck/okf <path>`); its server is `src/lib/wiki/viewer/` bundled by tsdown, its page is built from `components/wiki/standalone/` by `web/vite.config.ts` into `dist/okf-viewer`, copied to `web-dist/` at publish; own `typecheck:okf` lane. |
| `packages/timelapse/` | `@overdeck/timelapse` (PAN-6668): the MIT Gource-style timelapse player. `src/core/` is DOM-only (WebGL2 `mount()`, timeline, force layout, camera, controls; no imports outside the package and no Node built-ins, enforced by `tsconfig.json`'s `rootDir`/`types: []`); `src/node/` reads `git log --first-parent -m` into schema v1 (`SCHEMA.md`); `src/cli/` is `overdeck-timelapse build`. tsdown builds `dist/index.mjs`, the IIFE `dist/timelapse.global.js` (`OverdeckTimelapse`), `dist/node.mjs` and `dist/cli.js`; own `typecheck:timelapse` lane; root `build`/`pretest` run `build:timelapse`. `src/core/` also has `labels.ts` (directory labels on a 2D overlay) and `caption-stack.ts` (bottom-center milestone captions); the wheel zooms only when Ctrl/⌘ is held or the player is engaged (`wheelZoom`). The token spend report's live view loads a committed snapshot in `docs/token-spend-report/timelapse/`, written by `scripts/token-report/build-timelapse.mjs`. Dashboard consumers: `src/lib/timelapse/`, `services/timelapse-{builds,live}.ts`, `routes/timelapse.ts`, frontend `components/timelapse/` (PAN-6669). |
| `packages/xbrief/` | `@overdeck/xbrief` (PAN-6949): the MIT xBRIEF plan viewer and editor, `npx @overdeck/xbrief view\|edit <file>`. `model.mjs` parses, validates and recognizes plans for the CLI, the dashboard server and both viewers; `server.mjs` serves one file on loopback; `build.mjs` bundles the shared viewer from `src/dashboard/frontend/src/components/xbrief/document/` |
| `sync-sources/skills/` | Bundled wrapper skills for `pan` verbs, one `<name>/SKILL.md` each (lint-enforced vs `--help` by `scripts/lint-skills.sh`). Exception: `okf/` is canonical in `eltmon/okf` (since 2026-09-29; the old subtree mirror was deleted in `abaeeab9647`) and is vendored here from a release tag — never edit it in place (PAN-4408). `wiki/` is also named without the `pan-` prefix, because users type `/wiki`. |
| `roles/` | Prompt sources for pipeline roles (plan/work/review/test + review sub-roles). |
| `sync-sources/rules/` | Bundled context rules distributed by `pan sync`. |
| `services/account/` | The overdeck.ai account service: a Cloudflare Worker (D1) for GitHub sign-in, device tokens, accounts with their plans and the admin screen (sign-up is open through `SIGNUP_MODE`, `src/signup.ts`, PAN-8155, and the `blocked_accounts` block list, PAN-5455), and Creem billing (`src/billing/`: subscriptions, the entitlement they give, the signed `POST /webhooks/creem` route and the account-page subscribe actions), and the identity-only sign-in for the `mcp.overdeck.ai` gateway (`src/mcp-gateway.ts`, `src/mcp-gateway-identity.ts`, PAN-6242: no device token), and the identity-only owner check for connect.overdeck.ai install links (`src/connect-install.ts`, PAN-6957). Also organizations (teams, PAN-2608): durable membership, owner/editor/viewer access, invitations and membership history in the `orgs`/`org_*` tables, with the logic in `src/factory-teams.ts` (`resolveMembership`) and the `/v1/orgs*` handlers in `src/teams-api.ts`. Own Bun workspace and `typecheck:account` lane; Web APIs only; unit tests on a `node:sqlite` D1 shim, one Miniflare integration test. An agent deploys it, only after the operator's yes for that rollout. See `docs/ACCOUNT-SERVICE.md`. |
| `services/connect/` | The overdeck.ai directory (PAN-2356): a Cloudflare Worker with one `AccountDirectory` SQLite Durable Object per account (machine presence and the free 3-machine limit, phone clients (5 per account) and connector clients (10 per account, `platform: node`), neither counted as machines, bearer-subprotocol auth), WebRTC signalling, two-screen approval requests, relay TURN credentials and monthly metering, the sealed webhook inbox, the phone notification-preferences relay (`prefs-state.ts`, `held_prefs`, PAN-5022), and the integration installs in `src/integrations/`: Linear and Slack install, token custody and sealed event forward (PAN-6140, PAN-6141), people's Jira sign-ins with Worker-side token renewal (PAN-6924), people's Google Chat connections, routes and events (PAN-7672: `google-chat-{install,api,routes}.ts`, bearer check `google-id-token.ts`) and the posts the Worker makes for a machine (PAN-7717: decoder `google-chat-call.ts`, Chat API `google-chat-rest.ts`, app token `push/service-account.ts`), and the install-link owner check through account.overdeck.ai (PAN-6957)), checking device tokens through `AccountRpc`. Own `typecheck:connect` lane; tests under `tests/{unit,integration}/services/connect/`; `scripts/anywhere/directory-smoke.mjs` runs it end to end. See `docs/CONNECT-SERVICE.md`. |
| `services/share/` | Shared Sessions rendezvous: a Cloudflare Worker with one `ShareRoom` Durable Object per room (hibernating sockets, WebRTC signalling, Cloudflare Realtime TURN credentials), checking device tokens through the `ACCOUNT` service binding (`AccountRpc`). It also hosts the browser join page (PAN-4481): a GitHub sign-in it runs as the OAuth client into a sealed `__Host-ods_session` cookie, the cookie-and-Origin-authenticated `/v1/rooms/:code/web-join` socket, and the plain-DOM viewer in `services/share/web/`, bundled by esbuild into `public/viewer/` and served through the `ASSETS` binding. Own `typecheck:share` lane (also checks `web/tsconfig.json`); tests under `tests/{unit,integration}/services/share/`. See `docs/SHARED-SESSIONS.md`. |
| `services/mcp-relay/` | The MCP relay (PAN-5491): a Node 22 TypeScript service (run by type stripping, no build) on Fly.io that forwards TLS by SNI for `<label>.mcp.overdeck.ai` to the machine's tunnel without decrypting it, and terminates TLS for `mcp-relay.overdeck.ai` (own ACME TLS-ALPN-01 certificate) and, when `MCP_GATEWAY_HOSTNAME` is set, for the gateway host `mcp.overdeck.ai`, where it runs the shared-address gateway in `src/gateway/` (PAN-6243: OAuth and OpenID server, machine picker, `/mcp` forwarded over the machine's tunnel). `startRelay` in `src/relay.ts`; wire contract in `packages/contracts/src/mcp-relay.ts`, including PAN-6240's optional `hello.shared` (the machine opts in to the shared address `mcp.overdeck.ai`), `ready.gateway` and `open.via: "gateway"`. Own `typecheck:mcp-relay` lane; tests under `tests/unit/services/mcp-relay/`. Deploy is operator-only. See `docs/MCP-RELAY.md`. |
| `integrations/` | Outside-bot plugins for the Overdeck MCP server (PAN-4927 Part B), MIT, one package per platform: `hermes/`, `openclaw/`, `grok-build/`, `grok-bot/` (a Cursor-format plugin for Grok Bot whose `mcp.json` points at the public MCP URL through the `OVERDECK_MCP_URL` plugin variable (label variant under `variants/label/`, PAN-6237), with its own plated `assets/logo.svg` for the grok.com form, plus runnable xAI Responses API examples in `examples/`), `claude-code/` and `codex/` (Claude Code and Codex plugins that run the pinned stdio connector), `antigravity/` (a native Antigravity CLI plugin: root `plugin.json` plus `mcp_config.json`, installed from its GitHub folder URL, PAN-6238). The root `.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json` list `claude-code/` and `codex/` (PAN-6235). `claude/` (`SUBMISSION.md`, the Claude directory submission) holds catalog material, not a plugin (PAN-6237); `chatgpt/` is the Agent Plugins package for OpenAI's directory on the shared address, with `scripts/build-zip.mjs [--check]` (CI) and `SUBMISSION.md` (PAN-6244), and its own 48×48 `assets/logo.svg`; `shared/sync-skill.mjs` also copies `shared/logo.svg` to `<package>/assets/logo.svg` for `claude-code`, `codex`, `grok-build` and `antigravity`, and `shared/sync-core-pins.mjs` also stamps the Claude Code, Codex and Antigravity plugin manifests' `version`. `hermes/` is the Python package `overdeck-hermes` (entry point `overdeck`, hatchling; the wheel force-includes the shared skill copy): a `pre_llm_call` pending summary, `/overdeck status\|pending\|answer` (answers gated by `settings.allow_answers` and the `approve` scope), tested with pytest (`integrations/hermes/tests`). `shared/SKILL.md` is the one skill; `shared/sync-skill.mjs [--check]` copies it to `<platform>/skills/overdeck/SKILL.md` (`tests/unit/integrations/sync-skill.test.ts`). `shared/sync-core-pins.mjs [--check [--offline]]` rewrites every `@overdeck/core` pin to the newest version npm lists that is not newer than the root `package.json` version (PAN-8413); `pan release` runs it, which keeps the previous version because npm does not have the new one yet, and the releaser runs it again after the clean install check (`tests/unit/integrations/sync-core-pins.test.ts`). Config snippets the Connect a bot dialog shows come from `frontend/.../Settings/anywhere/botSnippets.ts`, and each package README must contain them verbatim, and each README contains `connectMessage(...)` output verbatim (Grok Bot's under its connector section, after Public MCP). Nothing here is published automatically (D-5). `grok-build/` (PAN-4955): `.mcp.json` runs `scripts/run-mcp.sh`, which execs the paired connector (`pan mcp connector serve --stdio` when `pan mcp --help` lists `connector`, else pinned `npx @overdeck/core`) when `$OVERDECK_CONNECTOR_HOME/pairing.json` exists, else `pan mcp serve`. Grok Build hides a plugin command that shares a name with a plugin skill, so `/overdeck` runs the shared skill; on a computer with Overdeck's own `overdeck` user skill the plugin form is `/overdeck:overdeck`. CI job `integrations` (PAN-4957) runs the skill check, the ChatGPT package check, Hermes pytest and the OpenClaw build and tests, and the `test` aggregator requires it. |

## Key src/lib modules

- `anywhere/` (PAN-4645) — machine links: the X25519 machine key (`machine-key.ts`), the Noise
  secure channel (`channel/`: `open.ts`/`accept.ts`, `ChannelSocket`; the Noise and wire code —
  `noise.ts`, `wire.ts`, the shared initiator — lives in `@overdeck/anywhere-channel` and the
  server passes it the Node crypto port, `nodeCrypto`), route parsing and ranking (`routes.ts`), the link store (`link-store.ts`,
  `machine-links.json`) and `linkFetch` pooling (`link-client.ts`). The supervisor and boot live in
  `src/dashboard/server/services/{link-supervisor,anywhere-boot}.ts`. PAN-2356 adds the WebRTC
  transport (`channel/rtc-transport.ts`, `rtc-duplex.ts`), approval mode `03`, `sealed-box.ts` and
  `directory-config.ts`; the directory client, approvals, relay meter and inbox client are
  `src/dashboard/server/services/{directory-*,relay-client,inbox-client}.ts`. The provider integration
  intake (PAN-6146) is `services/factory-intake.ts` plus `services/integration-{requests,installs,tokens,ledger,handlers}.ts`;
  per-provider handlers register in `integrationHandlers` (Linear: PAN-6147's `services/factory-linearStart.ts`
  with `services/linear-{agent-api,sessions,project-choice}.ts`; PAN-6148's mirror `services/linear-mirror-service.ts`
  + `factory-linearUpdates.ts` + `linear-mirror-ledger.ts` posts progress, plan, questions, PR and result to
  the session; PAN-6149's `factory-linearReply.ts` (replies and mentions) and `linear-conversation-relay.ts`
  (mention conversation answers)). GitHub Issues (PAN-6507) enters through the local signed webhook.
  `services/factory-github.ts` checks access and handles requests, `github-delegations.ts` stores runs,
  and `github-mirror-service.ts` posts status, questions and the final PR link. Jira (PAN-6508) never enters the
  intake: a Jira trigger's deliveries go to `services/factory-jira.ts`, which builds its own commands. Rally (PAN-6509) is
  polled: `services/rally-delegation-service.ts` reads discussion posts and `factory-rally.ts` builds envelope v2 on the
  machine (`rally-delegations.ts` stores runs). Slack enters through the connect Worker
  (`services/connect/src/integrations/slack-*.ts`, contract reader `readSlackEvent`) and the same intake; its handler
  (PAN-6601) is `services/factory-slack.ts` with `slack-{request,threads,web-api}.ts`, and `slack-thread-relay.ts` posts
  answers, pull requests and results in the thread. Questions and permission requests go to the owner, who
  installed the app, by direct message, whoever started the work (PAN-6602, PAN-7881): `chat-ask-watch.ts` sends and closes them, `chat-ask-sources.ts` reads what waits
  and calls its door, `chat-asks.ts` takes the click or reply, `chat-ask-message.ts` says what there is to show, and
  `chat-ask-store.ts` keeps the records. These know no provider (PAN-7719); `slack-ask*.ts` adapt them to Slack.
  `src/lib/integrations/slack-settings.ts` (PAN-6603) is the only writer of its two config keys,
  `integrations.slack.delegation` and `channel_projects`; `google-chat-settings.ts` there (PAN-7720) is the one of
  `integrations.google_chat.delegation` and `space_projects`. Both edit the file through `settings-door.ts`. `delegation-conversations.ts` holds what the Linear, Slack
  and Google Chat relays share. The rules that Slack and Google Chat share are in `services/chat-{delegation,request,
  thread-relay,threads}.ts` (PAN-7718), which know no provider. `chat-files.ts` there (PAN-7891) loads, checks and keeps the
  files of a message as one set for the approval gate, the ties and the threads, and `chat-file-delivery.ts` copies a set to
  a conversation or an agent; the contract `packages/contracts/src/chat-files.ts` holds the refs, limits and reasons.
  `chat-answer-files.ts` (PAN-8250) does the other direction: the files that a tied conversation names for its answer, which
  `approval-gate.ts` holds and `approval-answer-files.ts` sends before the text. In Google Chat a file goes out as text or, with
  `link` (PAN-8329), as a download link of files.overdeck.ai (`services/connect/src/integrations/google-chat-shared-file*.ts`). `chat-prepared-messages.ts` (PAN-8348)
  takes a message that a tied conversation prepares by itself; `approval-kept-answers.ts` keeps it, and the held answers,
  until the owner sends it or its countdown ends: `approval-outgoing.ts` (PAN-8410) says which may count and for whom, and
  `approval-last-look.ts` with `approval-place-people.ts` checks the person, the place and the files before it goes out. See `docs/CONNECT-SERVICE.md`, "Slack on the machine" and "Slack questions and permissions".
  Google Chat (PAN-7672) enters through the connect Worker too (`google-chat-*.ts` there, contract reader
  `packages/contracts/src/google-chat.ts`), and a machine posts through it with `integration-chat` (PAN-7717:
  `google-chat-call.ts`, `google-chat-rest.ts`). On the machine (PAN-7718), `services/factory-google-chat.ts` with
  `google-chat-{request,threads,api,text}.ts` runs the work behind `integrations.google_chat.delegation`, and
  `google-chat-relay.ts` posts back. Its questions and permission requests are cards (PAN-7719): `google-chat-asks.ts`
  adapts the `chat-ask*` files and `google-chat-ask-card.ts` builds the card and reads a click. `google-chat-lists.ts`
  (PAN-7720) lists the spaces and people for Settings and `pan integrations`. See the same doc,
  "Google Chat", "Google Chat on the machine" and "Google Chat questions and permissions".
  Customer feedback proposals (PAN-6522) are `services/factory-signals*.ts` (service, sources, tracker)
  over `src/lib/cloister/factory-signals-{model,store}.ts`, stored in `<OVERDECK_HOME>/customer-feedback/`.
  `connect-runtime.ts` owns the `pan connect` runtime (`ensureDurableRuntime`,
  `isRuntimePackageRoot`); `update-manager.ts` installs updates into it when the dashboard
  runs from it (PAN-4722).
- `telemetry/` — anonymous PostHog. Event names and closed property domains live in
  `packages/contracts/src/telemetry.ts` (drift-tested against `docs/TELEMETRY.md` by
  `tests/unit/telemetry-docs.test.ts`); `service.ts` (`AnalyticsService`) is the only Node module
  that imports `posthog-node` and applies the opt-out; the browser door is
  `src/dashboard/frontend/src/lib/telemetry.ts`. PAN-5016 adds `anywhere.ts` for Anywhere events;
  `requestFailures.ts` reports failed `/api/`/`/events/` requests on both clients, and the phone
  app boots telemetry from `GET /api/telemetry/client-config` and reports `phone_link_state`
  (PAN-5100). The `services/` Workers send nothing.
  `config.ts`'s `resolveTelemetryState()` is the one door for effective
  on/off/`disabledBy`, combining the env override, config, and
  `environment.ts`'s CI/temporary-home auto-exclusion with `install-kind.ts`'s
  per-process install kind (PAN-5084). `mcp.ts` + `mcp-classify.ts` for MCP
  usage (PAN-5083); HTTP surfaces observe before the SDK transport.
- `agents.ts` is now a thin barrel over `src/lib/agents/` — `spawn.ts` (`spawnAgent`,
  `spawnRun`), `spawn-prep.ts` (`buildAgentLaunchConfig`, tier spawn params),
  `staffing.ts` (the single staffing resolver, PAN-2397), `resolve-tier.ts` +
  `tier-table.ts` (tiered execution), `runtime-command.ts` (`getProviderAuthMode`),
  `delivery.ts`, `health.ts`, `resume.ts`, `termination.ts`. Harness resolution lives in
  `src/lib/harness-resolve.ts`.
- `runtimes/` — harness adapters: `claude-code.ts`, `ohmypi.ts` (+ `ohmypi-fifo.ts`),
  `codex.ts`, `acp.ts`, `kimi-code.ts`, `muse.ts`, `prime-agent.ts`, plus OpenCode, Grok Build and antigravity (Antigravity CLI) via ACP. `RuntimeName =
  'claude-code' | 'ohmypi' | 'codex' | 'acp' | 'kimi-code' | 'opencode' | 'muse' | 'prime-agent' | 'grok' | 'antigravity'` (`pi` is a
  legacy alias). Per-harness behavior table: `packages/contracts/src/harness-behavior.ts`;
  its `HarnessBehavior.capabilities` (`packages/contracts/src/harness-capabilities.ts`)
  declares every per-harness behavior decision, and the `lint:harness-branches` ratchet
  keeps harness-name comparisons in `src/` from growing.
- `protocol-capture/` (PAN-4563) — recorded-protocol tests for the Codex app-server and
  ACP transports: capture mode (`OVERDECK_PROTOCOL_CAPTURE_DIR`, off by default), the
  capture-time scrubber, the recorder (`record.ts`), and the replay engine (`replay.ts`).
  Fixtures live in `src/lib/codex/__fixtures__/replay/` and
  `src/lib/acp/__tests__/fixtures/replay/`. See `docs/PROTOCOL-REPLAY-TESTS.md`.
- `harness-policy.ts` — sync, pure launchability gate `canUseHarness()`. Denies ohmypi or
  prime-agent + Anthropic + subscription (ToS), non-Kimi models on acp/kimi-code,
  cross-routing of opencode and Muse ids, Ollama off claude-code, and subscription-only
  OpenAI models under API-key auth. Unlisted harnesses are denied. Never weaken.
- `providers.ts` — `PROVIDERS` registry (18 providers incl. opencode/meta),
  `getProviderForModel()`, per-provider `tierModels` (opus/sonnet/haiku slots).
- `model-capabilities.ts` — `MODEL_CAPABILITIES` skill/cost matrix; `model-deprecations.ts`
  alias table; `model-capability-class.ts` (PAN-3842) frontier/workhorse/small classes.
  New models land in `model-capability-additions.ts` (spread first into the matrix);
  `model-capabilities.ts` is at its file-size cap. Adding a `ModelId` also needs the `settings.ts`
  union and `getAvailableModels` list, `model-capability-class.ts`, `model-fallback.ts` `MODEL_PROVIDERS`,
  `providers.ts`, `cost.ts` and the dashboard pickers; Claude ids also need the `includes()` matchers in
  `cost-parsers/jsonl-parser.ts` and frontend `lib/dashboard-utils.ts` (newer version first) and a
  `smart-compaction.ts` chunk-budget row. No hook file: `npm run build` rebuilds the hook bundles
  (`dist/hooks/`), which inline those tables.
  OpenAI ids may also need a ChatGPT-sign-in Codex floor (`codex/model-floors.ts`, enforced by
  `codex/launch-floor.ts` through `prepareHarnessLaunch`), and they
  join `GPT_56_MODELS` (`agents/provider-env.ts`) only when a live probe shows CLIProxy serves
  them. CLIProxy refreshes its model catalog every 3h from `router-for-me/models` `models.json`,
  so the served list can change without a pin change (PAN-4634).
  Kimi ids on the Claude Code route get their wire id from `getClaudeCodeLaunchModel`
  (`kimi-claude-routing.ts`, a narrow id set) and `resolveKimiModelForEndpoint` (`providers.ts`,
  coding vs platform endpoint); native `kimi-code/*` aliases need rows in both
  `KIMI_LEGACY_MODEL_TO_NATIVE_ALIAS` and `acp/kimi.ts` `KIMI_ACP_MODEL_IDS` (a lockstep test).
  Retiring an id: a `MODEL_DEPRECATIONS` row, out of `PROVIDERS.<p>.models`/available lists/pickers, but
  capability (`(deprecated)` displayName), cost and `getProviderForModel` lookup-list rows stay.
  `tierModels`/`haikuModel` become Claude Code tier env vars, so they must never name a retired id;
  `tier-table.ts` validates tiered-execution ids against `provider.models`. `getPricing` prefix-matches
  in table order, so a longer id's cost row goes above its prefix. Tier models of pi-default
  providers (Google, DashScope, MiniMax, Z.AI, MiMo, xAI, Mistral, Nous) need a `pi-models.ts`
  `provisionPlan` row for older pi builds; Google/DashScope also keep `ohmypi-models.ts` rows while omp remains.
  `MODEL_CAPABILITIES` is `Record<ModelId, …>`: a retired id stays in its type union and
  routing list (only `models`/`tierModels`/pickers drop it). A provider-native id containing `/`
  (Nous `qwen/qwen3.6-plus`) needs a carve-out before the OpenRouter slash catch-all in
  `getProviderForModel` and `isOpenRouterModel`. Effort = model ∩ harness row (`effort-support.ts`).
- `config-yaml.ts` — `~/.overdeck/*.yaml` settings: `RoleConfig` (model/harness/effort
  per role), `providerHarnesses`, workhorses, normalization + defaults.
- `settings-api.ts` — settings GET/PUT payload mapping between YAML and dashboard.
- `github-quota/` (PAN-4264) — GitHub API quota metering: the per-hour ledger,
  `runGh` (metered `gh` exec), `withGitHubCaller`, App/PAT metering
  (`rest-meter.ts`), the cross-process pause gate, the GraphQL `rateLimit`
  sampler (REST `/rate_limit` for the REST bucket) and the quota snapshot.
  `connection.ts` keeps the server's one connection to GitHub, `gh-json-read.ts` answers
  `gh … --json` reads in the process, and `local-door-client.ts` sends the requests of the Deacon and
  the workers to the server's socket (`dashboard/server/github-socket.ts`, PAN-7439).
  Policy: `docs/PIPELINE-GATES.md` "GitHub quota policy".
- `plan-usage/` (PAN-6054, PAN-6055) — Claude/Codex plan-usage parsers, clients, the `usage:` config and
  live drops, plus the twelve-provider table (`providers.ts`), one collector per other provider
  (`collector.ts` interface), usage access (`access.ts`), the usage credential store
  (`credentials.ts`), config writes (`config-write.ts`) and HTTP quota sources (`http-source.ts`);
  `src/dashboard/server/services/plan-usage-service.ts` polls them (collector, hub and HTTP units in
  `plan-usage-collectors.ts`), applies pool reset-first routing and emits `plan_usage.changed`.
  PAN-6058 adds `codex-account-rpc.ts` (short-lived Codex app-server for rate limits and
  reset-credit redeem) and `preferred-accounts.ts` (the pinned account in
  `usage.preferred_accounts`), plus the services `plan-usage-reset-credits.ts` (Codex credits
  overlay and redeem) and `plan-usage-affected.ts` (conversations left on an old account), and the
  routes `plan-usage-accounts.ts`, `plan-usage-credits.ts` and `plan-usage-readouts.ts`.
  See `docs/DASHBOARD-ARCHITECTURE.md` "Plan usage".
- `agents/permission-prompt.ts` + `overdeck/conversation-permission*.ts` (PAN-4278) —
  parse Claude Code's terminal permission prompt from a pane, the in-memory
  PermissionRequest hook registry, the conversation `pendingPermission` feed field,
  and the arrows + Enter answer route; recognizes clipped prompts (rule and title
  off-screen, PAN-4466). See `docs/DASHBOARD-ARCHITECTURE.md`.
- `vault/` (PAN-2609) — Session Vault: encrypted off-machine transcript storage. Standalone
  (Node built-ins + sibling modules only; `tests/unit/lib/vault/import-graph.test.ts`).
  `store/types.ts` is the `VaultStore` contract (immutable objects + CAS refs; reserved
  slot `keywrap/v1` for the PAN-4328 passphrase-wrapped key), with `store/dir.ts`,
  `store/git.ts` and `store/hosted.ts` (`overdeck://vault`, PAN-4297: reads a local mirror of all refs,
  `hosted-mirror.ts`) backends and a shared contract suite under `tests/unit/lib/vault/store/`.
  `identity.ts` owns the key and the 24-word phrase. CLI verbs: `src/cli/commands/vault/`.
- `memory/facts/` (PAN-3957) — curated memory facts: `store.ts` (one `<id>.md` per fact; project store
  `<planHome>/.overdeck/memory/`, operator store `~/.overdeck/context/memory/`, machine store
  `~/.overdeck/context/machine-memory/`) and `render.ts` (the launch-time index, rendered from
  frontmatter, never stored, never network). PAN-4578: `operator-sync.ts` + `operator-sync-conflicts.ts`
  make the operator store a git clone of an operator-owned remote (setup, sync, status; conflict copies);
  triggers are `pan memory sync` (`memory-sync.ts`), `pan sync`, `--user` writes and the dashboard's
  `operator-memory-sync-service.ts` — never a launch. CLI verbs in `src/cli/commands/memory-facts.ts`.
  PAN-7923: `citations.ts` (stored forms and privacy rules of a fact's evidence, pure),
  `citation-resolve.ts` (`--cite`: checks that a reference exists), `citation-check.ts` (compares the
  fingerprint of cited lines with the files; used by the launch index and lint; no git, no network).
  Distinct from observation memory (`memory/*.ts`, `~/.overdeck/memory/`).
- `cloister/` — the Deacon (lifecycle watchdog) and
  legacy `model_selection.specialist_harnesses` (PAN-636). It does no model
  routing: role models resolve in `config-yaml/roles.ts` (`resolveModel`) and
  work staffing in `agents/staffing.ts` (`resolveStaffing`).
- `planning/spawn-planning-session.ts` — plan-role kickoff (own spawn path).
- `launcher-generator.ts` — generates tmux launcher scripts (`--resume`, PTY
  supervisor wrapping, env exports).
- `agent-tmpdir.ts` — the `CLAUDE_CODE_TMPDIR` launcher line (PAN-4998), so
  Claude Code's session scratchpad lives under `~/.overdeck/tmp` instead of
  `/tmp`; `cloister/agent-tmp-sweep.ts` runs hourly and removes the
  session dirs of an issue's agents one day after its close, and other idle ones.
- `pan-cli-shim.ts` — the `pan`/`overdeck` exec shim in `<OVERDECK_HOME>/cli-bin`
  that every non-remote launcher writes and puts first on PATH (PAN-2630).
- `tmux.ts` — tmux primitives on the `overdeck` socket. Async (Effect) variants
  are canonical; `*Sync` are legacy debt.
- `session-format-converter.ts` — conversation transcript conversion between
  harness JSONL formats (tier-4 harness switch; experimental).
- `conversations/switch-strategy.ts` — model/harness switch tiers 1–4.
- Cost metering — `cost-parsers/` (per-harness session parsers: `jsonl-parser.ts`
  claude-code, `ohmypi-parser.ts`, `codex-parser.ts`, legacy `pi-parser.ts`),
  `cost.ts` (pricing table, `getPricing`), `overdeck/cost.ts` (the two-door
  CostWriter: `record()` dedupes by requestId/sourceFile → append-only archive →
  `cost_events` SQLite; `recordAll()` is the batched, paced form: archive written
  once per 1,000-event chunk, no bus emit; `reconcile({source})` sweeps per-agent
  session dirs through `recordAll()`), `overdeck/cost-batch.ts` (the
  `BEGIN IMMEDIATE` transaction primitive, the lock-hold pacer and
  `toCostEventRow`, PAN-6109),
  `overdeck/cost-issue-rollup.ts` (trigger-maintained `cost_issue_rollup` table read by
  `getCostsByIssue`, PAN-4724), `overdeck/cost-session-rollup.ts` (trigger-maintained
  `cost_session_rollup` table read by `getConversationLedgerCosts`, PAN-6436),
  `overdeck/cost-agent-rollup.ts` (trigger-maintained `cost_agent_rollup` table read by
  `getAgentCostStats`, PAN-6484).
  Live triggers: claude via the PostToolUse hook (`sync-sources/hooks/lib/cost.ts`) →
  `record-cost-event.js` (built from `sync-sources/hooks/record-cost-event.ts` into `dist/hooks/`,
  deployed to `~/.overdeck/bin/`; byte-offset tail of the session's
  main transcript plus `<session>/subagents/**` via
  `costs/claude-subagent-tail.ts`, and the SubagentStop hook), ohmypi via
  `cloister/pi-cost-reconciler.ts` (scoped to the running agents of each source plus the agents that stopped since the previous tick; the first tick in a process sweeps everything), plus
  `POST /api/costs/reconcile` (`dashboard/server/routes/costs.ts`).

- Dashboard copies (PAN-7119): `src/lib/deploy/dashboard-copy.ts` (`installKindOf`, `ensureDashboardCopy`,
  `readDashboardCopy`, `dashboardCopyWorkingDirectory`, `updateRuntimeHome`, `updatedPackageRoot`),
  `src/lib/deploy/copy-supervisor.ts` (`moveSupervisorToCopy`), `src/lib/deploy/dashboard-copy-cleanup.ts`
  (`removeUnusedDashboardCopies`, run by `dashboard/server/services/dashboard-copy-service.ts`),
  `src/lib/deploy/deployment-coherence.ts` (the files-changed message, `isMissingOwnChunk`,
  `startFailureMessage`) and `src/lib/anywhere/runtime-paths.ts` (pure runtime path helpers);
  `src/cli/dashboard-copy-reexec.ts` re-runs launch verbs from the copy and
  `dashboard/server/deployment-coherence-layer.ts` types the 500s. See `docs/DASHBOARD-ARCHITECTURE.md`
  "Dashboard copies (PAN-7119)".

- Delivery metrics (PAN-6519): `src/lib/cloister/delivery-facts.ts` (append-only `delivery_facts` in `overdeck.db`: reopens, interventions, answered decisions, review minutes) and `src/dashboard/server/services/delivery-attempts.ts` (per-project attempts for `GET /api/projects/:projectKey/delivery-metrics`). The GET answers from `delivery-metrics-store.ts` (the kept answers, PAN-7371); a refresh reads cost from `src/lib/overdeck/cost-issue-day-rollup.ts` and git and specs through `delivery-source-reuse.ts`. Where the time of a merged pull request went (PAN-7338): `src/lib/cloister/delivery-timelines.ts` (`delivery_timelines`), `delivery-timeline-steps.ts` (the split), `transcript-activity.ts`, `gate-admission-log.ts`, and `src/dashboard/server/services/delivery-timeline-{recorder,builder,github}.ts`. See `docs/DASHBOARD-ARCHITECTURE.md` "Delivery metrics in Work".

## Agent pipeline

Issue → `pan plan` (xBRIEF plan + item checklist) → `pan start` (work agent in a git worktree
`workspaces/feature-<issue>/`) → verification gate → review convoy → test/UAT →
server-side rebase/merge → close-out. Spawned agents live in terminal-backend
panes (Herdr default; legacy tmux on `tmux -L overdeck`), with state in
`~/.overdeck/agents/<id>/state.json`. Liveness is answered only by
`src/lib/agents/liveness.ts`; the dashboard's live pane list is
`services/backend-inventory.ts` (`backendPanesById` in the read model).

CI test-job classification (`verification.tests: ci`, PAN-3965) lives in
`cloister/verification-tests-mode.ts` (`isCiTestCheckName`); PR checks
(`cloister/pr-facts.ts`), the default-branch baseline
(`cloister/ci-default-branch-tests.ts`) and the `check_run`/`status` webhooks
(`webhook-handlers.ts` → `cloister/ci-failure-feedback.ts`) all filter through it.
Per-check failures on a PR head (`listFailedChecks`, `listFailedTestChecks`,
`FailedCheck`) live in `cloister/check-failures.ts` and are re-exported from
`pr-facts.ts` (PAN-4917).

## Spawn sites (harness decision points)

1. Plan kickoff — `planning/spawn-planning-session.ts` (~:558)
2. Work agent — `agents/spawn.ts` `spawnAgent` (~:600; single-work tier staffing ~:629)
3. Role runs — `agents/spawn.ts` `spawnRun` (~:120; slot tier staffing ~:137)
4. Restart — `agents/resume.ts` / `agents/recovery.ts`
5. Dashboard start route — `POST /api/agents`, `postAgentsRoute` in
   `dashboard/server/routes/agents/spawn.ts` (~:263, shells to `pan start` via
   `buildPanStartArgs` in `routes/agents/shared.ts`)

Conversations pin harness at creation in `handleConversationCreate`
(`src/lib/overdeck/conversation-runtime.ts` ~:939, called from `POST /api/conversations` in
`routes/conversations.ts` ~:304) — not a spawn site. Conversation kickoff templates read at
request time live in `roles/` (`handoff.md`, `retrospective.md`); `src/lib/cloister/prompts/*.md`
are build-copied to `dist/dashboard/prompts/` and cached by `renderPrompt`.

Planning auto-start consent lives in
`~/.overdeck/agents/planning-<issue>/auto-spawn-on-finalize.json`
(`planning/auto-spawn-consent.ts`): one generation per planning cycle, claimed
and spent by the first consent-bearing work spawn (`withAutoSpawnConsentClaim`
in `agents/spawn.ts` `spawnAgent`/`spawnRun` and `remote/remote-agents.ts`).
There is no per-issue pipeline record since the Cut (PAN-3917).

## Projects and workspaces domain (PAN-1990, PAN-3330)

- `projects.yaml` (`~/.overdeck/projects.yaml`) is the project registry. Read it
  through `getProjectSync`/`listProjectsSync`/`listProjectsAsync` (`src/lib/projects.ts`,
  mtime-cached); write it through `registerProject`/`updateProjectsConfigSync`,
  which invalidate the cache. `src/lib/project-registration.ts` is the
  `registerProjectFromPath` entry every project-creation front door ends in.
- The `projects`/`workspaces`/`project_targets`/`pinned_docs` tables in overdeck.db
  have one read door (`src/lib/workspaces/resolver.ts`, e.g. `getMainWorkspace`)
  and one write door (`src/lib/workspaces/writer.ts`);
  `scripts/guard-workspace-doors.sh` fails lint on SQL elsewhere.
- Creation follows resolve-before-create: `src/lib/workspaces/create.ts` exports
  `resolveWorkspaceCreateIntent` (zero writes, returns `findings`) and
  `performWorkspaceCreate`. The CLI (`pan workspace new|main`) and the dashboard
  route `POST /api/workspace-registry/resolve` call the same functions, and the
  `/workspaces/new` page polls resolve per settled keystroke
  (`components/workspace/new/useWorkspaceCreateIntent.ts`). PAN-3836 adds the
  same shape for projects in `src/lib/projects/create.ts` and `/projects/new`.

## Remote (Fly.io) work agents

Work agents can run on Fly.io VMs. State lives at
`~/.overdeck/agents/agent-<issue>/remote-state.json` (`location: 'remote'`,
`vmName`, `status`), listed by `listActiveRemoteAgentStates()`
(`remote-agents.ts`; which folders have a state file: `remote-agent-folders.ts`). Since PAN-4734, `pan start --remote` (and `--machine fly`)
goes through `src/cli/commands/start-remote.ts` → `POST /api/remote/work-agents`
→ `services/fly-work-agent-service.ts`: the agent runs as a **conversation** on a
PAN-4652 Fly machine (VMs that run `pan serve`, linked from home:
`src/lib/anywhere/fly/`, `services/fly-machine-service.ts`, `pan machines add-fly`),
in the worktree `/workspace/<project>/workspaces/feature-<issue>`. Its remote-state
carries `linked: true` plus the VM tmux target (`tmuxSession: conv-<name>`,
`tmuxSocket: overdeck`) that every remote tmux helper resolves through
`remoteTmuxTarget()`. The issue tree shows it as a linked conversation row
(`resourceDetails.conversations`, `origin: 'linked'`), not a `SessionNode`. Legacy
raw-tmux VMs (`src/lib/remote-workspace.ts` `createRemoteWorkspace`, no Overdeck
server) remain only for workspaces created before PAN-4734; the dashboard helper
`handleRemoteAgentSpawn` still spawns on them and writes `state.json`. Remote agents
have no local tmux session — never assume tmux discovery covers them. The reap is
`remote-completion.ts` (deacon-lite, behind the freeze, keyed on
`/workspace/.pan/REMOTE_DONE`); for a linked agent it destroys the Fly machine
through `destroyAndForgetFlyMachine` (`fly-machine-loops.ts`). The default
image is `registry.fly.io/<app>:latest` (`defaultFlyImage()` in `fly-provider.ts`,
used by both `FlyProvider` and `provisionFlyMachine`), because the Fly registry is
app-scoped (PAN-4682).

## Dashboard Agents page (`/agents`)

`components/Agents/FleetAgentsView.tsx` hosts it. Data is
`GET /api/agent-directory` (`services/agent-directory.ts`, derived on read,
memoized 3 s); entry `state` comes from the pane inventory, never stored
status. PAN-4197 makes the Live view (`?scope=live`) the default and keeps the
Directory as `?view=history`.

## Activity feed (/activity Feed tab)

`components/ActivityFeedTab.tsx` (the first, default tab of `components/ActivityPanel.tsx`, PAN-5293) renders `components/activityFeed/ActivityFeed.tsx`, with project scope from `frame/deck/useProjectScope.ts`: Needs you = `components/activityFeed/NeedsYouSection.tsx`, showing the one list the server builds (`services/needs-you-list.ts` → `buildNeedsYouList` in `packages/contracts/src/needs-you-list.ts`, PAN-7283); a page without such a server builds it from its own feeds in `lib/useDecisions.ts` (agent rows with non-empty `pendingInputKinds` from the 10 s enrichment poller `services/agent-enrichment-service.ts` → `computeAgentEnrichment` in `src/lib/agent-enrichment.ts`, which also surfaces an open `pan ask` decision from the workspace pipeline journal via `src/lib/cloister/operator-decision.ts` (PAN-4383), plus a 5 s poll of `/api/conversations/pending-input`, which also returns every unarchived held handoff with `heldKickoff: { since, focus? }`, shown as the non-blocking `heldKickoff` kind (PAN-4596), plus a root-viewer-only 5 s poll of `/api/mcp-oauth/approvals` surfaced as the blocking `mcpSignIn` kind, rendered by `components/McpSignInCard.tsx` (PAN-4946)); agent answers go to `POST /api/agents/:id/answer-question` (`routes/agents/permissions.ts`); Project/Global merge conversations (`GET /api/conversations`), `activity.entry` (`recentActivity`, capped at 50) and memory observations in `useMergedFeed.ts`, with All / Chats / Activity tabs. All dates conversations by `createdAt`/`endedAt` in a 24 h window; Chats by recency. Lanes fold into one run card per `(projectKey, gauntletRun)` (`gauntletRunEntries.ts`); D10 lane activity is `laneActivityOf` in `@overdeck/contracts` (PAN-4301). PAN-4306 moves telemetry to `activity.detailed`. Details: `docs/DASHBOARD-ARCHITECTURE.md` "Activity feed".

## Flywheel (PAN-3964, derived view)

The flywheel is the `/pan-flywheel` skill running in conversation `conv-flywheel`; it has
no run record. `src/lib/flywheel/derive-status.ts` `deriveFlywheelStatus()` computes the
status on read for `pan flywheel status`, `GET /api/flywheel/status`
(`dashboard/server/routes/flywheel.ts`), and the `/flywheel` page
(`frontend/src/pages/FlywheelPage.tsx`, `components/flywheel/`). Every source is an
injectable dep: the lib defaults serve the CLI; the route must inject the server's cached
facts (IssueDataService tracker rows, `getBackendPanes()`), because `src/lib` never
imports server code. Contract: `packages/contracts/src/flywheel-derived.ts`. The lane board's
per-row fields (stage, owner, card agent, blocker, cost, activity) come from the pure
derivations in `src/lib/flywheel/board.ts`; the health strip and shipped-today facts come
from `src/lib/flywheel/health.ts` `deriveFlywheelHealth()`, which only the route calls and
merges into the payload (memoized 30 s, forge read 60 s) — the CLI never computes them
(PAN-5283).

Skills: `pan sync` copies `sync-sources/skills` → `~/.overdeck/skills` → `~/.claude/skills` + `~/.agents/skills`; workspaces get a copy in `.claude/skills` (`skills-merge.ts`); Codex agents copy into a per-agent `CODEX_HOME/skills`. Per-skill on/off (global `config.yaml` `skills.overrides`, project `projects.yaml` `skill_overrides`, issue `<planHome>/.pan/skill-overrides/<ISSUE>.yaml`, conversation (`conversations.skill_overrides`, `pan skills launch-settings --conversation`, PAN-4486; `pan handoff --skill/--pack` writes it for the successor, PAN-4499)) lives in `src/lib/skill-overrides/`; launchers hide off skills by name at launch through `pan skills launch-settings` (Claude `--settings` `skillOverrides`, Codex `[[skills.config]] enabled=false`) — PAN-3942. `launcher-lines.ts` is a leaf so `launcher-generator.ts` never reaches the store. Skill packs (PAN-4334, `src/lib/skill-packs/`): third-party skill repos registered with `pan skills pack add` (registry `config.yaml` `skills.packs.<id>`, pinned to a trusted commit, cache `~/.overdeck/packs/`), off unless toggled on per level (`pack_overrides`/`skill_pack_overrides`/issue `packs:`); the same launch step mounts enabled pack skills as a generated plugin (Claude `--plugin-dir` per-launch link, Codex `overdeck-packs` local marketplace in per-agent `CODEX_HOME`), shown to agents as `pack:skill`. `KNOWN_PACKS` (`adapters.ts`) carries per-id defaults such as opt-in skills, a default ref, a `pluginRoot` for packs whose plugin sits in a subfolder (pstack: `harness/pstack/claude-code`, PAN-4728) and `mountExtras` the mount copies next to `skills/`. Deft Directive (PAN-3943): the `deft` known pack uses the `deft-readonly` adapter (`skill-packs/deft.ts` skill map, allowlist, and host notice the mount inserts); `src/lib/deft/` holds read-only Directive detection, the ownership report, the managed-mode decision (`projects.<key>.deft_integration`), and the per-launch plan the same launch step applies (env file read by an allowlist in the launcher, marked `.deft-directive-disable` flag in issue worktrees only, Claude `permissions.deny` outside Directive projects). Per-issue Deft pipeline (PAN-4820): the issue file's `pipeline: deft` key (`deft/issue-pipeline.ts`) switches one issue onto Deft's own pipeline; `deft/install.ts`, `uninstall.ts`, `lift.ts` install Directive into that worktree hidden from git (exclude file, skip-worktree, worktree `core.hooksPath`) and undo it exactly; `archive.ts` (state archive), `merge-guard.ts`, `policy.ts` (auto-merge hold), `role-refusal.ts`, `kickoff.ts` and `switch.ts` wire it into the merge gate, review dispatch, launches and `pan skills deft use|back|save|show`. The dashboard reads Deft's state (PAN-4849) through the fs-only `deft/state-reader.ts` and `review-cycle.ts`, served by `src/dashboard/server/routes/deft.ts` and rendered by `components/deft/`; Deft escalations and menus join pending questions through `deft/pending.ts`. Each launch also writes `<OVERDECK_HOME>/launch/<key>/launched-skills.json` (hidden names, mounted pack skills, unconfirmed reloads; `skill-overrides/launch-record.ts`), which the read-only `effective-skills.ts` combines with the launcher's own resolution for the dashboard **Skills** panel (`GET /api/conversations/:name/skills`, `GET /api/agents/:id/skills`, `components/skills/SkillsPanel.tsx`) — PAN-6239. Developer guide: `docs/SKILL-PACKS.md`. The dashboard composer's `/` menu lists enabled skills under a Skills group on every harness, in the form its `skillInvocation` capability names (PAN-5347, PAN-7868), scoped by `GET /api/skills/overrides?conversation=<name>` (`src/lib/skill-overrides/conversation-scope.ts`) through `components/chat/skillSlashCommands.ts`. The composer `$` menu (`skillMention` capability) and `@` file menu (`explorerSearchFiles`) share one trigger menu (`chat/TriggerMenu.tsx`, `chat/composerTriggers.ts`, PAN-5662).

Held kickoff (PAN-4499): `pan handoff --hold` launches the successor's session without delivering its kickoff; the text sits on `conversations.held_kickoff` (`src/lib/overdeck/conversation-kickoff-store.ts`) until `GET`/`POST /api/conversations/:name/kickoff` (`src/lib/overdeck/conversation-kickoff.ts`) claims and sends it exactly once — the only path that does. An ended held conversation renders `HeldHandoffView.tsx` (focus, cwd, handoff doc, Start, Archive, no Resume) instead of "no saved history"; Start POSTs the door, which relaunches the session (PAN-4596). Full mechanism: `docs/FORKS.md`.

SageOx (PAN-2444, PAN-4852): the `sageox` skill pack (sourced from the `eltmon/ox` fork, off by default) is also the opt-in for session capture. `pan skills pack add|update|sync sageox` builds `ox` and its Claude Code and Codex adapters into `<packdir>/<commit>/bin/` (`src/lib/skill-packs/ox-build.ts`); launches, hooks and doctor resolve only that binary (`binary.ts`). `src/lib/sageox/launch.ts` runs inside `pan skills launch-settings` for Claude Code and Codex: when the pack resolves on and the built `ox` answers `ox host-contract --json` with `overdeck-host/1` (`probe.ts`), it places the project's stored binding (`binding.ts`, created by `pan skills pack sageox link`, `link.ts`) into the git root's `.sageox/` and hides it through `src/lib/git/worktree-exclude.ts` (`placement.ts`), then merges the host-managed env and six `ox agent hook` entries into the `--settings` JSON, or writes six pre-trusted hooks into the agent's `CODEX_HOME` (`codex-hooks.ts`); otherwise it warns once and excludes the pack from the mount. When the pack resolves off, the launch removes a placed binding. Every merge door runs `evaluateRepoMergeGuards` (`src/lib/cloister/repo-merge-guards.ts`), which refuses a PR touching `.sageox/` unless the project committed its binding (`merge-guard.ts`; `pan skills pack sageox commit`, `commit.ts`). Uploads are a per-project `sageox_upload` flag in `projects.yaml` (`config.ts`); `pan doctor` reports the built binary (`doctor-sageox.ts`). Fork contract and ledger: `docs/SAGEOX-FORK.md`.

gstack (PAN-4727): the `gstack` known pack uses the `gstack-runtime` adapter. `skill-packs/gstack.ts` is the skill map (classes, unknown names excluded as unreviewed); `skill-packs/render.ts` runs the `eltmon/gstack` fork's pack mode (`bash setup --pack-root <render> --pack-state-root <state>`) only in the CLI write paths (`add`/`update`/`sync`), never at launch. Mounts copy skills from `~/.overdeck/packs/gstack/render/<commit>/`; gstack state lives in `packs/gstack/state/` via a marker file, not launch env. `pan skills pack remove` sweeps mounts, launch links and Codex plugin caches (`mount.ts` `removePackFromMounts`). The optional browser runtime (PAN-4730): `skill-packs/browser.ts` runs the fork's `bash setup --pack-browser <render> --pack-browser-cache <packs/gstack/browser>` after a second consent (`pan skills pack browser gstack on`, recorded as `browser: true` in the registry); the catalog derives readiness from `<render>/.gstack-pack-browser.json`, and the `browser`/`browser-opt-in` skills mount only when it is ready. Launches never build; they warn when consent is recorded but the runtime is missing.

## Session Vault (PAN-2609, standalone)

`src/lib/vault/**` + `src/cli/commands/vault/**` (`pan vault`): encrypted off-machine
storage and cross-machine resume. `settle.ts` appends transcript chunks and a `Settlement`
to a CAS'd record through `VaultStore` (`store/dir.ts`, `store/git.ts`); `adopt.ts` +
`materialize.ts` resume elsewhere. Must stay importable without the dashboard, Effect or
terminal backends (`tests/unit/lib/vault/import-graph.test.ts`). PAN-4329 adds
`wip-capture.ts` / `wip-apply.ts`: encrypted git-bundle snapshots of uncommitted code on
`Settlement.wip`. Dashboard consumer (PAN-4307, verified 2026-10-01): `open.ts` `openVaultContext()`
resolves config/key/store into a tagged state and prints nothing; `src/dashboard/server/services/vault-service.ts`
runs every dashboard vault operation through one queue (`enqueueVaultOperation`) plus the sync loop
(primary dashboard only, or `OVERDECK_VAULT_IN_PEER=1`); `routes/vault.ts` + Settings → Session Vault.
PAN-4647: `vault-agent-subjects.ts` also lists pipeline agents inside their tracking window, so
the settle poller auto-saves work/review/test/plan transcripts, not just managed conversations.

## Pull requests on conversations and issue rows (PAN-3822, PAN-4457)

`conversation_pull_requests` (overdeck.db) links PRs to conversations; door
`src/lib/overdeck/conversation-pull-requests.ts`. The sweep
`services/pull-request-sync-service.ts` (primary dashboard, boot +30 s, 60 s)
inserts `branch` links via `resolveConversationBranch` (`conversation-branch.ts`)
and refreshes snapshots; links are never deleted, only dismissed. `pan done` /
`review-artifacts.ts` write `created` links. The issue's own view (tab Changes,
`issue-detail/IssueMergeFacts.tsx`) and left-column workspace rows (`frame/WorkspacesSection.tsx`) read the issue's PR
from `DerivedIssueState.pr`, not from links; the conversation list's badge
(`primitives/PullRequestBadge.tsx`) reads the effective link.

Conversation-message delivery (`handleConversationMessage`,
`src/lib/overdeck/conversation-message.ts`) refuses an `ended` conversation with
422; callers resume first via `handleConversationResume`
(`conversation-runtime.ts`). Deacon-lite runs in the forked `deacon.js` child and
reaches the dashboard only over internal HTTP, so work that resumes or messages
conversations belongs in a dashboard service like the PR sync sweep. PAN-4640
added `conversation_schedules` and `services/conversation-schedule-service.ts`
on that pattern.

## Scheduled messages (PAN-4641)

`conversation_scheduled_messages` (overdeck.db) holds operator messages that wait
for a Claude Code usage limit to reset; door
`src/lib/overdeck/conversation-scheduled-messages.ts`. The tick
`src/lib/overdeck/scheduled-message-delivery.ts` acts on each conversation's head
row (resume if ended, defer on a choice menu, paste through
`handleConversationMessage`, then confirm or re-arm from the transcript). It is
hosted by `services/scheduled-message-patrol.ts` in the dashboard process, not the
Deacon child, because the delivery and resume doors live there (60 s, skips peer
dashboards, a frozen Deacon and `OVERDECK_DISABLE_SCHEDULED_MESSAGES=1`). Reset
times come from `conversation-usage-limit.ts` and `limit-reset-text.ts`.

Usage-limit hold (PAN-5856): `services/usage-limit-hold.ts` (primary dashboard
only, pure rules in `src/lib/usage-limit-hold.ts`) reads every live Claude Code
agent and conversation pane every 30 s and holds the sessions stopped at the
usage-limit menu. It answers "Stop and wait for limit to reset" and sends a
continue message, automatically after the reset for agents, the Flywheel and
lanes, and for everything on **Resume all now**; a conversation with a queued
scheduled message gets it through `deliverScheduledHeadNow` in the tick module.
Routes `GET /api/usage-limit-hold`, `POST /api/usage-limit-hold/resume-all|stop`;
the frontend shows one Needs-you row (`UsageLimitHoldCard`).
PAN-6057: the hold covers every harness with a detection kind
(`usage-limit-hold-sources.ts`: `pane-menu`, `transcript`, `pane-text`), keys
entries by `limitKey`, continues conversations too when `usage.auto_continue`
is on (per-entry `POST /api/usage-limit-hold/:id/auto-continue|resume`, cancels
persisted by `usage-limit-hold-store.ts`), and notifies once per new hold.
`services/plan-usage-alerts.ts` turns `plan_usage.changed` into near-limit and
used-up activity entries; `services/idle-compaction.ts` is the opt-in
before-cache-expiry `/compact` patrol; `routes/conversation-compact-send.ts` is
the compact-and-send door. The frontend reads the hold for the limit card,
Limited row marks and toasts (`lib/useUsageLimitHoldEntry.ts`).

## Conversation triage: settle and snooze (PAN-4639)

`conversations.settled_at` / `settle_reason` (`manual` | `merge` | `idle`) /
`snoozed_until` (epoch ms) are read and written only through
`src/lib/overdeck/conversation-triage-store.ts`; the write route is
`POST /api/conversations/triage` (`routes/conversation-triage.ts`). Settling is
display-only: the session keeps running. An expired snooze is not cleared
server-side; the client derives Inbox from `snoozed_until <= now`. Sections
(Needs you / Inbox / Snoozed / Settled) are a pure client rule decided on the
tree root (`CommandDeck/conversation-triage.ts` `sectionOf`, nesting from
`conversation-tree.ts` `displayParentId`). Automatic settling: on merge is
PAN-4653; on idle is PAN-4655 (`src/lib/overdeck/conversation-idle-settle.ts`,
run by `services/conversation-idle-settle-service.ts`; unsettle and unsnooze
write `idle_reset_at` to restart the clock; setting
`conversations.auto_settle_idle_days`, default 3). PAN-7712: a person's message
wakes any settled thread at delivery (`withMessageOrigin` →
`conversation-wake.ts`). `conversation-settle-pass.ts`, run every 60 s by
`services/conversation-settle-service.ts`, wakes a thread when another message
started 2 minutes of work, and settles one on merge only when all its PRs are
finished and nothing goes on in it. Its rules are in
`docs/DASHBOARD-ARCHITECTURE.md`, "Waking and settling on merge".

## Dashboard auth (verified 2026-11-01)

No per-route auth middleware; two global gates plus opt-in route checks (`rejectUnauthorizedDashboardRequest`, `rejectUnsafeDashboardMutationRequest` in `routes/dashboard-auth.ts`). `resolveDashboardCredential` is the one credential check: internal token, the root-derived `overdeck_session` cookie, or an `odk_` registry credential from `src/lib/access-tokens.ts` (`~/.overdeck/access-tokens.json`; PAN-3762 paired devices, `kind: 'device'`; PAN-4645 linked machines, `kind: 'machine'`, which resolve only inside a secure channel whose proved key matches the record: `resolveDashboardCredential(headers, channel)`, channel marker from `channel-peer.ts`). `remote-request-gate.ts` is a global middleware requiring a credential on `/api/*` and `/events/*` unless allowlisted or a loopback peer; `ws-auth.ts` `authorizeDashboardUpgrade` gates every `/ws/*` upgrade. The session mint alone trusts `isLoopbackPeer` (off under `dashboard.require_token_mint`, read by `src/lib/remote-access/config.ts`). The server binds `0.0.0.0` (`HOST` overrides; the desktop app's embedded server binds `127.0.0.1`, `src/lib/dashboard-bind-host.ts`). PAN-2351 adds scoped `kind: 'token'` credentials enforced at both gates from one route-scope table (`route-scopes.ts`, default `admin`). PAN-4645 adds the secure channel: `channel-listener.ts` demuxes a `0x00` first byte on the dashboard port (and `/ws/link`) into a Noise channel handed to the HTTP server; `channel` requests are never loopback; `/ws/rpc` gets a scope-restricted RPC group for non-admin credentials (`ws-rpc-auth.ts`); `require_token_mint` is on whenever remote access exists (`remote-access/config.ts`). Machine identity is `src/lib/environment-identity.ts`. PAN-630 adds teammate **member credentials** (`kind: 'member'` records with `memberUserId`, `memberLogin`, `orgId` and no scopes, minted by exchanging a member pairing code from the Team section's `…/team/dashboard-access` route): `team-member-fence.ts` (`MEMBER_ROUTES`) keeps them to the six `/api/team/*` member routes (`routes/team-member.ts`) and the `/ws/terminal` upgrade (`ws-terminal-member.ts`), each judged by the pure `authorizeWorkspace` in `team-access.ts` (live deps `team-access-live.ts`) against the membership snapshot in `services/team-membership.ts` (A3 every 30 s, 503 after 90 s stale); every member mutation and refusal appends to `~/.overdeck/logs/team-audit.jsonl` through `src/lib/teams/team-audit.ts`. PAN-6520 raises the member routes to nine with the shared queue (`routes/team-queue.ts`: `…/queue`, `…/issues/:issueId/answer`, `…/issues/:issueId/owner`), all judged by `services/factory-queue.ts`, which keeps task ownership in `~/.overdeck/team-ownership.json` (`src/lib/teams/work-ownership.ts`, primary process only) and also gates the host operator's answers on shared projects. PAN-6521 raises the member routes to sixteen with team notes, the Team inbox and presence (`routes/team-social.ts`), judged by `services/factory-social.ts`, which keeps notes in `~/.overdeck/team-notes.jsonl` and follows, pins, snoozes and notifications in `~/.overdeck/team-social.json` (`src/lib/teams/team-social.ts`, primary process only), and opt-in presence in memory (`services/team-presence.ts`); no agent door reads notes. See `docs/DASHBOARD-AUTH.md`.

## Agent MCP tokens and self routes (PAN-4927 epic)

Agent tokens are `kind: 'token'` access-token records with `agentId`, `agentKind` (`agent` | `conversation`) and `role` (W-TOK1, `src/lib/mcp/agent-token.ts`; scopes per role in `AGENT_TOKEN_SCOPES`: work/worker/plan/flywheel get `operate`, review/test/ship stop at `tell`, conversations add `approve`; never `admin`). `src/lib/mcp/server.ts` `visibleTools` lists a tool only when the token holds its `scope`, and `audience: 'agent'` tools only to agent tokens (W-MCP1), and hides `fencedForIsolated` tools from an isolated agent token (PAN-6304). Self routes live under `/api/self/` in top-level route files: `src/dashboard/server/self-caller.ts` turns the credential into a `SelfCaller` (403 `not-an-agent-token`, 404 `agent-gone`); `services/self-job-argv.ts` is the closed `pan` verb table and the only argv builder; `services/self-jobs.ts` runs jobs with `execFile` in the caller's workspace with only the caller's identity env and holds them in memory; `routes/self-jobs.ts` serves `GET /api/self/jobs/:id[/wait]` (waits cap at `WAIT_CHUNK_MS` = 50 s and answer `running` + `next`). W-SELF2 (PAN-4937) adds `routes/self-workflow.ts` (`POST /api/self/tasks/{claim,done,block}`, `/api/self/done`, `/api/self/handoff`, `/api/self/worker-report`). Agent-only tools are `src/lib/mcp/tools-self.ts` `SELF_TOOLS`. Docs: `docs/DASHBOARD-AUTH.md` "`/api/self/*`", `configuration/mcp.mdx` "Agent-only tools".

## Webhook triggers (PAN-4648)

`src/lib/triggers/`: `store.ts` is the door for `~/.overdeck/triggers.json` (0600; URL secrets kept as SHA-256 only), `signatures.ts` checks GitHub/Stripe HMACs over raw bytes, `envelope.ts` wraps the body as nonce-fenced external data (44 KiB inline), and `deliver.ts` runs secret → signature → rate limit → pending-input hold → message or create door through injected deps. `POST /hooks/:id/:secret` (`routes/trigger-hooks.ts`) is outside `/api`, so the gate passes it by path; `/api/triggers` (`routes/triggers.ts`) manages triggers; `pan triggers` writes the store directly. A `jira` target (PAN-6508) skips the envelope: after the rate limit, `deliver.ts` hands the raw body to `deps.delegateJira`, whose handler is `services/factory-jira.ts` (with `jira-delegations.ts`, `jira-comments.ts` and `jira-mirror-service.ts`). A request carrying `Tailscale-Funnel-Request` reaches only `POST /hooks/*`, plus the nine public MCP surfaces in `PUBLIC_MCP_SURFACES` (`src/lib/mcp/public-mcp.ts`) while `mcp.public.enabled` is on (PAN-4947; rate limit and audit in `public-mcp-funnel.ts`, switch routes in `routes/mcp-public.ts`): the gate 404s everything else, the mint and `/ws/*` refuse it. A request on a relay-tagged socket (`src/dashboard/server/public-ingress.ts`, the overdeck.ai MCP relay, PAN-5492) reaches only those nine surfaces, and only while the relay switch is on (`isPublicIngressOpen('relay')`), whatever headers it carries; `setupRelayIngressGuard` (`relay-ingress-guard.ts`, the first raw Node handler) refuses its upgrades with 403. A relay stream that arrived with `open.via: "gateway"` (the shared address `mcp.overdeck.ai`, PAN-6240) is tagged `via: 'gateway'` and is `gateway` ingress: the same rules, plus `mcp.public.relay.shared` (`isPublicIngressOpen('gateway')`), and `/mcp` accepts there only tokens of sign-ins registered through the gateway (`gatewayBindingRefused`). Docs: `configuration/triggers.mdx`, `docs/DASHBOARD-AUTH.md`, `docs/MCP-RELAY.md`.

## Conversations across machines (PAN-4650)

Owner side: `src/lib/anywhere/shared-conversations.ts` builds the shared list (`GET /api/machines/conversations`, switch in `anywhere-settings.ts` / `anywhere.json`); `routes/conversation-pull.ts` + `services/conversation-release-service.ts` release a conversation (settle into a transfer store via `src/lib/vault/transfer-pack.ts`, `settle({ index })`), undo and reclaim; `src/lib/overdeck/conversation-release.ts` is the `released_to` / `pulled_from` door and the 409 write refusal every write door calls; `link-fence.ts` refuses agent actors; `ws-forward.ts` + `forward-ports.ts` serve port forwards; `routes/conversation-preview-ports.ts`. Viewer side: `src/lib/overdeck/linked-conversations.ts` (the `linked_conversations` cache door), `services/linked-conversations-sync.ts` (connect + heartbeat hash), `linked-conversations-merge.ts` + `services/conversation-list-merged.ts` (the merged list), `linked-conversation-proxy.ts` (`/api/conversations/@<machine>/…`; after the owner answers 2xx to an archive it drops that row from the cache, PAN-4918), `ws-linked.ts` (`/ws/linked/<env>/rpc|terminal`), `services/conversation-pull.ts` (the Pull here job), `services/port-forwards.ts`, `routes/linked-open.ts` + `services/open-remote.ts` (remote-SSH editor). Frontend: `lib/linkedConversation.ts`, `chat/ConversationMachineBanner.tsx`, `chat/PullHereDialog.tsx`, `chat/OpenPreviewPopover.tsx`, `CommandDeck/LinkedConversationRow.tsx`. CLI: `pan conv pull|reclaim`, `pan tell @<machine>/<conv>`, `pan machines forward`. Docs: `configuration/linked-machines.mdx`, `docs/ANYWHERE-ARCHITECTURE.md`.

## Work across machines (PAN-4651)

Owner side: `routes/machines-work.ts` (the `/api/machines/work/*` doors: conversations, workers, issue start, projects; machine credential only, matched by git origin slug), `routes/agents/spawn-issue.ts` (the extracted `POST /api/agents` body), `src/lib/overdeck/conversation-provenance.ts` (`started_by_environment_id`, read by `link-fence.ts`), `routes/workers.ts` status/stop, `routes/machines-projects.ts` + `src/lib/projects/ignored-files.ts` (project source and git-ignored files), `services/machine-load.ts` + `src/lib/anywhere/machine-capabilities.ts` (load and tags in the heartbeat), `services/needs-you-feed.ts`, `services/issue-activity.ts`, `src/lib/costs/request-digest.ts` + `routes/costs-digest.ts`, `src/lib/settings-resolved.ts` + `routes/settings-resolved.ts`. Viewer side: `src/lib/anywhere/placement.ts` (pure D-19 rule) + `services/fleet-target.ts` (`fly` calls `services/fleet-fly-target.ts`'s `startFlyTarget` when the route passes a spawn context; without one, 400 `fly-unavailable`; `auto` falls back to it too when `remote.auto_fly` is on and nothing else fits — PAN-4743), `routes/fleet-work.ts` (`/api/fleet/placement|conversations|workers|issues/:id/start|machines`), `src/lib/agents/worker/remote-standin.ts` + `services/remote-worker-follower.ts` (stand-ins), `src/lib/anywhere/project-origin.ts` + `services/linked-projects-sync.ts` + `routes/fleet-projects.ts` + `services/fleet-add-project.ts`, `services/linked-needs-you-sync.ts` + `routes/fleet-awareness.ts` (Needs-You, search, issue activity), `routes/needs-you.ts` (this machine's Needs-You for tokens, PAN-4944), `services/fleet-usage-cache.ts` + `routes/fleet-usage.ts`, `routes/fleet-settings.ts` (Compare settings). CLI: `cli/commands/worker-remote.ts`, `delegation-push-check.ts`, `start-machine.ts`, `machines-who.ts`, `machines-add-project.ts`, `config-set.ts`. Frontend: `newConversation/MachineField.tsx`, `sidebar/OtherMachineProjects.tsx`, `sidebar/AddProjectToMachineDialog.tsx`, `palette-fleet-hits.tsx`, `costs/FleetUsagePanel.tsx`, `Settings/anywhere/CompareSettingsDialog.tsx`. MCP: `src/lib/mcp/tools-{read,write,approve}.ts` use the fleet routes. Docs: `configuration/linked-machines.mdx`, `docs/ANYWHERE-ARCHITECTURE.md` "Work across machines".

Machines and apps of somebody else (PAN-7886): the owner says whose a peer is (`services/peer-owners.ts`, table `peer_owners`), `foreign-peer-fence.ts` lets a foreign one read and holds its messages, answers and starts, and `services/peer-door.ts` + `routes/peer-door-layer.ts` keep them in "To approve" and run them after the yes.

Gauntlet lanes across machines (PAN-4638): home keeps the run rules in `src/lib/lanes/launch.ts` (`deps.remote` / `resolveMachine`) over `src/lib/lanes/lane-rows.ts` (`listAllLaneRows`: local lane rows plus stand-ins, cwd key `<environmentId>:<cwd>`) and `src/lib/lanes/remote-lanes.ts` (the stand-in store `~/.overdeck/remote-lanes/<name>/{lane,mirror,archived}.json` and the `lane-link.json` critic sidecar); `routes/lanes.ts` resolves `machine` and adds `POST /api/lanes/:name/stop` and the remote reap; `services/remote-lane-follower.ts` mirrors the owner's status and reports. Owner side: `routes/machines-work-lanes.ts` (`/api/machines/work/lanes`, `…/:name/status`, `…/:name/reap`) runs `src/lib/lanes/owner-launch.ts` (`launchOwnedLane`). Views, pairing (by name) and waits: `src/lib/lanes/views.ts`, `pairing.ts`, `wait.ts`; nesting: `src/lib/overdeck/linked-conversations-merge.ts` (`remoteLanes`); lane list fields: `src/lib/lanes/lane-list-fields.ts` (`laneFieldsByRun`, PAN-5005), stamped on remote rows via `RemoteLaneEntry.fields`. CLI: `cli/commands/lane.ts`. Docs: `reference/lanes.mdx` "Lanes on other machines", `docs/ANYWHERE-ARCHITECTURE.md` "Gauntlet lanes across machines".

## Agent MCP: agent tokens and self routes (PAN-4927: W-TOK1, W-MCP1, W-SELF1)

The MCP tool module is `src/lib/mcp/` (`server.ts` `ALL_TOOLS` = read, write, schedule, PR, approve, self, delegate, lane and order-book tools (`tools-orders.ts`); `visibleTools` filters by each tool's `scope` and `audience` and hides `fencedForIsolated` tools from an isolated agent token (PAN-6304)). An agent token is a `kind: 'token'` access-token record with `agentId`/`agentKind`/`role`, minted and revoked by `src/lib/mcp/agent-token.ts` (`ensureAgentMcpToken`, `revokeAgentMcpTokens(agentId, { agentKind, dir })`; plaintext only in `<owner dir>/mcp-token`, 0600; launches mint through `prepareClaudeOverdeckMcp`/`prepareCodexOverdeckMcp` in `src/lib/mcp/agent-injection.ts`, W-INJ1-3). Self routes live under `/api/self/` in top-level `routes/self-*.ts` files; `src/dashboard/server/self-caller.ts` (`selfCallerFromCredential`) turns the token into the caller (403 `not-an-agent-token`, 404 `agent-gone`). CLI-backed operations run as in-memory jobs (`services/self-jobs.ts`, closed verbs in `services/self-job-argv.ts`) awaited in 50 s chunks (`WAIT_CHUNK_MS`, `routes/self-jobs.ts` `parseWaitTimeoutMs`). OAuth 2.1 sign-in for `/mcp` (PAN-4945): `src/lib/mcp/oauth-flow.ts` (levels, PKCE, authorize-request validation) and `oauth-service.ts` (approvals, codes, refresh rotation) back `routes/mcp-oauth.ts` and `routes/mcp-oauth-admin.ts`; the dashboard's Needs-you card and the Settings → Access Tokens → Sign-ins list (PAN-4946) are `components/McpSignInCard.tsx` and `Settings/anywhere/McpSignInsList.tsx`, fed by `anywhereApi.ts`'s `fetchMcpSignInApprovals`/`loadMcpSignIns`/`decideMcpSignIn`/`revokeMcpSignIn`. Docs: `configuration/mcp.mdx`, `docs/DASHBOARD-AUTH.md` "`/api/self/*`".

Overdeck connector (PAN-4927 W-CONN1/W-CONN2): the machine side is `src/dashboard/server/connector-pairing.ts` (in-memory pairing intents by pairingId) and `routes/connectors.ts` (`/api/connectors/{pairing,exchange,self}`, list and revoke; `kind: 'connector'` records bound to the connector's link key, resolving only inside its link channel). The pairing string helpers are `packages/contracts/src/connector-pairing.ts`. The connector process (`pan mcp connector connect|login|pair|serve|status|logout`, PAN-4950; `connect` is PAN-5069's one resumable command for bots, ending in an `OVERDECK_CONNECT <json>` status line from `connect-output.ts`) lives in `src/lib/mcp/connector/` with CLI registration in `src/cli/commands/mcp-connector.ts`; it keeps its own home (`OVERDECK_CONNECTOR_HOME`, default `~/.overdeck-connector`), never touches `~/.overdeck`, joins the directory as a `platform: 'node'` client and reaches the machine through `RtcTransport` + `linkFetch` with its own `LinkRouteSource`. Fleet spawn routes admit a connector for this-machine targets only (403 `connector-local-only`). Docs: `configuration/bots.mdx` (bot guide and connector), `cli/mcp.mdx` (command reference).

Secret requests (PAN-4941, W-SEC1): `services/agent-requests.ts` is the agent request store (in memory, written through to `overdeck.db` `agent_requests` by the door `src/lib/overdeck/agent-request-records.ts` and reloaded on first use, PAN-5986; peer dashboards stay memory-only) (kinds `secret` and, from W-LINK1, `machine-link`; lazy expiry, owner-only waits) plus `writeAgentSecretFile` (`<owner dir>/secrets/<NAME>`, 0600 in 0700). `routes/self-requests.ts` serves the agent side (`POST /api/self/secret-requests`, `GET …/:id/wait`; MCP tools `request_secret`/`secret_wait` in `src/lib/mcp/tools-self.ts`); `routes/agent-requests.ts` serves the operator side (`GET /api/agent-requests`; root-only `POST …/:id/secret` and `…/decline`, no scope row). `revokeAgentMcpTokens` deletes `secrets/`. Frontend: `useDecisions` (`secretRequest` kind) and `components/AgentRequestCard.tsx`.

Machine-link requests (PAN-4942, W-LINK1): the same store's `createMachineLink` (24 h expiry, same-hint dedupe, the shared limit of 20; `result.machine`). Agent side in `routes/self-requests.ts` (`POST /api/self/machine-link-requests`, `GET …/:id/wait`; each wait route answers only its own kind) with MCP tools `link_machine`/`link_machine_wait` in `src/lib/mcp/tools-self.ts`; operator side adds root-only `POST /api/agent-requests/:id/linked` (reads only `environmentId`, finds the active link via `src/lib/anywhere/link-store.ts` `listLinks`, label from the link record) and `…/decline` for either kind. Frontend: `useDecisions` `machineLink` kind, `AgentRequestCard` `MachineLinkRequestBody`, and `Settings/anywhere/anywhereDialogStore.ts` `agentRequestId`, which `AnywhereDialogHost` hands to `LinkMachineDialog` to post the resolve (`machinesApi.markAgentRequestLinked`).

## Color themes (PAN-4644, PAN-4659, PAN-4660)

Model and built-ins (`overdeck-dark`, `overdeck-light`; read-only, full terminal palette, no `ui`/`syntax`) live in `packages/contracts/src/color-theme.ts` (`normalizeColorTheme`, `effectiveTerminalPalette`, `slugifyThemeId`, `RESERVED_COLOR_THEME_IDS`). User themes are `~/.overdeck/themes/<id>.json` via `src/lib/color-themes/store.ts` (read fresh on every list; `saveColorTheme` is create-only — `claimThemeFile` uses `link()` and suffixes `-2`, never overwrites; `updateColorTheme` is the in-place counterpart — temp file + `rename()`, refuses built-in/reserved ids). Selection is `ui.color_theme.{light,dark}` in `config.yaml` (`selection.ts` read, `selection-write.ts` write door); `terminal-background.ts` feeds the tmux `window-style` stamp for new sessions only. VS Code import: `vscode-import.ts` maps one theme JSON(C); `.vsix` packages (PAN-4659) are read in memory by `zip-reader.ts` and every contributed theme is mapped by `vsix-import.ts`; the preview route returns a `themes[]` array and writes nothing. Routes: `src/dashboard/server/routes/color-themes.ts` (`GET /api/color-themes`, `PUT …/selection`, `POST …/import/preview`, `POST /api/color-themes`, `PUT /api/color-themes/:id`). Frontend: `hooks/useColorTheme.ts` (zustand; `applyUiTokens` writes the `ui` subset as inline styles on `<html>`, never signal/state tokens; `reconcileFromServer` refetches and re-applies; `updateTheme` PUTs then reconciles), `lib/uiTokenStyles.ts` (pure `uiTokenStyles(theme)`, shared by `applyUiTokens` and the editor preview), `lib/colorThemeEditor.ts` (pure draft model: `createDraft`/`setEdit`/`revertEdit`/`draftToFile`/`pickerValue`), `lib/syntaxTheme.ts` (content-hashed Shiki theme names), consumers `XTerminal.tsx`, `chat/ChatMarkdown.tsx`, `chat/MarkdownFileLink.tsx`; UI in `Settings/sections/ColorThemeSection.tsx` (theme list, Duplicate-and-edit/Edit entry points) + `ColorThemeImportPreview.tsx` + `ColorThemeEditor.tsx` + `ColorThemeEditorPreview.tsx`. Docs: `configuration/appearance.mdx` "Color themes".

## Shared Sessions in the dashboard (PAN-4473, PAN-4474, PAN-4475, PAN-4476, PAN-4477)

Host: `src/dashboard/server/services/share-host.ts` (`ShareManager`: rooms, host socket, the 0600 record door `src/lib/sharing/share-record.ts`) and `routes/shares.ts` (`/api/shares*`); one `PeerHub` per live share in `src/dashboard/server/sharing/peer-hub.ts` (werift peers, six channels, the host-admitted content gate) with `conversation-bridge.ts` (Claude JSONL → `SharedMessage`) and `channel-writer.ts` (backpressure); slice 5 (PAN-4476) adds `draft-board.ts` (per-author LWW drafts, 200 ms relay) and `submit-queue.ts` (strict-FIFO prompts, one per agent turn, through the `handleConversationMessage` door); `POST /api/shares/:code/prompts` queues host sends. A guest's prompt waits at the approval gate before that queue, and a team member's start, message and answer wait there too (PAN-7885: `services/shared-session-door.ts`, `services/team-door.ts`, `routes/team-door-layer.ts`); a member's `/ws/terminal` is read-only (`ws-terminal-member.ts`). Slice 6 (PAN-4477) adds `terminal-bridge.ts` (a watching viewer's read-only terminal from a Herdr observe stream or a tmux PTY hub listener, via `pty-hub-attach.ts`). Viewer: `services/share-join.ts` + `routes/joins.ts` (join socket, SSE to the browser); browser peer and page in `frontend/src/components/chat/sharing/` (`webrtc-viewer.ts`, `useSharedJoin.ts`, `SharedConversationView.tsx`, `ShareDialog.tsx`, `SharingLobbyPanel.tsx`, `SuggestionList.tsx`, `SharedTerminalView.tsx`). Wire types in `packages/contracts/src/sharing.ts` (type-only, import-free), runtime helpers in `sharing-wire.ts`. Docs: `docs/SHARED-SESSIONS.md`, `configuration/shared-sessions.mdx`.

Needs-you push (PAN-2354): the pure classifier `src/lib/push/classify.ts` (keys `auq:`/`plan:`/`perm:`), the rising-edge dispatcher `src/lib/push/dispatcher.ts` (in-memory dedup, 6-per-minute limit, providers `webpush-provider.ts`, `ntfy-provider.ts`, `native-provider.ts`), run only in the primary dashboard by `services/needs-you-push-service.ts`; routes in `routes/push.ts`; Settings UI `Settings/anywhere/PushPanel.tsx` (Settings → Anywhere → Phone notifications). PAN-5111: delivered pushes and resolutions append to `~/.overdeck/logs/push-sent.jsonl` through `src/lib/push/push-history.ts`; answer doors write in-memory notes (`src/lib/push/operator-answers.ts`) that resolve a departed key `answered`; `GET /api/push/history` feeds `Settings/anywhere/RecentNotifications.tsx`. Fleet Needs-You adds `unreachable` from `linked-needs-you-sync.ts` `failureFor`, shown by `UnreachableMachineCard.tsx` and the phone row. Docs: `configuration/push-notifications.mdx`.

## File explorer (PAN-5183 epic)

Server: `src/dashboard/server/services/explorer/` (roots `project:`/`issue:`/`workspace:`/`knowledge:` (read-only OKF bundle, PAN-6388)/`target:` (read-only project target or `--target-path` scratch row, PAN-6653), path safety, read, git, search, write, trash, watcher child + supervisor), reached through the 15 `pan.explorer*` RPC handlers in `ws-rpc-explorer.ts` (including `pan.explorerCodeLink`, a file's portable code link, PAN-6657) and the download/upload routes in `routes/explorer.ts`. Client: `src/dashboard/frontend/src/components/explorer/` (`ExplorerPane`, code pane under `code/`, viewers, file actions). A `project:` root never writes the primary checkout: the server refuses its writes with `EDIT_WORKSPACE_REQUIRED`, and `pan.explorerBeginEdit` (the edit-workspace door) is the only way to make one writable. See `docs/DASHBOARD-ARCHITECTURE.md` "File explorer server".

## GitHub state, the network door and kept answers (PAN-7396, PAN-7419)

One reader in the primary dashboard (`src/lib/github-state/reader.ts`, wired in `src/dashboard/server/services/github-state-service.ts`) sends the pulse, one GraphQL request about up to 30 tracked repositories that are due, each at the pace of its check plan (`pulse-plan.ts`). Consumers ask `gitHubLocalState()`; `null` means "not known". The Deacon holds a copy over `GET /api/github/local-state` (`remote-local-state.ts`). Every GitHub request passes `networkCall` (`src/lib/network/network-call.ts`) in a lane: `foreground`, `pulse` or `background`. Answers that survive a restart live in `~/.overdeck/github-quota/kept-*.json` through `src/lib/kept-answers.ts`, each under a mark, one writing process per file; actions still read GitHub live. Docs: `docs/GITHUB-STATE.md`.

<!-- last-verified: 2026-11-04 -->
