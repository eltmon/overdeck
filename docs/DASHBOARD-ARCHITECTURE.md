# Dashboard Server Architecture (Effect + Raw WebSocket)

> Moved from CLAUDE.md (2026-08-07).


The dashboard server uses **Effect.js** for HTTP routes and structured RPC, plus a
**raw WebSocket** endpoint for terminal streaming.

**Server structure** (split from old 15K-line monolith in PAN-428):
- `src/dashboard/server/main.ts` — entry point, dual-runtime (Bun dev, Node prod)
- `src/dashboard/server/server.ts` — Effect HTTP server, route composition, layers
- `src/dashboard/server/server-bind.ts` — bind retry on `EADDRINUSE`, and the startup request hold: Effect's server listens before `HttpRouter.serve` attaches its handler, so `holdRequestsUntilServed` queues requests that arrive in that gap and replays them to the handler of the app. That is the first `request` listener added after the server listens: Effect 4.2 adds one of its own before that, which stays silent while another listener is there (PAN-4551). If none attaches within 120 s, held and new requests get `503` with `Retry-After: 5` until one does.
- `src/dashboard/server/ws-rpc.ts` — Effect RPC over WebSocket at `/ws/rpc`
- `src/dashboard/server/ws-terminal.ts` — raw WebSocket terminal at `/ws/terminal`
- `src/dashboard/server/routes/` — ~60 route modules plus domain subdirs (agents/, misc/, resources/, specialists/, workspaces/)
- `src/dashboard/server/services/*.ts` — domain services (cache, agent enrichment, TTS runtime/playback, etc.)
- `src/dashboard/server/event-store.ts`, `read-model.ts` — event store and in-memory read model, at the server root

**Deacon child process** (PAN-3922):
- The dashboard forks `dist/dashboard/deacon.js` (`src/dashboard/server/deacon-main.ts`) through `services/deacon-supervisor.ts`. Cloister and deacon-lite run only in that child, never in the dashboard process.
- IPC, parent to child: `{type:'patrol'}` (run one patrol now) and `{type:'reload-config'}`. Child to parent: `{type:'patrol-done', at, error}` after every completed deacon-lite tick, scheduled or manual.
- Activity rows (PAN-7974): the child sends its rows and spoken messages to the dashboard through its HTTP client (`src/lib/cloister/deacon-event-client.ts`), which `deacon-main.ts` installs as the activity provider. `initEventStore()` never replaces an installed provider, so the child can open the database for a read and its rows still go through the client. A row that is written to the database directly reaches no page before the dashboard restarts.
- Dead-agent events (PAN-4300): each deacon-lite tick checks agents whose `state.json` says `running`. When one is absent from the backend inventory and the liveness oracle confirms it dead, the child emits `agent.heartbeat_dead` and then `agent.status_changed` with `status: stopped`, `previousStatus` set to the recorded status, and `hasLivePane: false`. It emits this pair once per death: it remembers the agent id and launch generation (`startedAt` + `lastResumeAt`) in memory and emits again only after the agent is seen alive, is resumed, or leaves the `running` list. `state.json` is not changed. Before it reports, the tick reads `readRecordedAgentStopAt` (`src/lib/overdeck/event-reads.ts`, PAN-5074) and skips an agent whose end is already recorded for its launch generation. Planning finalize and an operator stop or pause record a stop only as `agent.status_changed` with `status: stopped` and leave `state.json` at `running`; that stop counts when it is the agent's latest lifecycle event after deacon-lite's own reports are read past. A report deacon-lite already made for the launch also counts, unless this process has seen the agent alive since, so a deacon child restart does not report the same death again. `agent.stopped` (the supervisor's exit observation, which a crash also writes) never counts.
- The supervisor keeps the latest `patrol-done` report in memory, across child restarts. Nothing is written to disk.
- `GET /api/deacon/status` and `GET /api/cloister/status` compose `deaconLite` from that report: `running` is whether the child process is running, `intervalMs` is 60000, and `lastRunAt`/`lastRunError` are the relayed report.
- The `pan up` supervisor watchdog restarts the dashboard when `deaconLite.lastRunAt` is older than three intervals. A null `lastRunAt` never produces a verdict.

**Dropped connections** (PAN-7249): a peer that goes away must never end the process. An `error`
event without a listener is an uncaught exception, so every socket needs a listener for its whole life:
- `guardConnections(server)` (`src/lib/connection-guard.ts`) gives each accepted connection one that
  stays, and turns an upgrade handler that throws into a 500 for that connection only. Call it on
  every HTTP server of ours before anything else is attached. The dashboard (`installRawNodeHandlers`),
  the `pan up` supervisor and the localhost label proxy use it.
- Call `guardSocket` on a socket that reaches HTTP without the server's `connection` event
  (`channel-listener.ts`), and on each WebSocket a raw handler accepts: `ws` reports a malformed frame
  as an `error` event on the WebSocket.
- Give each outgoing socket its own `error` listener in the same tick it is opened, and keep it.
- The last net is in `AnalyticsService.installProcessExceptionHandlers` (`src/lib/telemetry/service.ts`),
  which `main.ts` calls at boot whether or not telemetry is on. `ECONNRESET`, `EPIPE` or `ECONNABORTED`
  from a socket is logged under `[connection-net]` with the socket's ports, the code that opened it,
  the last routes and the stack. The activity feed gets at most one row in 10 minutes. The process
  goes on. Every other uncaught error still ends it, and so does a broken pipe: our own
  stdout or stderr, or a child process's streams (`watchPipes`). The report writes to stderr, so to
  survive that error would repeat it without end. The net also gives up, and the process ends, when it
  catches more than 20 errors in one second. A `[connection-net]` line is a bug to fix at
  the socket it names, not a normal event.

**Crash record** (PAN-7249): an error that ends the dashboard is written to dashboard.log as
`[crash] <time> <cause> ended Overdeck <version> (pid, uptime):` with its stack, and to
`~/.overdeck/last-crash.json` (`crash-record.ts`). Both writes are synchronous, because the process is
ending. The next start puts the time, version and cause in the activity feed and then removes the
file. A killed process and one that runs out of memory leave no record, and neither does one that ends
because nothing reads its stdout or stderr any more, as when the desktop app quits.

**Heap limit** (PAN-5211): the dashboard runs with Node's default heap limit and sets no
`--max-old-space-size`. On the 62.6 GiB development host the default `heap_size_limit` was
4,144 MiB per isolate (main thread and each worker), measured on 2026-11-13. PAN-5211 bounds
retained parse state by design, so a cap adds no protection against that bug. A cap set too
low would turn a transient spike (a burst of large parses across the worker lanes) into an
out-of-memory crash, and that crash takes down every conversation view and the pipeline UI
at once. Revisit this if the steady-state heap passes 1 GiB. Idle reaping (below), not a heap
cap, bounds the memory of idle worker isolates (PAN-6437).

**WebSocket endpoints:**
- `/ws/rpc` — Effect RPC (PanRpcGroup): domain events, snapshots, replay. Uses typed Schema.
- `/ws/terminal?session=<name>` — Raw WebSocket: live PTY terminal streaming via `ws` library.
  Terminal data bypasses Effect RPC because the RPC serialization layer can't handle
  high-throughput binary-like terminal data reliably.
- `/ws/voice` — Raw WebSocket: microphone audio in, transcript events out.
- `/ws/autopreso` — Raw WebSocket: whiteboard element stream.
- `/ws/browser?tabId=<id>` — Effect route (`routes/browser-stream.ts`, PAN-6038): one server
  browser tab as JPEG frames (binary) plus JSON control, tab and prompt messages; viewer input
  back. Needs the `admin` scope. See [BROWSER-ARCHITECTURE.md](BROWSER-ARCHITECTURE.md#stream-protocol).
- `/ws/browser-devtools?tabId=<id>` — Effect route (`routes/browser-devtools.ts`, PAN-6049): the
  CDP relay for docked DevTools, between the DevTools frontend and the tab's page. Needs the
  `admin` scope. See [BROWSER-ARCHITECTURE.md](BROWSER-ARCHITECTURE.md#devtools-p13).

The server has one `upgrade` listener (`upgrade-dispatcher.ts`, PAN-7249). A raw WebSocket handler
registers a named route with `onUpgrade(server, { name, takes, handle })`. The first route that takes
the request is the only code that sees the socket; every other upgrade goes to Effect's handler, or
gets a 503 while that one is not attached yet. The MCP relay guard is the first route, so no other
handler sees a relay socket. Declare each new route in `RAW_NODE_HANDLERS` (`route-auth-policy.ts`), in
the same order. Do not add an `upgrade` listener or replace `server.on` for upgrades.

Every upgrade passes `authorizeDashboardUpgrade` (`ws-auth.ts`): trusted-or-absent
Origin, then session cookie or internal token — see [DASHBOARD-AUTH.md](DASHBOARD-AUTH.md).

**Terminal architecture** (`ws-terminal.ts` + `XTerminal.tsx`):
- Server: raw `WebSocketServer` with `noServer: true`, deferred PTY spawn (waits for
  client resize dimensions), `node-pty` spawns `tmux attach-session`
- Client: raw `WebSocket` API with a five-minute patient reconnect window from
  `terminalReconnectPolicy.ts`: delays are 1s, 2s, 4s, then a flat 5s.
- Reconnect state stays outside xterm scrollback in a status overlay; exhaustion keeps
  the terminal mounted and offers a manual Reconnect action.
- The close code is the server's answer, and the page repeats what it says
  (`lib/terminalCloseStatus.ts`, PAN-7454). Only a close without an answer reads "Connection lost":

  | Close | Text on the page | Retries |
  |---|---|---|
  | `1000` (the session stopped) | "Checking whether this session is still running…" | yes, the patient policy |
  | first `4404 session-not-found` | "Checking whether this session is still running…" | once, after 3 s (a respawn may bring the pane back) |
  | second `4404`, this terminal showed output before | "This session has ended." | no; **Try again** |
  | second `4404`, no output yet | "There is no terminal for this session." | no; **Try again** |
  | `4404 stale-terminal-handle` | "This tab's terminal is gone. Open the agent from its issue." | no |
  | `4503` (planned restart, sent by `handleShutdownSignal`) | "Dashboard restarting — reconnecting automatically…" | yes, the patient policy |
  | `4504` (Herdr did not answer, PAN-7053) | names Herdr as the backend that does not answer | yes, the patient policy |
  | `1006`, `1008` and any other | "Connection lost — reconnecting…" | yes, the patient policy |

  When the terminal is gone, the host adds a way out, such as **Open conversation** (`wayOut`).
  An open terminal stays when its session ends, and a fresh one attaches when that session runs again
  (`lib/useKeptTerminal.ts`).
- The session is an agent name. A saved Herdr handle (`term_…`) attaches to the agent whose live pane
  carries it; without one the server closes with `4404 stale-terminal-handle`.
- The server logs one line for every terminal it closes, with the session, the code and the reason
  (`closeTerminal` in `ws-terminal-close.ts`), except for its own planned restart.
- PTY waits for the tmux session to exist (`sessionExists` + respawn-pending waits) before spawning
- Attach uses a deterministic snapshot protocol: the server sends a `snapshot` control frame,
  the client acks `ready`, and only then does live data flow (`readyForLiveData` in XTerminal.tsx);
  unready clients are closed with `terminal-ready-timeout`. On a Herdr terminal the snapshot `data`
  starts with `\x1b[?2004h` (PAN-4557), because the client resets xterm before writing it.
- The Herdr bridge (`HerdrTerminalProcess`) opens `control` at attach with the client's own size
  (PAN-4582) — only a control attach resizes the PTY, and only control frames follow a later
  resize, so the viewer and the PTY stay in sync and long lines no longer clip. A second viewer of
  the same terminal gets its control attach refused and is served read-only from `observe` instead,
  at the size it opened with.
- App-level heartbeat (PAN-4434): a client that opts in with `?heartbeat=1` on the upgrade URL
  receives a `\u0000{"type":"ping"}` control frame every 20s from connection onward (across the
  attach/respawn wait) and must answer `{"type":"pong"}`; any inbound message resets the missed-interval
  counter, and two consecutive silent intervals end in `ws.terminate()`. Ping/pong client messages are
  dropped at the single `ws.on('message')` entry point before they can reach the PTY, the Herdr bridge,
  or any pending-input buffer. A connection without `?heartbeat=1` gets no heartbeat and is never
  terminated by it; `XTerminal.tsx` always opts in. A data frame is used instead of a protocol-level
  `ws.ping()` because proxies such as Cloudflare close an idle WebSocket after ~100s and treat a data
  frame as traffic more reliably than a ping frame. See `ws-terminal-heartbeat.ts` and
  `components/terminal/terminalControlFrames.ts`.
- Color themes (PAN-4644): `XTerminal.tsx`'s xterm palette comes from the active color
  theme — `useColorTheme((s) => s.terminalPalette(mode))`, recoloring a live terminal
  without remounting it when the selection changes. A new tmux session's `window-style`
  background is stamped from `resolveTerminalBackground()`
  (`src/lib/color-themes/terminal-background.ts`), which falls back to `TERMINAL_BG`
  on any error. Five routes under `src/dashboard/server/routes/color-themes.ts` serve
  the feature: `GET /api/color-themes`, `PUT /api/color-themes/selection`,
  `POST /api/color-themes/import/preview`, `POST /api/color-themes`, and
  `PUT /api/color-themes/:id` (in-place overwrite of a user theme; built-ins refused
  with 403). The import preview accepts a single theme `.json` or a `.vsix` package;
  `.vsix` archives are read in memory by `src/lib/color-themes/zip-reader.ts` (stored
  and deflated entries only) and mapped by `vsix-import.ts` (PAN-4659). See
  [appearance.mdx](../configuration/appearance.mdx) "Color themes" for the operator-facing
  picture.
- Shared Sessions host side (PAN-4473): `src/dashboard/server/routes/shares.ts` serves
  `GET /api/shares`, `POST /api/shares`, `POST /api/shares/:code/commands` and
  `DELETE /api/shares/:code`. They delegate to `ShareManager` in `services/share-host.ts`,
  which holds one host WebSocket per live room to the share service. The record file door and
  the share service HTTP client live in `src/lib/sharing/`. The host token stays on the
  server; the browser sees `ShareView`s only. See "Host side in the dashboard" in
  [SHARED-SESSIONS.md](SHARED-SESSIONS.md). PAN-4474 adds `src/dashboard/server/sharing/` —
  `peer-hub.ts` (one werift `RTCPeerConnection` per admitted viewer), `conversation-bridge.ts`
  (history backfill, then live append/update from `watchConversation`) and `channel-writer.ts` —
  wired into `ShareManager`. PAN-4475 adds the viewer side: `routes/joins.ts` (`/api/joins*`,
  `/api/share-probe`) over `services/share-join.ts` (`JoinManager`, one join socket per short
  code), and the frontend route `/#/shared/<code>` (`components/chat/sharing/SharedConversationView.tsx`,
  `webrtc-viewer.ts`). PAN-4477 adds the read-only terminal: `sharing/terminal-bridge.ts` streams
  a watching viewer's terminal from a Herdr observe stream or the tmux PTY hub, through the
  hub-listener seam in `pty-hub.ts` (`addHubListener`, `removeHubListener`) and
  `pty-hub-attach.ts` (`attachHubPty`, `subscribeToTmuxHub`, moved out of `ws-terminal.ts`); the
  viewer renders it in `SharedTerminalView.tsx`.
- Companion terminals (PAN-3974, PAN-3835): an OpenCode or Codex conversation's TERMINAL
  streams a separate `companion-<ownerSession>` terminal (a tmux session on tmux, a
  token-stamped Herdr pane on Herdr — PAN-5122) running `opencode attach` or
  `codex resume --remote` against the conversation's own runtime, opened through
  `POST /api/conversations/:name/companion-terminal/open|close`
  (`routes/conversation-companion-terminal.ts`) and rendered by `ConversationTerminalView.tsx`.
  The browser names only the conversation. See "Companion terminals" in
  [TERMINAL-BACKENDS.md](TERMINAL-BACKENDS.md).
- Conversation bookmarks (PAN-4498, PAN-6351): operator annotations on transcript messages, stored in
  `conversation_bookmarks` (`overdeck.db`) behind the door `src/lib/overdeck/conversation-bookmarks.ts`
  — the only module that touches the table. Routes: `GET /api/conversations/:name/bookmarks` and
  `PUT|DELETE /api/conversations/:name/bookmarks/:messageId` (`routes/conversation-bookmarks.ts`). A
  404 from the GET (no conversation record, e.g. a work agent's session in the issue drawer) makes
  `fetchBookmarks` throw `BookmarksUnavailableError` internally and resolve to a `null` *data*
  sentinel, not a thrown query error — TanStack Query resets `error` to `null` on every refetch of
  a query whose `data` has never resolved, which would otherwise flicker every bookmark control
  back on for one round trip on each periodic or window-focus refetch. `ConversationBookmarksProvider`
  reads that sentinel and hands out a `null` context everywhere, which is how every bookmark
  control hides itself, across refetches too. The client lives under
  `components/chat/bookmarks/` (`ConversationBookmarksProvider`, the role-icon hover
  button/marker, the drawer, `BookmarksButton`/`EmbeddedBookmarksBar` for the header and embedded
  entry points, and `BookmarkShortcuts` for the two keyboard shortcuts). The main timeline opts in
  by passing `bookmarksEnabled` to `MessagesTimeline`; every other `MessagesTimeline` mount
  (subagent transcript, etc.) never does. `BookmarkShortcuts` targets one conversation panel among
  several mounted at once via `data-conversation-panel` plus the panel most recently clicked or
  focused (`bookmarkShortcutTargets.ts`), and registers both shortcuts under the shortcut registry's
  `Conversation` group.

**Frontend data flow:**
- `EventRouter.tsx` → connects to `/ws/rpc`, fetches snapshot via `getSnapshot` RPC,
  subscribes to `subscribeDomainEvents` stream, applies events to Zustand store; on a
  sequence gap it calls `replayEvents` — see "Gap replay" under Degraded mode.
- Boot order (PAN-5178): `main.tsx` calls `startBootRequests`
  (`src/dashboard/frontend/src/lib/bootRequests.ts`) before React renders. It sends
  `POST /api/dashboard/session` first, and on a deep link (`?issue=<ID>` or
  `/issues/<ID>`) it prefetches `GET /api/issues/<ID>` into the `issueRecordQueryKey`
  cache entry. A tab open sends dozens of REST requests in one React commit (the 45 that
  stood here was an estimate; PAN-7440 counted 66 in 12 s, before the change below). On an
  HTTP/1.1 origin the browser sends 6 at a time, and on HTTP/2 the burst reaches the
  server together, so a request issued late in it waits 1 to 2 s. `WsTransport` sends
  no RPC until the session mint returns, so the mint must go first. Right after it, on
  every page with the desktop shell, go the two reads that the first rows wait for: the
  issue list and `GET /api/registered-projects`, prefetched as `['command-deck-projects']`
  (PAN-7369). `/m`, `/popout`, `/terminal`, `/review` and `?terminal=` get no prefetch.
  A prefetch that failed before the session was there is sent again after the mint.
  Then follow three more reads (PAN-7440): `GET /api/page-status?small=1` and
  `GET /api/needs-you/feeds`, which carry the small statuses and the needs-you feeds, and the settings. The
  first read of each small status waits for its part of a bundle (`lib/bootAnswers.ts`), and
  a reader that mounts meanwhile joins it. On a first visit there is no session cookie, and a
  read that leaves before the mint has answered is refused and sent again. So both bundles
  and the reads of `/api/machines`, `/api/github/app` and `/api/anywhere/status` wait for
  the mint there (`firstVisitSession()`, `lib/firstVisitSession.ts`, PAN-7515). A mark in
  local storage tells a later visit, where nothing waits; when the cookie has expired since,
  a refused bundle is sent once more after the mint. When a bundle fails, lacks a feed or is refused again, that reader
  asks its own route once. `small=1` leaves out the large
  answers and the announced ones, so no list and no Docker listing holds up the small ones.
  So a new small status needs no request of its own at the page start: add its source on the
  server and its query key in `lib/watchedFeedKeys.ts`, and give its reader a `staleTime`
  above 0. The
  shared-conversation route (`#/shared/<code>`) sends none of these requests. New code that
  must beat the burst belongs in `startBootRequests`, not in a component effect.
- One read per page start (PAN-7369): readers of the same address join a request that is
  under way, and never reuse an answer that has arrived, because a read after a save must
  not show the old value. `fetchProjects` gets the projects through the
  `['registered-projects']` query with `staleTime: 0`. So every
  refresh of the project list refetches that query too, and one that fails puts it into an
  error state although the list is still there: a reader that replaces its content on an error checks
  `isLoadingError` (nothing was ever loaded), not `isError`. `readSettings()`
  (`src/dashboard/frontend/src/lib/settingsRead.ts`) does the same for `GET /api/settings`;
  use it for a read that can run while the page starts. `EventRouter` reads the Activity feed
  once the stream is live, because its events are not replayed and an earlier answer can
  lack a row; an open Activity feed joins that read (PAN-7515). `lib/modelCatalogRead.ts` does it for
  the model list, the OpenRouter list and the harness policy (PAN-7440). After a save,
  `invalidateAvailableModelsCache()` also makes the next readers send requests of their own,
  because one that is under way can be older than the save. The version in the left menu's
  Help comes from the `['backend-health']` poll.
- The snapshot's agent `status` is derived when it is served, not copied from the stored
  record (#4098). A row stored as `running`/`starting` with no non-exited pane in the
  backend inventory is served `stopped`. Every agent-to-pane join in the server, including
  this one, goes through `indexPanesByAgentKey` in `packages/contracts/src/backend-pane.ts`
  (PAN-4320): the key is `agentId ?? terminalId ?? id`, and when two panes share a key —
  a restarted Herdr agent beside its exited pane — the non-exited pane wins. On Herdr, the
  enrichment poller's `agent.created` is the only way an agent started after dashboard boot
  enters `agentsById` (Herdr work agents run without the PTY supervisor), and under Herdr
  the poller skips a cycle only while the backend inventory is degraded, never for lack of a
  tmux census. Before the inventory has answered even once (Herdr not up at dashboard boot),
  such rows are served `unknown`, never dead; after that, a failed read keeps the last-good
  panes. Stored `stopped`/`error` and the `paused` / `stoppedByUser` intent fields pass
  through unchanged. Only `agent-`, `planning-` and `strike-` ids are derived, the set the
  inventory answers for (`deriveServedAgentStatuses` in `src/dashboard/server/read-model.ts`).
  A row served `stopped` this way also has `hasLivePane` (and its deprecated alias
  `hasLiveTmuxSession`) served `false`; a row served `unknown` keeps its stored flags.
- The snapshot's runtime map (`agentRuntimeById`) survives a dashboard restart
  (PAN-4522). At boot the read model seeds it from the event store: for each agent
  in `agentsById`, the retained events of the runtime event types (of the four frequent
  ones only those that decide the result, see "What a start does, in order")
  (`RUNTIME_SEED_EVENT_TYPES` in `src/dashboard/server/services/runtime-seed.ts`,
  queried by `queryRuntimeHistory`) is replayed through the shared reducer, and
  only the runtime map is kept. On the client, `syncSnapshot` merges the snapshot's
  runtime map per agent (`mergeSnapshotRuntimeById` in
  `packages/contracts/src/agent-runtime-merge.ts`): a held entry with a strictly
  newer `lastActivity` (or, on equal stamps, a higher `updatedAtSequence`) is
  kept, and an agent the snapshot omits keeps its entry.
  The God View's idle age therefore comes from the agent's last runtime event, not
  from the spawn-time `state.json` `lastActivity`.
- Per-agent spend and last activity (PAN-832) are never stored: the enrichment poller
  checks each live agent's resolved figures every poll and publishes
  `agent.live_figures_changed` through `emitOnly` (never persisted, never replayed) only
  when they moved — the cost crossed a cent, activity advanced 30 s, presence changed, or
  60 s passed since the last emission for that agent — carrying its resolved
  `costSoFar`/`lastActivity`. The
  shared resolver, `src/lib/agents/agent-live-figures.ts`, derives those figures at read
  time from the cost ledger's run cost plus the runtime mirror; `GET /api/agents`,
  `pan status` and the live issue cost (`issue-cost-resolver.ts`) all read through that
  same resolver, never a stored `state.json` `costSoFar` — the one exception is Codex,
  whose host writes a real measurement there.
- Snapshot delivery cost (PAN-5178): one `getSnapshot` with 1,450 issues and 1,662
  agents is about 5.5 MB. The handler takes 3 to 11 ms. The schema encode plus
  `JSON.stringify` plus `TextEncoder` take about 45 to 65 ms warm, and about 90 to
  95 ms on the first connect after a server start (JIT warm-up). Issue `description`
  is 61% of the bytes. `cleanIssues` cleans each `IssueDataService.getIssues()` array
  once (a `WeakMap` by array identity), so repeat connects skip the deep copy.
  `ws-rpc-snapshot-event-loop.test.ts` keeps the event-loop delay of a warm connect
  with 1,500 issues under 100 ms (smallest `max` of three runs after one warm-up),
  and of the first connect at production volume (1,700 agents) under 300 ms.
- `wsTransport.ts` — the Effect RPC client. `subscribe()` re-issues a stream
  that fails or ends. Since PAN-5767 it also re-issues every in-flight stream
  after a **silent reconnect**, one that did not fail it: a failed open, which Effect's
  `retryTransientErrors` retries. A ping timeout fails the open requests since
  Effect 4.2.2 (PAN-4551), so it is a loud close, as one by the server. The rule
  lives in `lib/socketGenerations.ts`, fed by `RpcClient.ConnectionHooks`: an
  attempt is re-issued only when its request went out on a socket that has
  since closed, so a server close (which fails every request) still
  resubscribes each stream once. EventRouter's domain stream opts out
  (`restartOnSilentReconnect: false`) and keeps its staleness watchdog.
  Retries log through `lib/wsOutageLog.ts` (PAN-6720): one "connection lost"
  line per outage per `TransportPool`, then one "reconnected after N s" line
  when a subscription proves the socket is back, instead of one warning per
  retry per subscription. A silent reconnect logs one line naming the
  re-issued count, not one per subscription. A subscription waiting to retry
  after a loud close ends that wait as soon as the socket opens, through
  `socketGenerations.onNextOpen()` (PAN-6645): the backoff delay only paces
  retries while the socket is down, and a relay socket can die before the
  10 s cap elapses. When `resetTransport()` replaces the transport, each
  active subscription restarts on the new one after the fixed
  `RECONNECT_BASE_DELAY_MS` (500 ms), never the growing backoff of its own
  earlier failures. `dispose()` stays idempotent because `onExit` can call
  `pool.reset()`, which can call `dispose()` again re-entrantly; a second
  pass used to throw `ManagedRuntime disposed` out of `onExit` before the
  restart's `setTimeout` ran, losing the subscription for good.
- Outage handling never blocks the UI: see [Degraded mode (PAN-4279)](#degraded-mode-pan-4279).
- Store: Zustand with shared reducers from `@overdeck/contracts`
- The Command Deck project list (`command-deck-projects`), project registry
  (`registered-projects`) and conversation list (`conversations`) still load over
  REST. `lib/queryRecovery.ts` (PAN-3527) retries any failure of them with
  backoff (1s, 2s, 4s, 8s, 16s) and, when EventRouter re-bootstraps after a
  `/ws/rpc` reconnect, cancels in-flight fetches and refetches them, so a failed
  or hung fetch during a dashboard restart does not leave the left column empty.
  The reconnect refetch follows EventRouter's settled re-bootstrap (PAN-6720):
  it fires once the automatic reconnect has held, not on every flap.
- The Command Deck's pipeline-membership banner (`ProjectMembershipBoundary`,
  PAN-3527) tells a temporary outage from a settled answer. While a restarted
  server's snapshot warms, `GET /api/pipeline/membership` returns 503 with
  `{ status: 'loading', code: 'snapshot_loading' }` and `Retry-After: 5`; for a
  project that is not read on purpose its text says why (PAN-7681). A
  cold snapshot whose gather failed because the forge did not answer (rate
  limit, 429/5xx, timeout, network error: reason `forge_transient`) also
  returns 503, with `Retry-After: 30`; the project's next periodic refresh
  (every 5 minutes, later with more than 150 projects) re-gathers it. A forge that answered "no" (404, a 403
  without a rate limit, no App installation) stays `forge_unavailable`. Those
  503s, a failed or timed-out request, and a proxy 502/503/504 are transient:
  the banner keeps retrying them (backoff capped at 30s, never sooner than
  `Retry-After`), shows "retrying automatically" instead of the error alert, and
  keeps its last good result meanwhile. A typed `status: 'unavailable'` body or
  another HTTP error is a settled answer and shows the alert with its Retry
  button. The membership query also joins the reconnect refetch above.

**The issue list after a start (PAN-7251).** `GET /api/issues/resource-allocated` serves the last scan of
each project. The first scans after a start (`boot-warm`) take minutes on a machine with many projects, so `loadFirstResourceList()` first lists the issues with live agents, from the pane
inventory and the runtime census, with no forge or git read. These rows are never stored and never part of the
detailed list, and a project's own scan replaces them. The scans wait for the first pulse of the GitHub state,
at most 10 s, because it says which repositories changed (`services/resource-warm-up.ts`, PAN-7442). Projects
with a live agent are scanned first, together. Of the others only those follow that need it (PAN-7681), one at a
time, each when the queue is idle: the ones that are worked on or open, that were never read, that have an open
pull request of the pipeline, or of which the pulse has news. Before each, the best one is picked anew: open on a
page, then worked on, then the others. When more than three were never read, those that nobody works on and no page
shows are left to the rotation while too few places for looks are free (PAN-7682). The rotation scans the rest when they are due
([GITHUB-STATE.md](GITHUB-STATE.md), "The check plan"). While that cannot be decided, a start scans every project. A
project whose repository the pulse did not confirm yet fails at first, and is scanned once more as soon as it is
confirmed. `?scan=1` answers `{ issues, scan }`: `scan.projects[<key>].state` is `ready` once a scan
with the project's pipeline data ended, `waiting` before that, and `failed` when every scan so far failed or
could not read that data; only for a `ready` project does a missing issue mean "not in progress". Without the
parameter the body stays the plain list, for tabs opened before an update. A `waiting` project that is not read on
purpose, because nothing is under way in it and it is not due or waits for its turn, has `deferred: true` beside it (PAN-7681). A page
that opens it reads it at once, so the page does not poll for it. `fetchProjects()` is the one client
reader: it sets `ProjectData.scan`, and Project Home, the sidebar's issue tree and the project picker show
"loading", "not read yet" (deferred) or "not known" for it, never a zero. The picker shows the age or "idle" for a
deferred project instead.

**The list from before the start (PAN-7251).** After every full scan of a project `keepProjectList()`
(`services/resource-kept-list.ts`) stores its rows in `cache.db`. Until the project's first full scan after a
start, a reader that asks with `?scan=1&kept=1` gets these rows at once, each marked `kept`, and
`scan.projects[<key>].keptAt` has the time of that scan. The pages show them as "as of 06:12, being checked"
(`keptWords`), or "read again when you open it" for a deferred project; the project's scan then replaces them, and an issue that is no longer in progress leaves the list.
A row of a live agent wins over the old one. A scan that could not read the pipeline data neither removes the old
rows ("could not be checked") nor overwrites the stored ones. A kept row has no derived state, agent, session,
container or conversation, so no merge, close or "needs you" can follow from it, and `pipeline-helpers.ts` never
calls it stalled, unattended or waiting for a plan approval. Only `fetchProjects()` sends
`kept=1`: a tab opened before the update sends `scan=1` alone and could not mark old rows, and the CLI, the skills
and the Flywheel read the plain list. The log lines `first issue list` and `Boot cache warm complete`
give both times.

**"Needs you" after a start (PAN-7255).** The issues in "Needs you" come from the derived issue states, which
`IssueDataService.refreshDerivedStates` works out project by project, apart from the resource scan above.
`services/issue-states-known.ts` keeps each project's state since the start: `waiting`, `failed` (every try so
far failed) or known. Only a read of all cached issues counts (`beginFullRead`): a webhook, a review or a merge
refreshes one issue and says nothing about the rest of its project. A project's states go out before it counts as known. `GET /api/needs-you` names the gaps
as `issuesPending` and `issuesFailed`, `list_pending_input` passes both on, and `GET /api/needs-you/feeds` has
`issueStateGaps`. A change in them raises the revision, so `needs_you.changed` brings it to every page; there is
no event of its own, because an open page of an older build cannot decode a new one. Once every source has answered
once (PAN-7795, see "One list, one set of rules"), the pages always show the
number that is known, as "3+" while a project is missing ("–" when nothing is known), and name the project in the tooltip and beside the list
(`needsYouCount`, `needsYouGapLine`): one project that cannot be reached never hides the number of the others. A
project whose own read gives no answer for 60 s (`ISSUE_STATES_WAIT_MS`) counts as failed. Home, the
sidebar and the board strip use the same helpers. `GET /api/command-deck/projects?scan=1` answers `{ projects, scan }`. The phone page lists only questions and approvals, which do not depend on
issue states.

**Home composer** (PAN-4280, PAN-6032): `components/home/HomeComposer.tsx`,
mounted on Home. It is the conversation composer's
card (`styles.composerBox`) adapted for Home: a `ComposerPromptEditor` with
draft key `home-composer` (so the draft survives a reload) and
`excludeConversationOnlyCommands` (the `/` menu without `/handoff`,
`/usage-limits`, `/pan handoff …` and `/pan fork …`), over a toolbar with
`+`, the project chip, the model and Thinking pickers, Send mode, a mic and
`HomeSendButton`. The card carries `.homeComposerCard` (`container:
home-composer / inline-size`), and the toolbar lays out for that card's width,
not the window's (PAN-7607). From 570 px of card content it is one row
(PAN-6168): `+`, the mic and `HomeSendButton` never shrink, `HomeSendButton`
stays at the right end, the pickers keep at least 300 px and a long project
name is cut short. Below 740 px of card content the Send-mode and Thinking chips
show their compact labels (`EffortPicker`/`SendModeMenu` `collapsible` prop:
both labels render, CSS picks one, `aria-label` keeps the full name), and
after that the model label truncates with its name in the trigger's `title`.
Below 570 px of card content the toolbar takes three rows: the project chip,
then the model icon with the Thinking and Send-mode chips, then `+` with the mic
and Send at the right end (PAN-6032 NFR-3, PAN-5976).
`src/dashboard/frontend/tests/pan-5976-home-phone-width.spec.ts` checks it at
320, 360 and 390 px. The `@` file menu works only with a project (`fileRootId` is
`project:<key>`); `skillContext` is `{ projectKey }` or `{ global: true }`, so
the `$` and `/` skill lists follow the chip (`GET /api/skills/overrides?project=`).
Four routes:
Enter starts a conversation (`POST /api/conversations`, no `projectKey` when
no project is chosen, then `/conv/:name`); Ctrl/Cmd+Enter runs the text in a
terminal; Ctrl/Cmd+Shift+Enter asks Codex (`harness: 'codex'`) when Codex is
installed; "Talk it through first" in `HomeSendButton`'s "When you send" menu
sends `seedDiscussPrompt(text)`. The menu lists every route with its keycap
(`homeSendRoutes` in `homeComposerIntents.ts`). A hint line under the card
names the Enter route and the project; Advanced adds the terminal and Codex
chords, Simple adds a "Not sure yet? Talk it through first" link. The project
chip's menu renders through `ProjectPickerList` (`components/frame/ProjectPickerList.tsx`,
PAN-6126): the same rows, sections, stars, search and status word as the
project switcher, over registered projects only, with
`Not in a project` and `Add a project…` below. The mic opens `VoiceWidget` in the card
with no conversation. A successful send empties the editor and removes the
draft before leaving Home; a launch error shows in a `role="alert"` line and
the text stays. Every send goes through `planHomeSend`
(`components/home/homeSendPlan.ts`), one pure function for the message kind ×
route × send mode table (PAN-6034).

*One composer body (PAN-7493).* The conversation (`ComposerFooter`), the start page
(`HomeComposer`), the project page box (`HomeMessageBox`) and the first message of the
New conversation dialog all render `components/chat/ComposerBody.tsx`: attachment strip,
upload notice, prompt editor, toolbar slot, file input and voice panel.
`useComposerBody` holds their state (attachments, the wait for uploads, voice). Each
caller keeps its own toolbar and send logic. The `@`, `$` and `/` menus render into
`document.body`, because a size container would become the containing block of their
fixed position and a form would be submitted by a click on a row.

*A first message as a draft with files (PAN-7493).* The project page box and the dialog
use `components/chat/useFirstMessageComposer.ts`. It sends through `planHomeSend` and
returns a request (`message`, `attachments`, `draftId` or `command`); the host makes the
conversation and then forgets the draft. The text is the editor's saved draft. The files
are in `overdeck:draft-files:<draftKey>` (`lib/firstMessageDraft.ts`): the draft's id and
its finished uploads. One composer-store subscription writes that entry, so an upload
that ends after the box closed is kept, and it merges by file id, because Home in its own
window shares the entry but not the store. When the box opens after a reload, each file
is loaded back from `GET /api/conversations/draft-<draftId>/attachments/<file>`. A file
that the server no longer has (24 hours, see below) comes back as a failed card. The
start page and conversations keep their files in memory only (#1592).

Every field in which a person writes to an agent, and what it takes besides text:

| Field | Pictures, files, voice, `@`, `$`, `/` | Reason |
| --- | --- | --- |
| Conversation composer, start page | has it | |
| Phone app, a conversation | has all but voice | It is `ComposerFooter`; the phone has no voice session. |
| Edit from here | has it | Text and files go back to the composer. |
| Project page box, No project, Home in its own window | has it | The files never go to an issue. |
| New conversation dialog, first message | has it | Files only for this machine: the fleet route carries text. |
| Subagent composer | text only | Codex's child input route takes a string. |
| Shared conversation, guest | text only | A guest's file would be written to the host's machine. |
| Message held until the limit resets | has it | The composer carries the files; editing a held one is text only. |
| Recurring scheduled prompt | text only | It is sent again and again; a draft file would be gone. |
| Changes to a plan (card and dialog) | text only | The answer is typed into the harness's own plan menu. |
| Answer to an agent's question | text only | It is the result of a tool call. |
| Note in design mode | pictures only | Up to 8, by paste. The note goes to a composer as a chip. |
| Diff note, citation comment | text only | They become chips in a composer, which takes the files. |
| Tell an agent, Launcher on an issue page | text only | Their routes and the one-line field take a string. |
| Focus of a handoff or fork, bot task | text only | A steering line; the bot task has its own field for file paths. |

*Composer parity (PAN-6034).* Attachments use the conversation composer's
`useComposerAttachments` hook under the slice key `home-draft:<draftId>`, which
`attachmentEndpoint` sends to `POST /api/conversation-drafts/:draftId/upload-image`
and `/delete-image` (`routes/conversation-drafts.ts`; files land in
`conversation-attachments/draft-<draftId>/`). While an attachment is unfinished or
failed, `planHomeSend` returns the `uploads` plan kind: Home runs `uploadsBeforeSend`
and then plans again; the terminal route never waits. Leaving Home cancels the wait,
because a send navigates (PAN-7160). `POST /api/conversations` takes
`draftId`, `attachments` and `deliverFirstMessage` (default true):
`prepareFirstMessage` (`lib/overdeck/conversation-first-message.ts`) validates
them before any row exists, renames the draft folder into the conversation's
folder, and composes one line for each moved path plus the text through the
message route's attachment stage; `startConversationRuntime` still delivers the
first message raw. `packages/contracts/src/attachment-mentions.ts` is the only
place that writes and reads such a line: `@/home/me/a.png`, and with quotes when
the path has whitespace, `@"C:/Users/Jörg Test/a.png"`, because Claude Code ends
a path without quotes at the first space (PAN-8238). The orphan sweep keeps a `draft-<id>` folder until its newest file
is 24 hours old and re-checks the database before removing any other folder.
A `/pan` command is not run at create: Home creates without a message, saves
the command as the conversation's composer draft and writes a pending composer
command (`lib/pendingComposerCommand.ts`, sessionStorage, 120 s), and
`ComposerFooter`'s `usePendingComposerCommand` submits it once the session is
alive. The editor props Home uses are `excludeConversationOnlyCommands`,
`skillRecents` and `onSkillInserted` (recents in `overdeck:home-recent-skills`)
and `menuChrome` (`homeSkillMenuChrome`); only picked skills are rewritten to the
target harness's mention form. Send mode (`SendModeMenu newConversation`) shows
when `harnessSupportsScheduledMessages` (contracts); "when the limit resets"
creates with `deliverFirstMessage: false` and posts the composed text to
`/scheduled-messages`, whose POST falls back to the usage-limit hold
(`accountLimitFromHold`) when the new conversation has no limit record yet.
The terminal route writes a hand-off through
`components/home/pendingTerminal.ts` — a sessionStorage record plus a
same-tab `CustomEvent` — then navigates to the deck; `Stage` peeks it
(non-consuming) to open the drawer, and `TerminalDrawer` consumes it to run
the command in a fresh shell, so it runs exactly once. Type-to-focus
(`useTypeToFocus`) hands a printable key typed on the page body to the
editor. Browser coverage lives in
`src/dashboard/frontend/tests/home-type-and-go.spec.ts` (including a
390 px menu check) and `tests/talk-it-through.spec.ts`. Home's "Things to try" starters put text in
the composer through `components/home/homeComposerSeed.ts` (a zustand store with
a nonce; the one consumer in `HomeComposer` writes the text into the editor and
focuses it).

**Conversation composer toolbar** (PAN-6714): `ComposerToolbar.tsx` wraps its
row in `.composerToolbarContainer`, the size container named
`conversation-composer` (`container: conversation-composer / inline-size`).
The container sits on this wrapper and not on `ComposerFooter`'s card
(`.composerBox`, which only carries `data-testid="conversation-composer-card"`):
older browsers made a size container the containing block for `position: fixed`
descendants, which would have reached the editor's `/`, `$` and `@` menus
(`TriggerMenu`, positioned from viewport coordinates) rendered inside the
card; Chromium 153 and WebKit 26.6 do not do this (tested for PAN-7060), but
the card stays outside the container regardless (NFR-5). The model, Thinking, Send and readout controls each sit in a slot
div (`composerModelSlot`, `composerEffortSlot`, `composerSendSlot`,
`composerReadoutSlot`); a `composerToolbarEnd` group (`margin-left: auto`)
replaced the old spacer so Send stays pinned right when the row wraps
(`flex-wrap` on `.composerToolbar`, the safety wrap of last resort). Three
container-query tiers, by toolbar container width: below 720px
`LimitsReadout`'s `[data-limits-readout-text]` hides (its title/aria-label
still name every value) and `ModelPicker`'s `collapsible` prop shows the
short name (`lib/model-names.ts` `shortModelLabel`); below 600px
`EffortPicker` and `SendModeMenu`'s `collapsible` prop swaps in their
icon-plus-value `pickerLabelCompact` span; below 480px the Thinking and Send
slots hide and `ComposerOverflowMenu` (a small `…` button plus a
non-portaled panel) holds a second, non-collapsible `EffortPicker` and
`SendModeMenu`, titled from `composerControlLabels.ts`'s `effortButtonLabel`
and `sendModeButtonLabel`. The panel closes on `Escape` or an outside
pointerdown, except when the pointerdown lands inside a portaled picker
dropdown (`.pickerDropdown`, appended to `document.body`): closing on that
would unmount the picker before its own click handler runs.
`tests/pan-6714-composer-toolbar-width.spec.ts` proves a 560px card keeps
every value visible, sweeps 760 down to 360px, and checks the overflow menu,
long values, a long catalog model name and the NFR-5 trigger-menu
regression.

**First screen** (PAN-8315): on a new Overdeck, Home asks one thing, `components/home/simple/SimpleHome.tsx`.
The server decides it for all pages (`src/lib/overdeck/home-view.ts`, `GET` and `PUT /api/home-view`):

- **The rule:** a stored choice wins. Without one the view is `simple` only while there is no project, no
  stored tracker and no conversation from outside the simple view. The tokens of the shell and a `gh`
  sign-in do not count. A fact that cannot be read counts as present, so work is never hidden.
- **The mark:** a conversation that the first screen starts sends `homeView: 'simple'` and gets
  `conversations.began_in_simple_view = 1`, so the first message does not end the view. Every other one
  keeps 0. `answered` in the same answer means that some conversation has tokens; the desktop app asks its
  own questions only after that ([DESKTOP-APP.md](DESKTOP-APP.md#nag-flow)).
- **The folder** (PAN-8318): a new conversation without a project that begins in the simple view (every system),
  or runs on Windows without `~/Projects`, starts in `~/Overdeck/<name>`; every other one starts in
  `getDefaultCwd()`. That holds for every caller of `handleConversationCreate` (`src/lib/overdeck/start-folder.ts`).
  `thing-folder.ts` there names it: the parent is `Overdeck`, or `Overdeck things`, `Overdeck things 2`, … when
  that is no folder or holds a Git repository; the name comes from the message, 50 code points at most, else
  `My thing`; a name that exists, or that a stored conversation has, gets a number. The folder is made after every
  check that can refuse, and removed when no row comes of it. The first message's files are copied into `Pictures`
  and `Files`; the message keeps its own paths. Whether a conversation has such a folder is read from the path
  (`thingOf`, `packages/contracts/src/thing-folder.ts`), not stored. `GET /api/conversations/:name/files` and
  `POST …/files/open` (`routes/conversation-files.ts`) take only the name. The folder opens only for a local caller
  of a computer with a screen and a file manager, and never from `/m`. The page is
  `components/chat/ShowFilesDialog.tsx` with the list of `ThingFiles.tsx`.
- **The conversation** (PAN-8319): while the view is simple, `/conv/<name>` of a local conversation that began there
  and has a thing folder shows `components/home/simple/SimpleConversation.tsx` in place of the full page, and `App`
  holds the frame back. `GET /api/conversations/:name/result` decides it: 404 means the full page
  (`App/useSimpleConversation.ts`). `useSimpleTranscript.ts` reads back to the first row right after the
  newest window, so no message is missing; until then the first turn there has no line that says it is ready. `conversationPhase.ts` derives the state from the row and the transcript: question,
  failed, working, ready, answered. Nothing of it is stored. A turn counts as ended only after two answers of that route,
  2 s apart, said `ended: true`, because Codex writes whole messages in the middle of a turn. The route says it
  (`turnEnded`, `services/thing-turn.ts`) when the transcript shows a finished turn and, while the session lives,
  `readConversationWork` says that nothing runs. For Claude Code that is the last activity event that arrived, and the
  end of a turn was lost there in two ways (PAN-8540): the supervisor's `turn-started` arrived after the Stop of the
  same turn, or the Stop hook got no answer in its 0.5 s and no later hook sent its event again. So
  `readConversationWork` reads the end from the transcript too: when the last event says "working", is at least 5 s old
  and is older than the second in which the last message got its final `stop_reason`, nothing runs. Hooks tell whole
  seconds, so an event of that same second still counts. Only Claude Code's transcript proves an end this way
  (`ConversationActivitySummary.turnEndedAtMs`). The conversation list and the settle pass ask the same function. What
  Claude Code writes for
  a refused request carries `ChatMessage.apiError`, so it is never taken for an answer. The result is the `index.html`
  at the top of the folder (`src/lib/overdeck/thing-result.ts`), and its kind (game, page, unknown) comes from the words
  of the folder and the title. `POST …/result/tab` gives the tab of the viewer, which `BrowserStreamView` shows
  (BROWSER-ARCHITECTURE.md, "Documents (P16)"), and `POST …/result/open` opens the file in the browser of a person who
  sits at this computer. What the AI is told about such a folder is one section of `renderManagedLaunchContext`.
- **The next day** (PAN-8320): `GET /api/things` (`services/made-things.ts`, `packages/contracts/src/made-things.ts`)
  lists what was made, and with at least one thing `SimpleHome.tsx` shows `MadeSoFar.tsx` below the same box. Nothing of
  the list is stored. There is one tile for each folder, because a successor or a copy of a conversation has the same
  one (`simpleThings`, `src/lib/overdeck/made-things.ts`). It opens the newest conversation that began in the simple view
  and is not archived, superseded or still to start. Its day and its place come from the oldest `created_at` of the
  folder, archived ones included, because the times of files move with a copy, a backup and every change. A folder that
  is gone gives no tile. A turn counts as running (`services/thing-turn.ts`) while the session is alive and `turnEnded`
  says no. Without a session it does so only for an `active` row without a transcript that is younger than 10 minutes, so
  a restart in the middle of a turn leaves no "Making…" behind. The page reads the list when it opens, when its window
  gets the focus, every 3 s while a turn runs or a picture is on its way, and else every 15 s; nothing is pushed, because
  only this screen needs it. It waits 3 s at most for the first answer and shows no heading until then. Questions come
  from `useWaitingQuestion`, as in the conversation. For the pictures see BROWSER-ARCHITECTURE.md, "Documents (P16)".
- **The first paint:** the server writes `data-home-view="simple"` on `<html>` of `index.html`, so no frame
  flashes. Later changes come with the page status `homeView`. `useHomeView()` (`lib/homeView.ts`) reads the
  pushed answer, then the attribute, else `everything`.
- **The frame:** while the view is simple and Home is open, `frameHeld` in `App.tsx` leaves out the top bar, both
  columns, the palette and the shortcuts sheet, and `useAppShortcuts({ held })` registers no key. Every
  other address keeps the frame.
- **The way back** (PAN-8326): for everybody, the entry in the Help menu and the row in the search window
  (`palette-home-actions.ts`). Both use `useGoToSimpleView()` (`lib/homeView.ts`): it stores `simple` and opens
  Home. When the server says that the view is simple already, it stores nothing, because a stored choice would outlive
  the first project.
  Only the choice changes. `BackToSimpleView` is a button on the full Home while a choice is stored and there is no
  project. The help answer has a history entry of its own
  (`useHelpAnswer.ts`), so Back in the browser leads to the question.
- **The offer** (PAN-8326): `offerSimple` in the same answer is true while the view is `everything` and both the
  newest activity and the last choice are 60 days old (`src/lib/overdeck/long-absence.ts`); `SimpleViewOffer.tsx`
  shows it above the composer. Activity is the newest of `created_at` of any conversation outside the vault, the last
  record of each unarchived transcript, and the last activity of each agent. `ended_at` and `last_attached_at` do not
  count: a start and an opened page write them. `main.ts` reads it once, for at most 5 seconds and before anything
  resumes; then the value in memory counts, and nothing is stored. The read stops at the first activity inside the 60
  days, so only a complete one leads to an offer, and it is repeated after 24 hours. A failed read means no offer.
  A message of a person (`noteMessageOfPerson` in `message-of-person.ts`) ends the offer; one with the
  internal token does not, because the Deacon and agents send with it.
- **Waiting questions:** `WaitingQuestions.tsx` counts `usePendingInputSubjects()`, the open questions of
  conversations and agents, because nothing else of the frame could show them. Its line opens the full view and holds
  the windows of these questions closed (`useHoldPopups`), but not one that the person asks for. The screen of a
  waiting message and the help answer have no line, so there the windows open.
- **The account** (PAN-8316): Claude, ChatGPT or Google. When nobody is signed in and nobody chose, the first message
  waits for the answer to "Which account do you have?" (see "Messages kept until a conversation can start").
  `startAccountReport` (`src/lib/overdeck/start-account.ts`, `startAccount` of `GET /api/prerequisites`) uses the same
  rule as the start, so the line under the box and the button of the help answer name the account that counts.
  Only accounts whose program is here or can be installed here are offered.
- **The only account becomes the default** (PAN-8322). When one account is signed in, no other one may be, and
  config.yaml names no default model, `startAccount` has `becomesDefault`. Home then sends that account once to
  `POST /api/start-account` with `automatic` (`useOnlyAccountAsDefault.ts`). Nobody clicked, so the server writes only
  while the file still names no default model, and a sign-in to another account goes on. With a default model of their
  own, the row "Your default model needs …" of the Get set up card offers "Use ChatGPT" before "Install".
- **Home stays after Send** (PAN-8316): `WaitingMessage.tsx` shows the message that waits until it has gone out, and then
  its conversation opens. The message is the one of the newest waiting conversation that began in the simple view
  (`GET /api/waiting-start`, page status `waitingStart`), so a reload and a second page show it too. `waitingScreen.ts`
  picks the screen. The line of the start, the message of an install job and `spawn_error` name programs, so none of
  them shows. "Show everything" opens the conversation.
- **The parts:** the box is `HomeComposer` with its `plain` prop. `callForHelp.ts` decides whether a sentence
  asks Overdeck itself for help; in doubt it is a wish for the AI. `HelpAnswer.tsx` shows the steps of
  `helpSteps.ts`, and `troubleLine.ts` has the one line for what stops everything. The words there
  never name a command, and no raw error shows.

**A trial of the first day** (PAN-8467): "Try the first day" starts a second server of the installed Overdeck that has
everything a first start needs in one folder, `<OVERDECK_HOME>/trial/`:

- **The folder:** `od/` (its `OVERDECK_HOME`), `home/` (its home folder), `cfg/`, `tmp/`, `bin/`, the log `trial.log` and
  the mark `trial.json`. `src/lib/trial/identity.ts` is the one answer to "is this a trial": the variable
  `OVERDECK_TRIAL`, the mark and both folders must agree.
- **The environment** is a list of what goes in, never a copy (`src/lib/trial/environment.ts`). `PATH` has the folders of
  the system only, and the programs that Overdeck installs or that can hold a conversation count only below the trial's
  folder (`isHiddenFromTrial`), so a trial gets its own.
- **The services:** a trial is a peer that serves its own home. `servesOwnHome()` in `boot-gates.ts` says which services
  run there and not in another peer: the first sync, waiting messages, scheduled messages, sign-in resume and the
  sweeps. No recurring schedule, Deacon, tracker, merge or update runs.
- **Shared things of the computer:** `src/lib/trial/shared-things.ts` knows the sign-ins in the keyring and the refused
  commands, and `routes/trial-guard.ts` the refused routes. CLIProxy has a port of its own, sound and the key proxy do
  not start, and the cookies end in `_trial`, because cookies ignore the port.
- **Start and end:** `services/trial-service.ts` starts the trial as a child with an IPC channel, which says when the
  trial listens (`services/trial-self.ts` is the other side). When the channel closes, the trial ends itself. Then
  `src/lib/trial/processes.ts` ends every process that carries the folder in its environment, also Herdr and tmux, which
  outlive a server. After a crash the next start of the parent does the same.
- **The routes:** `GET /api/trial` and `POST /api/trial/start|end|keep|delete` answer only the person on this computer.
  In the trial itself the answer is `inside`. The server writes `data-trial` on `<html>` when there is a trial to follow,
  so a page without one asks nothing.
- **The pages:** `lib/trial.ts` has the entries and the state, `components/trial/TrialLine.tsx` the line in the trial
  (`TrialWindow.tsx` puts it on a window without the frame of the dashboard), and `TrialEndedDialog.tsx` the question after the end. The desktop app shows the trial in a window with a session in memory
  and without a preload (`apps/desktop/src/trial-window.ts`), which closes when the trial leads back.
- **Delete** takes only a real folder with the mark and without a process, renames it to `trial-deleting-<time>` and then
  removes it; the next start removes what is left of such a folder.
- **Where:** `TRIAL_SYSTEMS` in `trial-service.ts` is Linux only until somebody has run a trial on Windows and macOS. A
  container, a peer and a trial offer none. A browser test sets `OVERDECK_TRIAL_IN_PEER=1`
  (`tests/pan-8467-trial.spec.ts`).

**Home sheet** (PAN-6033, PAN-8034): the full Home is one page, `pages/HomePage.tsx`, with
one order — heading and status line, composer, Get set up while a required check
fails or no coding agent is installed (`useGetSetUpReport().showCard`, PAN-6202),
`MemoryFailureAlert`, what changed in the projects, then Needs you, Ready when you
are, Working now and Finished this week, and the quiet
`components/home/SetupStrip.tsx` once setup passes. The page owns the data wiring;
the four sections and `HomeFreshInstall.tsx` in `components/home/sections/` take
their rows through props. The shared primitives live in `components/home/sheet/`
(`HomeSheetHeader`, `StatusLine` — counts that scroll to their section without
touching the URL — `HomeSection`, `HomeRow`, `HomeSubgroup`, `ShowMore`,
`NeedsYouRow` and the group limits in `sheetLimits.ts`).

- **Rows:** `useHomeDerivations` (`lib/simple/`) derives all issues, and the pure
  `homeRows` (`lib/simple/homeRows.ts`) makes the rows of every section from it,
  for all projects or for one. The status line counts the same rows. Paused rows
  come from `selectActivePauses` (`lib/selectors/activePauses.ts`).
- **Show agents and cost:** `useHomeColumns` (`lib/homeColumns.ts`) holds the
  choice in `localStorage` (`overdeck:home-agents-and-cost`, `'1'` or absent) and
  removes the old key `overdeck:ui-mode`. `useHomeRowFacts` gives each row its
  `facts`, which `HomeRow` shows as two cells; while the choice is off, it asks
  nothing from the server. The columns add cells, never rows or buttons. The page
  is at most 920 px wide with and without them and the button keeps its width, so a
  second click at the same place undoes the first.
- **One project:** `ProjectChoiceButton` (`components/frame/`, shared with Order
  books) writes `?project=` with `setWorkFilter`, the parameter that Work reads
  too. The line under Needs you counts what waits outside it, so a choice never
  hides that something needs the person. Until the projects are read, Home says
  so in place of the sections. `HomeComposer` starts in the shown project
  (`shownProject`) until the person picks another one in it; showing a project
  does not change the one that the composer remembers (`overdeck:talk-project`).

Memory activity and the Feature registry are on the Knowledge page
(`components/knowledge/MemoryActivitySection.tsx`, `FeatureRegistrySection.tsx`).
`tests/pan-8034-one-home.spec.ts` checks the page in a browser.

`POST /api/terminals` also accepts an optional `command` (a single line, at
most 2000 characters): once the tmux session exists, it is typed in with
`send-keys -l` then Enter, and the response reports `commandSent`.

**Pipeline retrospective button:** the Command Deck header's
`RetrospectiveButton` (`components/CommandDeck/RetrospectiveButton.tsx`) POSTs
`{ window: '24h' | '7d', model, harness }` to
`POST /api/conversations/retrospective`
(`routes/conversations-retrospective.ts`). The server reads
`roles/retrospective.md` on every request — edit it to tune the prompt, no
rebuild or restart — renders the window bounds and per-project state/repo
paths into the kickoff message, and creates an **unscoped** conversation
through `handleConversationCreate`, so it appears in the `No project` bucket
(the project switcher's No project item). The conversation is read-only by prompt contract only
(no tool sandbox); `tests/unit/prompts/retrospective-template.test.ts` pins
the read-only clause and the placeholder set.

Because the endpoint spawns a billable model session, it is gated by
`rejectUnsafeDashboardMutationRequest` — the same authenticated-mutation
contract as the other launch routes — not by `validateOrigin` alone. A
trusted `Origin` with no credentials gets 401; a session cookie without the
matching CSRF header gets 403; the server-side internal token is accepted on
its own. The button therefore sends `dashboardMutationJsonHeaders()`, with no
argument: that helper resolves a WebSocket RPC URL internally, so passing it a
relative REST path would throw in `new URL(...)`.

Every browser-side mutation follows the same contract, not only this button.
The actions of Home (`src/dashboard/frontend/src/lib/simple/useSimpleActions.ts`,
helper `postJson`) send `credentials: 'include'` and
`await dashboardMutationJsonHeaders()`; a raw `fetch` with only `Content-Type`
gets `403 Invalid CSRF token` (PAN-4670).

The kickoff prompt never tells the conversation to read per-issue records.
Instead the server gathers that evidence itself, before the conversation
exists, and embeds it at `{{EVIDENCE}}` under the template's `## Record
evidence` heading. `collectRetrospectiveEvidence` enumerates through
`listIssueRecords` — the issue-record read door's own bounded enumeration
facet, which already resolves both the migrated layout and the legacy layout
(the latter is issue-workspace scoped, because `getIssueRecordPath` delegates
to `getIssueRecordBasePath`; a project state-root concatenation is **not**
equivalent and getting that wrong is exactly how an earlier cycle shipped a
broken instruction). Records are filtered to `updated >= windowStart` and
projected to a bounded per-issue snapshot preserving `pipeline`, `feedback`,
`sessionHistory`, `recoveryTrips`, and `scopeDrift`.

The window is closed on both ends (`start <= updated <= now`): a future-dated
record — clock skew or a hand edit — would otherwise satisfy `>= start` for
every window and sort to the top of all of them, so those are excluded and
counted separately. The nested arrays (`feedback`, `sessionHistory`,
`recoveryTrips`) are stored append-only oldest-first, so the renderer sorts
them newest-first *before* applying the per-issue caps; slicing an unsorted
append-only list keeps the oldest entries and discards exactly the recent
activity a retrospective exists to explain.

Every omission is disclosed in the rendered text rather than dropped silently:
out-of-window and future-dated counts, records with no usable timestamp,
per-issue and per-project cap overflow (counted across *both* scope-drift
arrays, since a disclosure that under-reports is worse than none), paths the
read door could not read, and a read door that threw (which renders as
`EVIDENCE UNAVAILABLE`). Both failure disclosures tell the agent not to infer
that nothing happened. Caps live in `EVIDENCE_LIMITS`, including
`maxRenderedBytes` — a global byte budget, because per-row caps do not bound
the whole snapshot and `handleConversationCreate` caps the entire kickoff
message, so an unbounded snapshot can push the instructions themselves out.

The enumeration itself is bounded and honest: `listIssueRecordsDetailed`
reads under a concurrency ceiling and returns `{ records, failures }`, so an
unreadable directory is distinguishable from an empty one. (`listIssueRecords`
keeps its array-only signature for its other callers and delegates.) This is
what keeps the feature inside the single-source-of-truth rule: the
conversation consumes a snapshot produced by the read door, and never reaches
for a store itself. Note the standing gap: no `pan` verb and no
dashboard endpoint returns a **full** record to a shell consumer — `pan show
--json` is the runtime lens and `pan task show --json` is a single plan item,
so neither reaches `feedback`, `scopeDrift`, `sessionHistory`, or
`recoveryTrips`. The template discloses that limitation rather than implying a
door that does not exist; a real record read door would be a separate change.

**DB job worker lanes:**
- The `read` lane handles interactive point lookups only (e.g.
  `getConversationByName`). The `poll` lane runs the four polling aggregates —
  `getCostsByIssueSnapshot`, `getConversationSearchStats`, `getConversationLedgerCosts`,
  and `getAgentCostStats` — so their multi-second refreshes never queue behind, or ahead
  of, an interactive lookup. `getConversationSearchStats` answers from the worker's cached
  `embeddings.db` handle and reads the chunk count from the schema v4 `chunks_meta`
  counter, which triggers on `chunks` keep exact, so it never scans `chunks` (PAN-6437;
  the `COUNT(*)` took 1.5 s on a 564k-chunk index). The `long` lane handles bulk scans and reconciliation, and
  the `semantic` lane isolates embedding and semantic-search work. The `parse` lane runs
  `parseTranscriptSnapshot`. Transcript parsing is CPU-bound and can take seconds, so its
  own lane cannot block interactive reads or wait behind bulk sweeps. Rule: an aggregate
  or scan never shares a lane with a lookup that sits on an interactive path (PAN-4312 —
  before this, the polling aggregates shared `read` with `getConversationByName`, so a
  live conversation subscribe could wait behind a 13-second search-stats refresh).
- The `usage-ledger` lane runs `rebuildUsageLedger`, one read of the whole cost archive
  (PAN-7176). The cost pages wait for it, so it does not queue behind a scan on `long`.
- A new job needs its case in both `executeInline` (`dashboard-db-task.ts`, Vitest only) and
  `runJob` (`dashboard-db-worker.ts`, the real server). The type check fails without the
  second one, and the worker fails a job it does not know.
- Nine lanes, counting the three conversation-search lanes (PAN-5447, PAN-6437). The
  `conversation-text` lane runs the palette's BM25 scan (`searchConversationBm25`) and
  its live-transcript filter (`filterLiveConversationSessions`). The same lane also runs
  the newest-first recency scan (`searchConversationBm25` with `order: 'recent'`), which
  runs only for `sort=recent` (PAN-5677). The
  `conversation-vector` lane runs the vector search (`searchConversationVector`) as a
  two-stage search (PAN-5850): a hamming KNN over the 1-bit vectors in `chunks_vec_bit`
  (300 coarse candidates), plus a prompt-only hamming KNN (`is_prompt = 1`, 50
  candidates) in the same job, then an exact L2 rerank of their union from the int8
  vectors in the plain `chunk_vec_i8` table. The whole job measured 415 to 476 ms on a
  680k-chunk index, where the old exact float scan took 28 to 57 s. While the bit
  table is still being backfilled the job answers `building` instead of scanning, and
  an index whose dimensions are not a multiple of 8 keeps the float scan. Two lanes
  keep a vector job that cannot be stopped from delaying the next query's BM25 scan.
  The `long` lane runs `upgradeConversationSearchIndex`, one bounded index-upgrade batch
  per job, driven by `services/conversation-search-upgrade.ts`.
  Each worker keeps one `embeddings.db` handle
  (`src/lib/conversation-search/chunk-search-jobs.ts`).
- The `conversation-index` lane (PAN-6437) runs the conversation-search watcher's writes:
  `indexConversationFile`, `pruneConversationSearchSessions` and
  `removeConversationSearchFile`, through the worker's cached handle and one cached
  embedding provider. The watcher discovers files on the main thread and posts one job per
  file, so stopping it stops a sweep at the next file; unlink prunes run one at a time. The
  main thread never opens `embeddings.db` or loads sqlite-vec for the watcher. An index job
  waits on embedding API calls, so it has its own lane instead of delaying `long`. Each
  embed batch (64 chunks) writes its chunks, vectors and cursor in one transaction.
  Before a full reindex resets cursors, the reindex route calls
  `stopConversationSearchWatcher({ drainIndexLane: true })`, which also waits
  (`waitForDashboardDbLaneIdle`) for any index job the worker already accepted;
  shutdown and settings restarts do not wait (PAN-6461). A file whose unlink
  removal has not finished is not indexed until it does, so a removal never
  deletes a recreated file's chunks. Each watcher sends its own
  `providerGeneration` with every index job, and the worker keys its cached
  embedding provider on it, so a restarted watcher never reuses a provider that
  holds an old API key.
- All three conversation lanes are **serial lanes**: `runDashboardDbJob` posts one job at a
  time to the lane's worker and keeps the rest in a main-thread FIFO. Callers pass an
  abort signal as the fourth parameter, `runDashboardDbJob(op, payload, onProgress,
  { signal })`. An abort removes a waiting job from the FIFO before the worker sees it
  and rejects with the signal's reason. A job the worker already started runs to
  completion, because node:sqlite cannot interrupt a running query, and its result is
  discarded; the lane posts its next waiter only when the worker answers. The worker is
  never terminated to cancel a job: termination cannot stop a native SQLite call, and a
  replacement worker would reopen the multi-gigabyte DB and scan alongside the dying one.
- `getConversationLedgerCosts` reads the trigger-maintained `cost_session_rollup`, one
  pre-aggregated row per session, so the `poll` lane never scans `cost_events` (PAN-6436;
  before this it averaged 3.1 s on a 2.1M-row ledger and stalled the other polling
  aggregates behind it). `reclassifyUnknownCostEvents` runs on the `long` lane, writing
  every update in one `BEGIN IMMEDIATE` transaction and taking no lock when no row is
  `UNKNOWN`.
- Connection settings (PAN-6436): `overdeck.db` and `cache.db` connections apply
  `applyConnectionPragmas` (`src/lib/database/driver.ts`): WAL, `synchronous = NORMAL`,
  `journal_size_limit` 64 MiB, `temp_store = MEMORY`, and a 64,000 KiB page cache on the
  main thread or 16,000 KiB in worker lanes (read-only opens use 32,000 KiB and
  `query_only`). The dashboard runs `EventStore.compact()` every 6 hours
  (`startEventStoreCompaction`, dashboard only; CLI callers of `initEventStore()` start
  no timer), which also prunes `git_operations` older than 30 days. `embeddings.db`
  connections apply the same helper with a 16,000 KiB page cache and `mmap_size = 0`, so
  the multi-gigabyte file never inflates RSS (PAN-6437).
- Transaction lock mode (PAN-7044): `SqliteDatabase.transaction()` runs `BEGIN IMMEDIATE`
  unless the caller passes `'deferred'`. It takes the write lock before the first read, so
  a competing writer is waited for (5 s `busy_timeout`) instead of failing the later write
  with `database is locked`. Pass `'deferred'` only for a transaction that never writes.
  When a poll or a GET route reaches a transaction that usually writes nothing, check with
  a plain read first, as `expireDue` in `src/lib/overdeck/bot-task-records.ts` does.
- Idle reap (PAN-6437): each lane counts the jobs posted to its current worker that the
  worker has not answered yet, aborted jobs included. When the count is 0 with no serial
  waiters for `IDLE_WORKER_TTL_MS` (300,000 ms), the main thread retires the worker and
  posts `{ control: 'shutdown' }`; an idle worker closes its `embeddings.db` and
  `overdeck.db` handles and exits with code 0, and a worker still alive after 2,000 ms is
  terminated. The next job on the lane spawns a new worker. `exit`, `error` and `message`
  events from a retired worker (reaped, or replaced after a semantic cancel or timeout)
  never touch the lane's current worker or its jobs. The `poll` lane, polled every 60 s,
  stays warm.
- Worker implementations live in `src/dashboard/server/services/dashboard-db-worker.ts`.
  Add each new operation to both `dashboard-db-task.ts` and the worker dispatch table so
  the main thread and worker remain type-safe.
- The dashboard runs the built bundle, where `dashboard-db-worker.js` is its own entry in
  `dist/dashboard/` (`src/dashboard/server/tsdown.config.ts`). `dashboard-db-task.ts`
  resolves it from the `dist/` root, like the memory FTS worker, so it is found whichever
  chunk the bundler puts the task module in.
- Under a source run (Vitest, `tsx`) `dashboard-db-task.ts` loads as `.ts`. Node's type
  stripping does not rewrite the worker's `.js` import specifiers, and a `--import tsx`
  flag in `execArgv` does not reach a worker thread, so a raw `.ts` worker dies on its
  first relative import. The `.ts` branch instead boots the thread through an `eval`
  bootstrap that registers `tsx`'s resolver and then imports `dashboard-db-worker.ts`
  (PAN-3930). Bun runs the `.ts` worker directly. Tests that boot the real worker call
  `__testInternals.terminateWorkers()` in `afterEach`.
- That bootstrap is `spawnModuleWorker` in `src/lib/module-worker.ts`; start any new
  worker thread through it. The memory checkpoint worker uses it too:
  `src/lib/memory/checkpoint-client.ts` resolves `dist/dashboard/checkpoint-worker.js`
  from dashboard chunks and `dist/lib/memory/checkpoint-worker.js` (a root
  `tsdown.config.ts` entry) from CLI chunks such as `pan memory backfill`.
- The memory FTS worker uses it as well. `src/lib/memory/fts-db.ts` resolves
  `dist/dashboard/memory-fts-worker.js` from dashboard chunks and
  `dist/lib/memory/fts-worker.js` from CLI chunks. From source, only Vitest runs FTS
  statements inline (memory tests mock modules and change `OVERDECK_HOME` per test,
  and neither reaches a worker thread). A `tsx` run uses the worker.
- Jobs that wait or run for more than one second emit
  `[db-jobs] slow: op=<operation> lane=<lane> waitMs=<n> runMs=<n> depth=<n>`.
  The line identifies whether queue delay or worker execution caused the slowdown.
- `costReconcileSweep` walks and parses transcript files in the `long` lane. The main
  thread records progress batches of up to 250 events or 100 file verdicts (one worker
  round trip per batch, not per file) and writes each batch's verdicts in one transaction
  (`recordFileReconcileStates`) through the canonical write doors, acknowledging each
  batch before the worker continues its single-pass scan. This limits transfer memory
  without repeated parsing while preserving EventBus publication and durable skip-cache
  updates. (The `claude-correction`, `claude-makeup` and `claude-double-count` sources are the exception: see "Usage page".) Each file's state row stores `(mtime, size, verdict, inode, byte_offset)`
  (PAN-6442). Claude, pi and ACP transcripts are read from `byte_offset` when the same
  inode grew and the stored hash of the 4 KiB before the cursor still matches, and from
  byte 0 otherwise (a new inode, a shrink, or a rewrite in place). Codex, Prime Agent and
  oh-my-pi files are re-parsed in full when changed, because their cost is computed from
  the whole file. The startup sweep and one sweep an hour walk every agent directory; the
  5-minute sweeps in between walk only agents seen live in the last 30 minutes and are
  skipped when there are none (PAN-6484). The pi collector reads an agent's `state.json`
  only when one of its transcripts changed, and never opens `appserver-events.jsonl` or
  `acp-session.jsonl`.
- Cost polling, conversation-list ledger totals, and search counters use shared worker
  snapshots on the `poll` lane. Concurrent refreshes coalesce. Cost snapshots refresh
  after 15 seconds; search counters refresh after 60 seconds and read `lastIndexedAt`
  from `max(file_cursors.updated_at)` rather than scanning every row of the `chunks`
  table (PAN-4312 — that scan cost ~9s on a 3GB embeddings DB). Successful values remain
  usable for at most five minutes during refresh failures, with a five-second retry
  backoff. Search configuration, provider availability, and runtime health are still
  read per request. The per-issue cost snapshot (`getCostsByIssue`) reads
  `cost_issue_rollup`, a trigger-maintained table of ~3k grain rows
  (`src/lib/overdeck/cost-issue-rollup.ts`), instead of aggregating every
  `cost_events` row (PAN-4724: ~1.5 s → ~5 ms per refresh).
- Agent resource costs use one grouped worker query and a 15-second shared snapshot,
  invalidated when agent membership changes. Hourly burn remains twice the sum in the
  last 30 minutes, with the inclusive cutoff and rounding to cents preserved. SQLite's
  more accurate summation can correct a cent at a half-cent floating-point boundary.
  Resource polling no longer materializes each agent's full ledger history. Lifetime
  totals come from the trigger-maintained `cost_agent_rollup`; only the 30-minute window
  reads `cost_events`, over `idx_cost_agent_id` (PAN-6484).
- `subscribeConversationMessages` resolves the conversation row with a `read`-lane point
  lookup (`getConversationByName`), then resolves transcript paths on the main thread and
  shares worker parse results across subscribers. The Claude initial transcript snapshot
  goes through `sharedTranscriptParser('claude-window')`: reused while the file's stat
  signature is unchanged (`'claude-initial'` parses the whole file and serves only a shared
  session's full history), with each subscriber getting its own copy of the mutable
  parse-state containers (`parseStateFromSnapshot`), since the incremental parser mutates
  those containers in place and a shared copy would corrupt other subscribers. A missing
  session file (a freshly spawned conversation subscribing before its transcript exists)
  still dispatches an uncached parse rather than throwing; `watchConversation` then polls
  until the file appears. Codex consumes appended records; other full-parser harnesses
  still parse changed files in the worker. The first event is a windowed snapshot
  (PAN-4558): the newest contiguous slice of at most 75 timeline rows and 960 KiB of
  encoded entries (`CONVERSATION_WINDOW_MAX_ROWS` / `CONVERSATION_WINDOW_MAX_BYTES` in
  `packages/contracts/src/conversation-window.ts`), plus up to 10 pinned open tool calls,
  so the whole event stays under 1 MiB (`CONVERSATION_PAYLOAD_BUDGET_BYTES`, enforced by
  `conversation-payload-budget.test.ts`). Its `window: { cursor, hasOlder, transcript }`
  field names the oldest loaded row (an encoded timeline key) and the transcript file
  (`"<dev>:<ino>"`); older rows page in over HTTP (below). After the snapshot come changed
  message/tool rows and metadata. Every later snapshot (a file reset or a full-parse
  reorder) is windowed too, and explicit resets replace history after
  truncation/replacement; metadata snapshots clear removed plans or compact boundaries.
  The Claude stream starts its file watcher right after the first event; the subagent list
  (`{ kind: "subagents" }`) is computed in the background and may arrive after the first
  deltas (PAN-6467). The handler logs `[ws-rpc] subscribeConversationMessages invoked
  conversation=<name> agentId=<id|-> resume=<yes|no>` on every subscribe, before any lookup.
  Each Claude stream logs `[conv-stream] open <name>[ agent=<id>] first=<resume|snapshot>
  messages=<n> workLog=<n> initialParseMs=<ms>` once and `[conv-stream] close <name>[ agent=<id>]
  deltas=<n> lifetimeMs=<ms>` when it ends, and warns `[conv-stream] <name>: first subagent
  listing took <ms> ms; deltas were not blocked` when the first listing exceeds 5 s
  (`SLOW_SUBAGENT_LISTING_MS`).
  An open stream never depends on a single change signal (PAN-6558). The Claude stream
  (`followConversationSession`) re-resolves its transcript on every write-door
  session-changed notice and every `RECONCILE_INTERVAL_MS` (5 s), and switches with a reset
  snapshot when the resolved file differs, so a rotation announced in another process, or
  never announced, still reaches the view; a null or failed re-resolve keeps the current
  stream. Its resolver reads the same file a reload reads: the cwd-computed
  `sessionFilePath` when it exists, else the by-id search `findClaudeSessionFileById`
  across project dirs. Once a full-parse stream has content it stats its transcript every
  `FULL_PARSE_RECONCILE_MS` (5 s) and re-reads it when the stat signature changed or the
  last parse failed, even when the directory watcher missed the event, failed to attach or
  emitted `error`; it re-resolves the path every `FULL_PARSE_RERESOLVE_MS` (30 s) and
  switches files when the transcript moved (a Codex thread on a new rollout). Parse jobs
  coalesce only for the same stat signature: `sharedTranscriptParser` puts the signature in
  the job payload, so a request made after an append never joins, or caches, a parse that
  started before it. Log lines: each full-parse stream logs `[conv-stream] full-parse open
  file=<path> first=<resume|snapshot> messages=<n> workLog=<n> initialParseMs=<ms>` once,
  `[conv-stream] full-parse close file=<path> deltas=<n> reconciles=<n> lifetimeMs=<ms>` when
  it ends, `[conv-stream] full-parse reconcile re-read <path>: the watcher reported no
  change` the first time the reconcile re-reads, and `[conv-stream] full-parse switch <old>
  -> <new>` on a path switch. A Claude stream that switches on the timer logs
  `[conv-stream] <name>: transcript re-resolved to <path> without a session-change notice`.
  The Claude watcher (`watchConversation`) warns `[conv-watch] fs.watch failed (<code>)` or
  `[conv-watch] fs.watch ended` once when it falls back to 500 ms polling (never on a stop),
  and `[conv-watch] reconcile found <n> unread bytes in <path>; fs.watch missed them` once
  per watcher.
  Selection lives in `services/conversation/window.ts` and keeps full rows server-side.
  The Claude stream also emits `backgroundTasks` events for the main transcript's background
  Bash commands; see [docs/CONVERSATION-BACKGROUND-TASKS.md](CONVERSATION-BACKGROUND-TASKS.md).
  - **Bounded transcript memory (PAN-5211).** One Codex rollout once held about 1.2 GB of
    tool output (base64 screenshots) in the dashboard heap. Parsing is now bounded both in
    what it reads and in what it keeps:
    - The incremental reader (`services/incremental-transcript-reader.ts`) splits lines on
      byte `0x0A` and scrubs every `data:image/<format>;base64,…` data URL to
      `[image: <format>, <N> KB]` before it decodes or runs `JSON.parse`. Each record
      reaches the accumulator with its byte location (`{ offset, length }`).
    - A line still over 8 MiB after the scrub is not parsed whole. An output for a call in
      the window becomes a `bodyOmitted` entry with `resultBytes`; anything else becomes a
      "Skipped a <X.Y> MB transcript record" info row.
    - A cold open of a transcript over 64 MiB reads only its last 64 MiB (tail read). Token
      totals stay correct because Codex `token_count` totals are cumulative. Cost also needs
      the pricing model, which only `turn_context` records carry, and one long turn can fill
      the whole tail. So a tail read first pushes the newest `"type":"turn_context"` line
      before the tail (scanning back up to 64 MiB, then the head of the file). That line
      creates no row, so it changes no ids or sequences.
    - Stored tool results cap at 65,536 characters (first and last 32,768, joined by an
      "omitted" marker) through `services/conversation/tool-result-bounds.ts`, for Codex,
      pi, prime-agent, ohmypi and kimi. ACP keeps its 500-character cap.
    - The reader cache and the main-thread snapshot cache (`shared-transcript-parser.ts`)
      budget retained characters, not file bytes: 32 Mi characters in total and a 16 Mi
      hard cap per entry. The reader cache returns an entry over the cap and drops it. The
      snapshot cache moves it to a separate cache of over-cap results with its own budget of
      64 Mi characters (`OVERSIZED_SNAPSHOTS_MAX_RETAINED_CHARS`, PAN-7155), so a viewer who
      reconnects while the file's device, inode, size and mtime are unchanged causes no read,
      and a very large conversation never evicts the ordinary snapshots. A result larger than
      that budget is not kept. The reader cache
      keeps at most 32 files by default (`DEFAULT_INCREMENTAL_READER_MAX_FILES`, which the
      `maxFiles` option overrides), and the snapshot cache (`MAX_SNAPSHOTS` in
      `shared-transcript-parser.ts`) keeps 8. Each budget applies per cache. There are
      five caches: the reader cache on the main thread, the reader cache in the worker
      parse lane, the snapshot cache, its over-cap cache, and `messagesCache` in
      `conversation-reads.ts`,
      which evicts by count (100 entries) and has no character budget. There is no
      dashboard-wide limit.
    - List enrichment's activity summary (`services/conversation/activity-summary.ts`,
      PAN-6479) keeps a 512-entry LRU (`ACTIVITY_SUMMARY_CACHE_MAX`) of scalar facts
      only — last message id, message count, raw working and tool state, mtimes — never
      messages. Each call re-applies the 30 s tool, 180 s working and 300 s ACP stall
      rules at the current time, so a cache hit never freezes a spinner. For Codex it
      calls `parseCodexConversationActivity` (`services/codex-conversation-parser.ts`),
      which reads the last 512 KiB of the rollout (the preceding 3.5 MiB too when that
      window has no message, turn-end or tool record). Only when even that 4 MiB holds no
      such record does it fall back to the chat-panel parser for that file.
    - Codex rows carry record-offset sequences: a row's `sequence` is the byte offset of
      the record that created it, and its id is `codex-user-@<offset>`,
      `codex-agent-@<offset>` (or the `call_id` for tool rows), so a record has the same id
      in every parse. The Codex accumulator keeps a window of its newest rows: past 16 Mi
      retained characters it drops the oldest rows down to 12 Mi.
      `ParseResult.historyStartOffset` is the byte offset of the oldest record held; above
      0 the conversation is bounded and older history exists only on disk.
    - **Claude transcripts (PAN-7155)** follow the same limits through
      `services/conversation/claude-transcript-reader.ts`. A first read of a file over 64 MiB
      parses only its last 64 MiB. A later read of the same file (same device and inode, and
      the first and last 4 KiB of the parsed part unchanged) parses only the appended bytes;
      anything else starts over. The parse lane, the HTTP message reads and the agent
      conversation route all use it, each with its own cache. A Claude row's `sequence` is the
      byte offset of its record, so a row has the same number in every read, and a search hit
      (`conversation-message-resolver.ts`) parses only the line it points at. Older pages and
      tool bodies come from disk, as for Codex; `ParseResult.historyFormat` selects the Claude
      parser. Results are not cut to 65,536 characters. A tool call from before the window that
      never finished, or finished late, stays in memory but takes no part in paging
      (`rowsInWindow` in `window.ts`): the first window shows it only while it is open, and the
      disk page that covers its record returns it.
    - A Claude read that starts inside the file has partial totals (`parsedFromOffset` > 0). They
      never replace the stored conversation totals, and `GET .../messages` returns the stored
      ones. The cost shown in the dashboard comes from the cost ledger, which grows with the
      file. `GET /api/agents/:id/conversation` returns the partial sums; nothing displays them.
      Effort, permission mode, a plan and compaction markers from before the part read are not
      known. `?window=all` still reads a bounded Claude conversation whole, in the parse lane.
    - **Forks and compactions (PAN-7161)** read a Claude transcript from its last compaction, not
      from byte 0. `findLastRecord` (`src/lib/transcript-last-record.ts`) reads back from the end
      of the file to the newest record of a kind and decodes only lines that hold its marker. The
      fork copy starts at the last `compact_boundary`, a smart summary at the last compaction
      summary, and `estimateContextTokens` stops at the last turn with usage. They then read
      line by line (`streamAllLines`), so a transcript longer than Node's longest string (about
      512 MB) works. The heuristic fallback summary still reads every line, because it lists the
      first messages and all files.
    - Windows of a bounded conversation (initial, paged and WebSocket) carry
      `bounded: true` and `hasOlder: true`. The timeline shows "Large conversation: the
      dashboard keeps recent history in memory and loads older history from the
      transcript as you scroll up." Older pages come from disk through
      `services/conversation/codex-transcript-ranges.ts` (`selectHistoryPageBefore`, which
      reads 8 MiB ranges and doubles up to 64 MiB). At a range boundary, a call whose output
      lies after the range is marked `bodyOmitted`, so expanding it reads forward from the
      call to its output. If that output is already in memory, it also shows as a stand-alone
      "Tool result" row with its own `codex-tool-out-@<offset>` id. A record longer than
      64 MiB just before a range is skipped, so paging moves past it.
    - Expanding a row that came from a disk page sends its `sequence` as `?seq=<n>`. When
      the in-memory parse lacks the id, the server checks that `seq` is a line start and
      parses forward from it until the row has its output.
    - Codex bookmarks saved with the old counter ids (`codex-user-3`) are migrated on the
      first bookmark list (`src/lib/overdeck/codex-bookmark-migration.ts`). The pass counts
      rows by the old parser's rules (every call id kept, oversized records counted by
      kind), applies all renames in one transaction, and records success for the life of
      the process; a pass that could not read the transcript runs again on the next list.
      Ids it cannot map are left alone.
    - Every other consumer of a bounded conversation sees only its in-memory rows:
      title generation, retitle, title refinement and the admin title backfill read the
      newest rows; conversation diffs cover the in-memory rows only;
      `readFlywheelTranscript` reads the newest rows; the unwindowed agent body and
      Codex `?window=all` exports hold only the in-memory rows, with bounded results; and
      `listCodexSubagents` loses the `spawn_agent` match for calls outside the window and
      falls back to the thread's own metadata.
  - Wire projection (`services/conversation/wire-projection.ts`): on every windowed or
    paged body and every WS event, a tool `result` over 4 KiB is replaced by
    `resultBytes` and a `detail`/`toolInput` string over 4 KiB is cut to a 512-character
    preview; either change sets `bodyOmitted: true`. Expanding such a row fetches the
    full entry from a tool-body route (below). Picture data never goes on the wire: a tool
    row has `pictures` (PAN-7375), one `{ mediaType, bytes?, width?, height? }` for each
    PNG, JPEG, GIF or WebP in its result, in order. `bytes` is missing for Kimi, and
    `width` and `height` are there only when Claude Code named the original size. The
    picture route (below) serves the data.
  - Resume on resubscribe (PAN-4558, #3778): the subscribe payload may carry
    `resume: { afterSequence, openIds, transcript }`, read from the client's cache at
    every (re)subscribe. When the transcript id matches, every row has a numeric
    `sequence`, and the delta fits the byte budget, the first event is
    `{ snapshot: false, metadataSnapshot: true }` with only rows newer than
    `afterSequence` plus the current copy of each still-open row the client named.
    Otherwise it is a windowed snapshot with `reset: true` (an empty fallback carries
    no reset, so an empty re-read never wipes the view).
  - Client cache: `conversationHistory.ts` merges a windowed snapshot or HTTP body into
    the cache by cursor. Paged-in older rows and rows newer than the response are kept;
    a reset, a gap, a different transcript, or a window that reaches the first row
    replaces the cache.
  - The client shows the loading skeleton until the first WS payload arrives, and falls
    back to HTTP `GET .../messages` only after `MESSAGES_HTTP_FALLBACK_MS` (1500 ms) pass
    without one (`useMessagesHttpFallback`, PAN-4312). An HTTP history read that passes the
    20 s limit of `fetchWithTimeout` is sent once more while the skeleton stays
    (`retryHistoryRead`, PAN-6128): the server still holds the read or its result. Only a
    second timeout shows the error. Resume, switch-model, and fork
    completion re-read over HTTP with `queryClient.fetchQuery({ ..., staleTime: 0 })`
    rather than `invalidateQueries`, since `invalidateQueries` does not refetch a
    disabled query, and `fetchQuery` without `staleTime: 0` would return cached data
    without a request whenever a recent stream event left the query fresh under the
    app's default 30 s `staleTime`.
  - Context usage comes from the parse result (`contextUsageFromParseResult`) on both the
    WS path and HTTP `/messages`, instead of a second file parse. `GET
    /api/conversations/:id` uses `computeContextUsage`, which keeps a per-transcript usage
    fold validated against the file's inode, size and mtime: a repeat read with an
    unchanged transcript never reopens the file, and a grown transcript reads only the
    bytes appended since the last call (PAN-5812). It re-reads the active window from the
    last compact boundary after a new compaction, a shrink, an inode change (a rewind
    writes a new file) or an in-place change that did not grow the file.
  - On a busy dashboard every awaited I/O step costs a full event-loop turn (40-80 ms
    measured in PAN-5805), so these routes avoid long chains of sequential awaits.
    `GET /api/conversations` answers from the last finished list build (up to 60 s old)
    and starts a refresh in the background once that build is 2 s old
    (`getEnrichedConversationList(…, { allowStale: true })`). It lays the page's current
    DB rows under the snapshot's enrichment (`withCurrentRows`), so a new row shows at
    once, an archived row drops at once, and a row that has ended never reads as live.
    A row inside the 10-minute spawn window reads as live once its SessionStart hook has
    written `~/.overdeck/agents/<session>/ready.json` after the row's creation; the hook
    writes that file directly, so this holds when its heartbeat POST (0.5 s curl timeout)
    lands in `pending-events.jsonl` on a busy dashboard.
    `invalidateConversationListEnrichmentCache()` (the PAN-1577 move) drops the snapshot,
    so the next request waits for a fresh build. Other callers of
    `getEnrichedConversationList` (lanes, shared conversations) still get fresh builds.
    On page 1 the linked-machines merge (`getMergedConversationList`) reads its context
    (this machine's environment id plus the remote-lane stand-ins and their lane fields)
    from the same kind of cache: up to 60 s old, refreshed in the background once it is
    2 s old, so a request does no lane I/O. A stand-in archived here or by its owner
    (`mirror.ownerArchived`) is left out of the merge (`isListedRemoteLane`), and lane
    fields are computed only for the runs of listed stand-ins. A remote lane launch or
    reap through `/api/lanes` drops that context (`invalidateConversationMergeContext`),
    so a newly launched remote lane nests under its orchestrator on the next request.
    Local lane changes keep it, so they never make a list request wait for a rebuild.
    `GET /api/conversations/:id` starts its independent reads together.
  - A new conversation's panel leaves "Starting…" on its SessionStart hook: the hook's
    `agent.activity_changed` heartbeat for the conversation's session name reaches
    `agentRuntimeById` over the domain-event socket, and inside the 10-minute spawn
    window a non-stopped runtime event at or after the row's creation sets
    `sessionAlive` (`useSessionStartedConversation`, `sessionStartSignal.ts`). Outside
    the window the list stays the authority. The conversation list polls every second
    while a row is inside its spawn window (`conversationListPollMs`), every 2 s while a
    fork is pending, and otherwise every 10 s; older rows with no session and no
    `endedAt` never speed it up.
  - A new conversation's first message shows at once, before the transcript exists
    (PAN-7143). After a successful create, every local create path that sends a first
    message (`postNewConversation`, the options dialog on this machine, and the Home
    composer) stores a record in `lib/firstMessage.ts`: in memory and in `localStorage`
    under `overdeck:first-message:<name>`, so it survives the Home composer's page load,
    a reload, a tab switch and a pane window's hand-off. A scheduled first message and a
    `/pan` command store none. `useFirstMessage` puts the record first in the timeline,
    and `FirstMessageNotice` replaces the full-pane placeholders while it shows. The
    record counts as saved when a server `user` row contains its body (whitespace
    collapsed), or one attachment path when it has no body, or when older history is not
    loaded. That check runs during render, so the two copies never paint together; an
    effect then deletes the record. The record is separate from the composer outbox
    (`composerStore.optimistic`): it has no "not found" timer and no Resend, so a slow
    start cannot offer to send the message twice. Recovery is **Copy**, plus
    **Discard** once the message will not arrive by itself. Storing a record deletes
    stored records older than 7 days.
  - The discovered-sessions rescan (`conversation-rescan-scheduler.ts`, 45 s after start
    and every 6 hours) runs on the dashboard db worker (`scanConversations`), like the
    manual scan, never on the main thread. While host CPU is saturated the boot pass
    re-checks every minute and waits up to 15 minutes (PAN-5974). `scan()` reports
    progress at most once per 500 ms plus the final state: each report waits for a
    main-thread acknowledgement, and one per skipped transcript held a 20,000-file
    rescan to about 200 s on a busy dashboard. Every scan (boot, interval, Scan button,
    `pan conv scan` over RPC) runs as one `discoverConversationFiles` job and then
    1,000-file `scanConversations` jobs (`runChunkedConversationScan`, PAN-6484), so
    other `long`-lane jobs run between chunks.
  - `/diffs` polls only while the conversation's session is alive (an ended conversation
    cannot gain new edits), runs one `git diff` pair per repo across every edited turn
    instead of one pair per turn, and caches its result for 30 seconds keyed by the
    transcript's size and mtime (repo `HEAD` is not part of the key, since `git diff
    <base> -- <paths>` compares against the working tree either way).
  - The diffs and changes routes' `:name` accepts the conversation's name, its numeric
    row id, or its session id `conv-<name>` (the value of `$OVERDECK_CONVERSATION`): an
    exact name match wins, and only then does a `conv-<name>` id resolve by the name
    without `conv-` — the same two spellings the isolated-agent fence authorizes
    (PAN-6704).
  - `/diffs/vs-main` (conversations and agents) diffs the repository three-dot
    (`<base>...HEAD`, committed changes only) against the project's configured default
    branch (`workspace.repos[].default_branch`, then `workspace.default_branch`, then
    `main`; `pr_target` is not used), resolving the local branch before `origin/<branch>`;
    a missing branch yields `baseRef: null` and an empty file list. For the cwd
    repository, `/diffs/full` returns only the conversation's attributed files (the
    `GET /api/conversations/:name/changes?scope=conversation` set) (PAN-5408), and
    each file's patch holds only the conversation's own changes (PAN-5418,
    `src/lib/overdeck/conversation-diff-own.ts`). When nothing else changed the file
    between the conversation's commits, the patch is one ordinary diff from the parent
    of its first attributed commit to its last attributed commit (or to the working
    tree when it has an uncommitted edit). Otherwise the file gets one per-commit
    section per attributed commit, plus an `Uncommitted changes` section; each section
    starts with an mbox `From <sha>` / `Subject:` preamble that the diff window shows
    as a label, and every plain patch comes before the first section. Each file's
    counts are the per-file sums of the Changes API. Untracked attributed files render
    as new-file patches; other repositories are still scoped from the transcript's
    edit records. It returns `files`
    and honors `?file=`. The conversation diff routes live in
    `routes/conversation-diffs.ts`.
- Global issue updates use `issues.delta`, keyed by issue identifier (`identifier`,
  else `id`; PAN-6439): `upserts` carries complete changed or new rows, `removed`
  carries the keys of rows that left, `order` carries the full key order only when
  the order changed, and `unkeyed` carries rows with no usable key (or a duplicate
  key) at their index. One updated issue moving to the top sends one row plus the
  key list, not the whole list. Initial/reconnect snapshots retain all rows and
  descriptions. The shared reducer (`applyIssueDelta`) keeps unchanged rows' object
  identity, and rows compare with a structural `deepEqual`, never `JSON.stringify`.
  These projections use in-memory publication and never enter the durable event log.

**Conversation loading and delivery:**
- A `/conv/<id>` deep link loads that conversation directly, independently of the
  conversation list. Favorites, pending-input state, and normal list navigation remain intact.
- Issue Session tabs load agent transcripts through
  `GET /api/agents/:agentId/conversation`. For Claude agents, the route checks the
  durable `sessions.json` index from newest to oldest until it finds an existing
  JSONL. Legacy launcher/runtime/state pointers are eligible only when the index is
  absent. A 404 names the agent and every path checked. Since PAN-3959, each
  harness's capture point records the transcript's absolute path in the entry it
  writes at session start, so resolution is a newest-first lookup over recorded
  paths; per-harness path formulas apply only to pre-PAN-3959 entries that predate
  that recording.
- `src/lib/agents/transcript-resolver.ts` is the single resolver: the agent
  conversation route above, the `/ws/rpc` synthetic-agent stream, enrichment, and
  the summary-fork/handoff transcript adapters all call it — no other path re-derives
  an agent's on-disk transcript layout.
- The `/ws/rpc` synthetic-agent stream watches every root a transcript could still
  appear under. A root whose watch attachment fails (e.g. the directory does not
  exist yet) is retried on the next event fired by a surviving watcher — there is no
  timer or poll. If every watch attempt fails, the stream stays in `discovering`
  until an operator or later launch creates one of the watched roots.
- Pull requests on conversations (PAN-3822): the `conversation_pull_requests` table
  holds PR links keyed by host/repository/number with a `source`, a `dismissed_at`
  tombstone, and a `snapshot_json`. The pull-request sync sweep
  (`services/pull-request-sync-service.ts`, primary dashboard only, boot +30 s then
  every 60 s; a folder's project is kept until projects.yaml changes, and a folder that is
  gone is not read for a branch, `pr-sync-folders.ts`, PAN-7548) reads each GitHub project's
  combined PR listing once per sweep
  (`readRepoPullRequests` — PAN-5042: the open plus the closed read; for a polyrepo
  project, the listings of its GitHub member repos, never its wrapper root, PAN-5791),
  links every PR
  whose head branch equals a conversation's branch (`resolveConversationBranch`: a
  linked worktree's, an agent's, or — PAN-4457 — a live operator conversation's branch
  in the primary checkout, via the backend-agnostic pane inventory, `getBackendPanes`;
  liveness unknown or the inventory degraded skips primary-checkout matching that
  sweep; never the default branch) as a `branch` link, and refreshes stored snapshots of linked PRs
  by due rule: unsynced and open every sweep, closed every 15 min, merged never. A row
  from the closed listing never carries `statusCheckRollup`, so a refreshed snapshot
  keeps the link's last observed checks instead of resetting to a bare
  mergedAt/state guess (`snapshotFromGhRow`'s `previous` parameter). A
  due GitHub link no listing covered gets one `gh pr view` (the fallback), and 3
  consecutive failed reads skip that repository for 15 min. The last-read times
  and failure counts are in memory only. The watches of `watch_pull_request` are compared
  when the local GitHub state changes (`services/pull-request-watch-looks.ts`, PAN-7624);
  the sweep compares only those whose PR that state does not hold. A change of a link emits the in-memory
  `conversation.pull_requests_changed` event, which bumps `conversationsListRevision`.
  `GET /api/conversations` rows carry `pullRequest` (the effective link from
  `resolveEffectivePullRequest`) and `pullRequestCount`, read with one SQL query per
  page. The door is `src/lib/overdeck/conversation-pull-requests.ts`. Explicit links
  go through `conversation-pull-request-commands.ts`, which parses the ref
  (`packages/contracts/src/pull-request-ref.ts`, shared with the dashboard: PR/MR URL, `#42`, `owner/repo#42`) and refuses a
  repository not configured for the conversation's project
  (`foreign_repository`). The check is skipped when no repository resolves at all
  (PAN-6721): a full PR/MR URL is accepted outright, and a short ref returns
  `invalid_ref` naming the resolved project key and its `github_repo`/`gitlab_repo`
  setting, or that the conversation has no project and no origin remote. The dashboard routes
  (`GET/POST/DELETE /api/conversations/:name/pull-requests`, the DELETE takes
  `?ref=`) and `pan conv link-pr`/`unlink-pr`/`prs` both call it. An unlink always
  sets `dismissed_at` rather than deleting, so the sweep cannot re-add the PR. A
  `manual`/`agent` relink clears it; a `created` link does not. `created` links
  come from `linkCreatedPullRequestToIssueConversations`, called after
  `createReviewArtifact` in `review-artifacts.ts` and `pan done`: every
  non-archived agent conversation with that `issue_id` gets the PR, and so
  (PAN-4457) does every non-archived, non-vault operator conversation whose
  `cwd` is at or under the issue's `workspacePath` (matched with SQLite
  `instr()`, never `LIKE`, so a path containing `_` or `%` isn't a wildcard).
  Issue and workspace row badges (`FeatureItem.tsx`, `frame/WorkspacesSection.tsx`) read
  `DerivedIssueState.pr` through `issuePullRequestBadgeLink`, never a
  conversation link. `startRequestReviewPipeline`
  (`routes/workspaces/review-pipeline.ts`) calls
  `refreshIssuePullRequestStateNow` (`services/issue-pr-refresh.ts`) right
  after journalling an accepted review request, which invalidates the repo's
  cached PR listing (every GitHub member repo's for a polyrepo project, PAN-6816) and schedules a derived-state refresh for the issue, so
  the badge appears within seconds of `pan done` opening the PR. Other reads,
  all in `routes/conversation-pull-requests.ts`: `POST …/pull-requests/sync`
  (forced `gh pr view` refresh of every live, unmerged link), `GET
  /api/pull-requests?state=&project=` (every live link, with its conversation and
  effective project), `GET /api/pull-requests/conversations?url=` (reverse index),
  and `pullRequest` + `pullRequests` on `GET /api/conversations/:id`. A new table
  goes in the init migration AND a `runSchemaTopUp` in `ensureRuntimeIndexesSync`,
  and bumps `OVERDECK_TABLE_COUNT`.
- Links to the tracker page of an issue (PAN-4714, PAN-8088): `TranscriptLink`,
  which renders every link of `ChatMarkdown`, passes them to `TrackerIssueLink`
  (`components/issue-link/`), in a conversation and in every other text. The
  address is read with `parseTrackerIssueUrl` / `resolveTrackerIssueId`
  (`@overdeck/contracts`) against the rows of `/api/registered-projects`:
  `issueTracker` (where the issues are read), the issue prefixes, `githubRepo`,
  and for Jira `jiraSite`. For GitHub the matched project must be the home of
  the ticket (`homeOfIssue`, `lib/issueHomes.ts`). A plain click reads the query
  cache, sends no request and calls `openIssueFromClick(id, { trackerUrl })`;
  [docs/ISSUE-VIEW.md](ISSUE-VIEW.md) lists what opens the tracker instead,
  such as a link to the issue that is on the screen (`isIssueOnScreen`,
  `lib/issueOnScreen.ts`, PAN-8072). A
  chat message names its issue with `parseTrackerIssueMention`, which also
  reads the address of a comment. An issue number of a known project in a
  conversation is a link too: `components/chat/remarkIssueReferences.ts`
  (PAN-8027). The link only intercepts the click when
  `IssueDrawerAvailableContext` (`components/drawer/issueDrawerAvailableContext.ts`,
  a leaf module with no component imports, to avoid a circular dependency
  back through `IssueDetail` → `DrawerAgentSession` → `ConversationPanel` →
  `ChatMarkdown`) is
  `true` — provided by the main `App.tsx` layout, which is the only host
  that mounts `<IssueDrawer />`, and withdrawn inside what covers the drawer.
  The standalone pop-outs
  (`/popout/conversation/<id>`, `/popout/flywheel-conversation`) and the
  mobile app (`/m`) also render `ConversationPanel` but don't mount the
  drawer, so the context defaults to `false` there and issue links keep their
  plain new-tab behaviour (review fix after the first PAN-4714 review cycle
  found the click otherwise went to a nonexistent drawer). PAN-4717: the
  drawer opens even for an issue absent from the dashboard snapshot —
  `useIssueData` subscribes `subscribeIssueEvents` regardless, and
  `backfillIssue` (PAN-3659) loads aged-out closed issues, whose row arrives
  as `issues.delta` on the global stream. `backfillIssue` cannot load a
  current-cycle-filtered (backlog, canceled) or otherwise unresolvable issue,
  so the link passes its own href as `trackerUrl`,
  stored as `drawer.trackerUrl` (never written to the URL), and the header's
  tracker button falls back to it when the issue row carries no `url`.
- Conversation schedules (PAN-4640): the `conversation_schedules` table holds one
  prompt, a 5-field cron, an IANA `time_zone`, `enabled`, `next_run_at`, and the
  last run's time, status (`delivered`, `failed`, `skipped`) and error, deleted with
  its conversation. The door is `src/lib/overdeck/conversation-schedules.ts`;
  recurrence rules (5 fields only, a valid zone, at least one future run, runs at
  least 15 minutes apart, DST-correct next run via croner, always `paused: true`)
  live in `conversation-schedule-recurrence.ts`. croner gets
  `fixedTimeRule: 'no-wildcard'`, so a pattern that names its hours and minutes
  keeps its runs at a clock change (PAN-7813). A stored cron that croner cannot
  read is claimed with a null next run, which switches the schedule off, and is
  recorded `failed` with the reason; the sweep goes on with the other rows.
  Switching such a schedule on again answers 400. The routes
  (`GET/POST /api/conversations/:name/schedules`,
  `PATCH/DELETE /api/conversations/:name/schedules/:id`, in
  `routes/conversation-schedules.ts`) and `pan conv schedule` both call the door.
  The sweep (`services/conversation-schedule-service.ts`, primary dashboard only,
  boot +30 s then every 60 s, non-overlapping) claims each due row with a
  compare-and-set `UPDATE` that advances `next_run_at` to the first run after the
  current wall clock, then fires: it resumes a stopped session with resume cause
  `message`, then delivers (`follow_up` on Pi).
  Claim-then-fire makes a fire at most once and collapses runs missed during
  downtime into one. A failed fire is recorded and never retried; an archived
  conversation's schedule is advanced and recorded `skipped`. The sweep is not a
  deacon-lite patrol: resume and delivery are in-process dashboard calls (the
  deacon child would need two internal HTTP hops and could not pass a resume
  cause), and a scheduled prompt follows the operator-message rule, so the
  deacon pause toggle does not apply.
  PAN-4657 adds the dashboard surface: `listScheduleSummariesForConversations`
  (one grouped query per list page) returns `nextScheduledRunAt` (the earliest
  enabled schedule's next run) and `scheduleCount`, spread into the list
  enrichment next to triage; the frontend renders them as a next-run badge
  (`ConversationRow.tsx`). A `conversation.schedules_changed` domain event
  (payload `{ conversationName }`, reducer bumps `conversationsListRevision`)
  is emitted by `emitConversationSchedulesChanged` on every successful
  POST/PATCH/DELETE in `routes/conversation-schedules.ts` and by the sweep
  after a delivered, failed, or skipped fire, so the list and the schedule
  dialog refresh without polling. A delivered fire also calls
  `clearConversationTriage` (nulls `settled_at`, `settle_reason`, and
  `snoozed_until` together) on the delivered-to conversation — the clear-chain
  head when the schedule's own conversation was superseded — so the run
  resurfaces it in Inbox. The dialog itself
  (`src/dashboard/frontend/src/components/chat/ConversationScheduleDialog.tsx`)
  is opened via `openScheduleDialog(name)` from the row's overflow menu and the
  tab menu (`ScheduleMenuItem`, hidden for a vault or linked row) and mounted
  once at the app root as `ConversationScheduleDialogHost`.
- Idle auto-settle (PAN-4655). `src/lib/overdeck/conversation-idle-settle.ts` holds
  the sweep: it groups the operator list by display root (the Command Deck D27 rule:
  critic → builder, else parent), keeps only roots that are not settled, not
  snoozed past the cutoff, not reset past the cutoff (`conversations.idle_reset_at`,
  written by unsettle and unsnooze), not released, and with no fork in progress,
  then drops any group with a member waiting on the operator (the pending-input
  feed) or with a live member whose transcript cannot be resolved. A member's
  activity is the newest of `created_at`, `last_attached_at`, and
  `readTranscriptLastActivityMs` (the file's modified time when it is older than
  the cutoff, else the last user/assistant record time in the tail, because Claude
  Code touches a running transcript without writing a record). When liveness or
  the feed is unknown the sweep settles nothing. It writes only roots, through
  `settleIdleConversation`, whose `UPDATE` re-checks settle, archive, snooze and
  `idle_reset_at` so an operator unsettle mid-sweep wins.
  `services/conversation-idle-settle-service.ts` runs it in the primary dashboard,
  boot +2 min then every 15 min, non-overlapping, skipped while the Deacon is
  frozen and with `OVERDECK_DISABLE_IDLE_SETTLE=1`, and invalidates the
  conversation-list cache after a settle. `services/conversation-sweeps.ts` is the
  host for PR sync, schedules, idle-settle and the settle pass. The days come from app_settings
  `conversations.auto_settle_idle_days` (default 3, `0` = off), read and written by
  `GET/PUT /api/conversations/triage/auto-settle` and `pan conv auto-settle-idle-days`.
- Waking and settling on merge (PAN-7712). Only the root of a thread is settled;
  `src/lib/overdeck/conversation-groups.ts` finds it and the thread's own members
  (the root and its successors, not lanes or critics).
  - **A person's message** wakes at delivery, whatever the settle reason:
    `withMessageOrigin` (`src/lib/agents/message-origin.ts`), which every delivery
    passes in the server and the CLI, calls `wakeConversation`
    (`conversation-wake.ts`) after a delivery with the origin `typed`. It wakes the
    row and its root. A delivered schedule does the same.
    `conversation-wake.ts` must not import the delivery code or the conversation
    list, so it only calls the listeners of `onSettleChanged`;
    `services/conversation-sweeps.ts` registers one that drops the list cache and
    emits `conversation.schedules_changed`.
  - **The settle pass** (`conversation-settle-pass.ts`) finds the rest. Its host is
    `services/conversation-settle-service.ts`, started by `conversation-sweeps.ts`
    in the primary dashboard: boot +45 s, then every 60 s, never two at once. It is
    not part of the PR sweep, which stops during a GitHub pause, and it runs while
    the Deacon is frozen. It first wakes, then settles.
  - **Wake:** a settled thread with a live member wakes when `wroteSince`
    (`conversation-wrote.ts`) says that somebody wrote after `settled_at`: a person,
    or an agent or Overdeck when the turn of that message ran for 2 minutes. A
    thread settled by `merge` also wakes when an issue of its finished PRs needs
    somebody (`services/issue-needs-somebody.ts`: a close-out with `needsYou`, or
    `not-live` with a failed deployment of the project).
  - **Settle on merge:** a rule over stored facts, asked again in every pass, so a
    restart loses nothing. The questions, cheapest first; the first "no" ends it:
    the root may settle (not the Flywheel, not released, no fork in progress, not
    settled, `autoSettlesOnMerge`); every PR of the thread's own members is finished,
    and the last one finished after `idle_reset_at` and after `snoozed_until`, because
    a snooze that ends by itself opens the thread too but writes nothing
    (`conversation-finished-prs.ts`; a PR linked after its finish does not count);
    no issue of them needs somebody; no stored message of a person since that
    finish; no member owns a PR watch; no member works, compacts or has a background
    task, and no worker of a member runs without a report; `wroteSince` that finish
    is empty, where the notice of the finished PR does not count; no member is in
    the pending-input feed. `settleMergedConversation` checks the row once more in
    its `UPDATE`.
  - Every wake writes `idle_reset_at`, so a thread that woke stays open until a
    later PR finishes. A read that fails changes nothing; the next pass asks again.
    A transcript is opened only for a thread still in question, and only when the
    file changed since the last look.
  - **The row:** `conversation-thread-fields.ts` adds `issueNeed` to an open root and
    `settledPullRequest` to one that a merge settled. `settledText`
    (`CommandDeck/conversation-triage.ts`) writes the words. `ConversationList` keeps
    a root that wakes under the mouse in Settled until the mouse leaves it.
- `GET /api/conversations/:name/messages` and `/message-locator` resolve registered
  rows first: a stored name, then (PAN-6469) a numeric id — the `rowid` shown in a
  `/conv/<id>` dashboard link — when no row has that string as its name. A name that is
  a session id with no row (a Cmd-K hit on an indexed transcript Overdeck never
  registered) falls back to an exact `<uuid>.jsonl` lookup under `~/.claude/projects/`,
  and then to the search index for the other harnesses (PAN-2649); it is served
  read-only (no composer). `agent-*` names never
  trigger a scan: work agents use `/api/agents/:id/conversation`, and subagent hits open
  their parent conversation with `?agentId=<bare id>` (PAN-3982).
  - Windowing and paging (PAN-4558): with no paging params the messages read returns the
    newest window and a `window` field. `?before=<cursor>&limit=<n>` returns the rows
    strictly older than the cursor (`limit` defaults to 75 and clamps to [1, 200]; a
    malformed cursor is HTTP 400 `{ "error": "Invalid cursor" }`) and combines with
    `agentId`. `?limit=<n>` with no `before` (PAN-6469) returns the newest `n` rows
    (clamped to [1, 200]) with no pinned open tools instead of the default window.
    `?window=all` returns the full, unprojected body with no `window` (transcript
    export), and ignores `limit`. `GET /api/conversations/:name/tool-body/:toolUseId`
    (`?agentId=` for a subagent) returns `{ entry }`, the full work entry, or 404
    `{ "error": "Tool entry not found" }`.
  - Pictures of a tool result (PAN-7375):
    `GET /api/conversations/:name/tool-body/:toolUseId/pictures/:index` (`?agentId=` for a
    subagent) and `GET /api/agents/:id/conversation/tool-body/:toolUseId/pictures/:index`
    (`?subagentId=`) serve one picture from the transcript record, so it also shows when
    the file the agent read is gone (`routes/conversation-tool-pictures.ts`,
    `readToolPicture` in `services/conversation/tool-pictures.ts`). `index` is the place in
    the row's `pictures`. `?seq=<sequence of the row>` saves reading the whole file. The
    type comes from the first bytes, with `nosniff`. Anything else, also a record over
    32 MiB, is 404 `{ "error": "Picture not found" }`.
  - One jump (PAN-7204): `?before=<cursor>&jump=1` answers a page of up to 2000 rows and
    4 MiB instead. `loadOlderUntil` (`useOlderHistory.ts`) reads such pages until the
    target's place and writes the cache once; a scroll near the top waits for it.
  - Who sent a message (PAN-7204): every delivery writes one row to `message_origins`
    (`withMessageOrigin` in `src/lib/agents/message-origin.ts`) before the text is typed,
    because a transcript does not name the sender. `withMessageKinds`
    (`src/lib/overdeck/message-kinds.ts`) joins it to the message, by preview text and time
    the first time and by message id from then on, and sets `kind` (`typed`, `agent`,
    `system`, `handoff`) and `senderName` on every user row of a window, a page and a live
    event. Rows of a subagent have neither.
  - Message bars (PAN-7204, `components/chat/messageBars/`): the marks come from the loaded
    rows, the bookmarks and the outline of the stored transcript index,
    `GET /api/conversations/:name/outline?after=<position>`, or
    `GET /api/agents/:id/conversation/outline` for an agent session. The browser reads it
    once for each transcript and once more after a gap. The timeline writes the range on
    screen to a small store (`visibleRange.ts`) at most once a frame, and only the bars
    subscribe to it, so scrolling renders no timeline row.
  - My questions (PAN-7670): `GET /api/conversations/:name/questions` and
    `GET /api/agents/:id/conversation/questions` answer `{ complete, tracksSeen, rows }`
    (`packages/contracts/src/conversation-questions.ts`). Ask again while `complete` is
    false. For a Claude transcript the `conversationQuestions` worker job
    (`services/conversation/questions-job.ts`) advances the transcript index, reads
    `transcript_facts` and pairs them; for other harnesses `questions.ts` builds the same
    facts from the parsed messages, the turn ends of the file (`turn-ends.ts`), and the
    messages before the window of a long Codex rollout. The rules are pure, in
    `src/lib/overdeck/conversation-questions/` (`text.ts`, `match.ts`), and call no model.
    A question back with fewer than 3 content words ("Should I start them?") carries
    `about`, the content words of the last blocks up to it (PAN-7734). An open question that
    is asked again in other words stays one, at the text that asked first, and the words of
    the new wording join its `about`. A notice of an answer by button closes every open
    question it fits; a typed reply closes the newest one. A question in a text that answers
    no message is a row with `asks: true` at that text: it has no answer, is listed only
    while it waits, and has a bar of the kind `question`.
    **Done** on a row posts `done` (1 to 200 ids of the texts that asked) to
    `POST /api/conversations/:name/read-state`, which stores them in
    `conversation_done_questions` (`src/lib/overdeck/conversation-done-questions.ts`), a
    table of its own because **Mark as read** deletes seen answers. The matcher closes
    the question at `done_at`, not at its first text, so a reply from before the click keeps
    the question it answered. A repeat within 24 hours of the last text that asked before the
    click does not wait; a later one is a new question, also in a report. Two questions that
    name different numbers (`PAN-7111`, `PAN-7222`) are never a repeat. An agent session has no conversation row, so it has no **Done**.
    `ConversationQuestionsProvider` (`components/chat/questions/`) asks on opening, after a
    new user message, for a question in a dialog and its answer, after a finished turn and
    when the window comes back, never on a scroll. `QuestionsLayer` lies over the timeline; the timeline reads only the jump, from
    a context of its own.
  - Sender rule (PAN-7670): an agent can clear `OVERDECK_AGENT_ID`, so `pan tell` from
    inside a harness (`isInsideHarness`, `src/lib/harness-process.ts`) without that id is
    recorded as `agent` with the name "Another agent", never as typed. Use the check only in
    the CLI: a dashboard that an agent restarted has the same variables. Older records were
    corrected once (`conversation-questions-schema.ts`).
  - `GET /api/agents/:id/conversation` stays full without params (TerminalPanel,
    DirectoryTranscript and SessionTranscript read it whole). `?window=initial` and
    `?before=<cursor>&limit=<n>` window and page it like the conversations route, and
    `GET /api/agents/:id/conversation/tool-body/:toolUseId` serves tool bodies; all of
    them combine with `subagentId`. Agent panels in `ConversationPanel` use
    `window=initial`.
  - A Codex tool body is read from its transcript record by byte location
    (`withFullToolResult` in `services/conversation/codex-transcript-ranges.ts`, PAN-5211):
    the record is scrubbed, so images stay placeholders, its `call_id` is checked, and the
    text caps at 4 Mi characters. Other harnesses return the stored entry, which keeps the
    head and tail of a result over 64 KiB.
  - Windowed and paged bodies carry wire-projected tool rows (`resultBytes`,
    `bodyOmitted`). The timeline loads the next older page within 400 px of the top
    ("Loading earlier messages…", then "Start of conversation"), and palette or
    bookmark jumps load older pages until the target message is loaded. Ctrl+F
    searches loaded rows only and does not search omitted tool bodies.
- `POST /api/conversations/:name/message`, `/stop`, `/abort` and `/plan-action`
  resolve `:name` with `conversationNameFromKey` (`routes/conversations.ts`, PAN-6948):
  `lookupConversation`'s order, an exact stored name first, then a numeric id (the same
  `rowid` the messages-read bullet above uses), then a `conv-<name>` session id, falling
  back to the key unchanged so an unknown identifier still reaches the handler and gets
  its own 404. Name-first, never `resolveConversationKey`'s id-first order, so an all-
  digits stored name wins over a same-valued numeric id of another row. The isolated-agent
  fence and the linked-machine provenance fence (`isolated-agent-fence.ts`, `link-fence.ts`)
  run before this resolution and judge only the raw path segment as a stored name; neither
  resolves a numeric id or a `conv-<name>` session id to the row it names. So a fenced
  caller that is allowed to write its own conversation by stored name is still refused
  when it sends the numeric id instead — the numeric-id convenience this fix adds does not
  widen what either fence permits.
- Delivery modes (PAN-4292). `HarnessBehavior.steerKind` (`packages/contracts/src/harness-behavior.ts`)
  says how a harness can be steered: `send-now-keys` (Claude Code), `control-channel` (Pi), or
  `null`. The composer shows its Send menu (`SendModeMenu`, PAN-5295) only for a steer-capable harness (Pi only on
  conversations), and Ctrl/Cmd+Enter sends with `deliverAs: 'steer'`; elsewhere Ctrl+Enter is
  Enter. Both `POST /api/conversations/:name/message` and `POST /api/agents/:id/message` accept
  the `deliverAs` body field. A Claude Code steer reaches the delivery door as
  `submit: 'steer'`. A harness without steer, or `follow_up` on Claude Code, answers **422**
  `steer-unsupported` and delivers nothing. When an old PTY supervisor pressed Enter instead, the
  response carries `steerDegraded` with the reason.
- Live effort (PAN-4255). `POST /api/conversations/:name/thinking-level` (claude-code branch) and
  `POST /api/agents/:id/effort` (claude-code agents only; other harnesses answer **400**) both call
  `applyClaudeLiveEffort` (`src/lib/agents/effort-live.ts`): a mid-turn session is refused, then the
  pane is checked for a permission prompt and the main input target, `/effort <level>` is delivered
  through `deliverAgentMessage`, and the session transcript is polled from the pre-delivery offset
  for 10 s. Confirmation is the user record `<local-command-stdout>Set effort level to <level> …`;
  only then does the door persist the level (`setConversationEffort`, or `effort` +
  `effortSource: 'explicit'` in agent state). Status codes: **409** `busy` / `permission-pending` /
  `input-target-not-main`, **422** `effort-rejected` or session not running, **502**
  `not-delivered`, **504** `not-confirmed`. The transcript's observed effort reaches the composer
  chip as `ContextUsage.lastEffort` (conversations) and `observedEffort` + `effortResolution` on
  `GET /api/agents/:id/conversation` (agents).
- HTTP acceptance and transcript confirmation are distinct. A late echo does not prove
  delivery failure. Unknown delivery preserves the operator's text; confirmed rejection
  retains the existing recovery actions. The client bounds the request and body read to
  120 seconds, and reconciles late echoes using message identity or text/time matching.
  A pending user bubble's `deliveryState` renders one of: `pending` ("Sending…", or
  "Sent" once the server has it, PAN-7275),
  `unknown` ("Delivery not confirmed"), `accepted` ("Sent · waiting for transcript"), or
  `subagent` ("Delivered to subagent · `<description>`" — Claude Code routed the message
  into a running subagent instead of this conversation; PAN-4247), `held` ("Waiting:
  the agent needs a permission answer first"; see "Terminal permission prompts and held
  messages" below, PAN-4278), `held-offline` (a message that waits for the server; see
  "Held composer messages" below, PAN-4279, PAN-8450), or `scheduled` (a server-held message
  waiting for a usage limit to reset; see "Scheduled messages: send when limits reset" below,
  PAN-4641).
  A prompt Send clears the composer and its `conv-draft:<name>` key at once; the bubble
  carries the text (PAN-5184). The composer stays editable, so the operator can send again
  while earlier sends are in flight. `lib/composerSendQueue.ts` runs a conversation's
  composer POSTs, held-message resends and outbox retries one at a time in Send order; a
  failed POST never blocks the ones behind it, and a queued prompt behind a `held` bubble
  is held too. A queued bubble's `createdAt` restarts when its POST starts, so queue time
  never counts toward `TURN_STALL_MS`. `/pan` commands, held-kickoff starts and
  limit-reset schedules still block the composer until their round trip finishes.
  **Cancel (PAN-5237).** A composer prompt or outbox retry bubble carries `sendPhase`
  (`queued`, then `in-flight` once its POST starts) and shows **Cancel** while it reads
  "Sending…". Cancel on a queued or `held` bubble works locally: the send is skipped when its
  queue turn comes and is never POSTed. Cancel on an in-flight bubble calls
  `POST /api/conversations/:name/message/cancel` with its `clientMessageId`; the server answers
  `{ outcome }`. `cancelled` means nothing reached the agent: the receipt's delivery gate
  refuses the handler's next `commit()` and the message POST answers 409 `code: 'cancelled'`.
  `delivered` means the handler already passed its commit point (the bubble reads "Already
  delivered, can't cancel"). `unknown` means the server has no receipt for that id yet: it writes
  a tombstone that refuses a late POST, but the bubble reads "Couldn't confirm the cancel" and
  offers Cancel again. The client never aborts a cancelled POST: the server has no
  per-conversation lock, so an aborted request would let the next queued message start while
  the cancelled handler may still be sending ensure-main keys to the same pane. The next POST
  starts only after the cancelled one answers. An in-flight send to `/api/agents/:id/message`
  has no receipts, so it can be cancelled only while queued or held. A cancelled message's text
  goes back into the mounted composer when it is empty (blank text, no pending attachments or
  citations; `useComposerRestoreTarget`); otherwise it stays in the outbox as **Cancelled**,
  whose **Resend** sends it with a fresh `clientMessageId` as a normal message. A message that
  waits for the server has **Cancel** too, which stops the reconnect send the same way. Before pasting, the
  composer route checks Claude Code's agent selector and switches input back to the main
  agent (PAN-4268); if that cannot be confirmed the route answers 409
  `input-target-not-main`, the toast shows the reason, and the message moves to the
  outbox, whose Retry sends it again under a fresh `clientMessageId` because the
  response proved nothing was delivered (PAN-5184).
  **Send now (PAN-5353).** An acknowledged optimistic bubble on a busy Claude Code
  conversation or agent shows **Send now**, and Ctrl/Cmd+Enter on an empty composer does
  the same. Both POST the send-now route through `composerSendQueue.ts`, so the chord
  never lands between a pending paste and its Enter. The server runs the permission and
  ensure-main guards, then presses Ctrl+X Ctrl+S; a refusal becomes a toast.
  Conversation rows carry `inputTarget` (`'main' | { subagent } | 'unknown'`), which
  drives the composer's "Typed messages are going to subagent" notice. An `accepted` bubble
  that stays unmatched for `TURN_STALL_MS` (4 minutes) moves to the outbox as "Not found in
  transcript", with **Resend** (a fresh send identity — new `clientMessageId`, no inherited
  `createdAt`, no `retry` flag, since the original send may still land) and **Copy** (writes
  the text to the clipboard) — but only when **neither busy signal** is set and the
  connection is live (PAN-6644). The busy signals are `streaming` (a message queued behind
  a turn in progress is legitimately unrendered until consumed) and `hasRunningTool()`
  (`useComposerEchoes.ts`): a tool call still running holds the transcript file unchanged, so
  the server's 5 s `streaming` heuristic reads false mid-turn on a long call (minutes), and
  the newest work-log entry having no result, started under `PENDING_TOOL_BUSY_MS` (30
  minutes) ago, is read as busy too. The mark also needs `deriveConnectionPhase(...) ===
  'live'` (`src/lib/connectionState.ts`): a display delay while the phone's connection to the
  machine is down proves nothing either way, so the check defers to another `TURN_STALL_MS`
  instead of marking not-found, and while disconnected an accepted bubble reads "Sent ·
  connection lost, delivery unknown" with no **Send now** button. A reconnect (any non-live
  phase transitioning to `live`) re-reads the transcript once and reconciles immediately,
  rather than waiting for the next stall window, when the conversation has optimistic
  bubbles or not-found/delivery-unknown outbox entries. Echo matching tolerates
  `ECHO_CLOCK_SKEW_MS` (60 s) of clock disagreement between a record's timestamp and the
  bubble's send time, instead of requiring the record to be no older than the send: the
  phone's clock and the machine's transcript clock can disagree, and Claude Code also
  back-dates a `queued_command` record to before the POST that created it arrives. Two or
  more quick sends that Claude
  Code joins into one queued message are reconciled together: the single transcript
  record clears every contributing bubble at once, not just the first. Claude Code
  records a long composer paste as `<pasted_content id="N">…</pasted_content id="N">`
  in both landed and queued records; the parser (`renderableUserText()`) and the
  landing probe strip that wrapper through `src/lib/pasted-content.ts` before any
  further checks, so the timeline shows the operator's own text with no tags
  (PAN-4305). Claude Code records a typed slash command as tags too —
  `<command-message>X</command-message>`/`<command-name>/X</command-name>`/an
  optional `<command-args>ARGS</command-args>` — rather than the typed text;
  `renderableUserText()` turns a tags-only record back into `/name args` through
  `src/lib/transcript-slash-commands.ts` before the `<` system-injection filter
  runs, so the timeline and echo matching see the command instead of nothing. A
  scheduled `/loop` or cron fire (carrying `scheduledTaskId`) stays hidden, as
  does a bare `<command-name>` record with no `<command-message>`. A built-in
  command (`/model`, `/effort`, `/login`, `/config`, `/mcp`, `/clear`, …) starts
  no model turn — Claude Code follows it with `<local-command-stdout>`/
  `<local-command-stderr>` at most — so the parser marks that rendered row
  `localCommand: true`; `isConversationWorking()` and
  `summarizeConversationActivity()` both treat a trailing `localCommand` row as
  idle instead of an open prompt, the way a real sent message or a skill/plugin
  command (which does run a model turn) still is.
  `probeTranscriptSince()` matches a landed slash command through the same
  normalised text (skipping any `scheduledTaskId` record first), so `pan tell`
  and the eaten-message watcher no longer redeliver — and run — the command a
  second time. Pi expands a typed `/skill:name args` into a `<skill name=...
  location=...>` block before recording it; the pi parser renders that block
  back as `/skill:name args` the same way (PAN-5690). `reconcileComposerEchoes()`
  compares bubble and transcript text with
  whitespace collapsed rather than exact, so attachment references Claude Code joins
  with a space still match a bubble that joined them with a newline, and it also
  clears a bubble whose full text is contained in a later user record (a merged
  queued prompt with extra content) — the red "Not found in transcript" state now
  appears only when no landed or queued record matches or contains the bubble's text
  at all. Composer delivery still pastes the unwrapped text, with control characters other than tab
  and newline replaced by U+FFFD first (PAN-6231): every delivery path
  (tmux `paste-buffer -p`, Herdr `pane.send_text`, Herdr `agent.prompt` for non-Claude
  harnesses) submits with bracketed paste because raw typed bytes submit a multi-line
  message at its first newline, so the agent sees a long composer message inside
  `<pasted_content>` too — a known, accepted side effect, not something delivery works
  around. On Herdr a Claude Code composer send is submit-verified: Overdeck presses
  Enter itself after the paste shows in the composer and resends Enter once if the
  message is still there (PAN-4492). The send counts only when the composer is seen
  holding the message and then clearing, or the agent starts working; a message still
  there after the resend is refused as `message_unsubmitted` and never pasted again
  (PAN-7006, docs/TERMINAL-BACKENDS.md).
- Composer attachments (PAN-4493): `POST /api/conversations/:name/upload-image` stores
  a file in `~/.overdeck/conversation-attachments/<name>/`. `GET
  /api/conversations/:name/attachments/:file` (`routes/conversation-attachments.ts`)
  serves an image (`png`, `jpg`, `jpeg`, `gif`, `webp`) from that folder only; every
  other name, traversal, non-image file or other conversation's file is 404. The
  composer thumbnail and the sent-message thumbnails open one shared lightbox
  (`components/chat/ImageLightbox.tsx`, host mounted in `main.tsx`); sent-message
  thumbnails come from `extractAttachmentImageRefs()` in `messagesTimeline/helpers.ts`.
  Uploads (PAN-7160) run in three frontend modules:
  - `lib/attachmentUpload.ts` makes one attempt. It ends after 15 s without new bytes
    or an answer (`UPLOAD_STALL_MS`), so a slow upload that moves is never stopped.
    There are two transports. The browser uses `XMLHttpRequest`, because `fetch` reports
    no upload progress over HTTP/1.1. The phone app uses `fetch` with
    `onUploadProgress`, because its channel shims replace only `fetch` and `WebSocket`
    (`packages/anywhere-channel/README.md`). The `fetch` observer cannot see an
    `XMLHttpRequest`, so failed browser uploads call `reportRequestFailure`
    (`lib/requestFailures.ts`). Frontend tests send `XMLHttpRequest` through `fetch`
    (`test-utils/fetchBackedXhr.ts`).
  - `lib/composerUploads.ts` is the queue: three uploads at a time, one
    `AbortController` per card, and at most one automatic retry. A stalled attempt is
    repeated at once. A lost connection, a 502, 503 or 504, and a stall in degraded mode
    wait until `/api/health` answers (checked every 2 s for up to 60 s). Every other
    HTTP error fails at once. The card's **Retry** starts over; it is not offered when the
    file itself was refused (400, 413, 415, or over `MAX_ATTACHMENT_BYTES` in
    `lib/attachmentTypes.ts`, which the browser checks because the server answers an
    oversized file with an empty 500). The queue reports to `composerStore` through a
    callback and never imports it.
  - `components/chat/uploadsBeforeSend.ts` lets Send wait. The wait belongs to the
    `composerStore` slice (`waitingForUploads`), so it survives a conversation switch.
    The text stays in the editor, locked by `ComposerPromptEditor`'s `locked` prop
    (`disabled` only dims it), and so in the saved draft. While locked, the box keeps
    `role="textbox"`, its hint and a tab stop, which Lexical takes from a locked box
    without a label (PAN-7816). A failed upload blocks the send
    and `ComposerUploadNotice` offers **Send without it**.
- Composer citations (PAN-4642): `lib/citationFormat.ts` is the exact serializer
  (`formatCitationBlock`/`composePromptWithCitations`) — client-side only, identical
  for every harness, no server route changed. `lib/composerCitations.ts` persists
  each conversation's pending list to `localStorage` under `conv-citations:<name>`;
  `PendingCitation.source` is a discriminated union — `{ kind: 'message'; messageId;
  role }` for a reply quote, or `{ kind: 'file'; path }` (an absolute path) for a
  quote taken from the editor Preview (PAN-4658). File citations serialize as one
  ``Notes on `<path>`:`` block per path, after the reply-notes block
  (`fileCitationHeader`/`formatCitationBlock`). The editor Preview cites through
  `CiteSelectionLayer`'s `resolve` prop (`fileSelectionResolver(path)`) instead of
  the default message resolver — see `docs/MARKDOWN-EDITOR-PANE.md`'s "Citing from
  the Preview" section. `components/chat/
  citations/` holds the selection toolbar (`CiteSelectionToolbar.tsx`), the chips
  strip (`CitationChips.tsx`), and the best-effort quote highlight
  (`citationHighlight.ts`, the CSS Custom Highlight API). Rows opt in via
  `data-cite-message-id`/`data-cite-role` (set only on settled, non-streaming rows in
  `messagesTimeline/messageRows.tsx`), and `resolveSelectionCitation()` maps a DOM
  selection back to one when both ends land in the same tagged row. On send the
  pending list is consumed only after the message has committed to a delivery lane
  (bubble, hold, offline hold, or outbox) — so a failed send keeps the citation block
  in the retry outbox instead of losing it. `ConversationView` passes
  `citationsEnabled` only when the composer branch of the footer chain renders
  (`!hideComposer`, no `onResume`, not forking, no `clearedToConvId`, not a vault
  copy) (PAN-4681).
- Conversation timeline layout (PAN-4497): `MessagesTimeline.tsx` virtualizes all but
  the last 8 rows with `@tanstack/react-virtual`. Visible virtual rows render in normal
  flow inside one wrapper translated to the first visible row's offset, so rows cannot
  overlap while a height measurement is pending. Virtualizer keys are the row id, so
  measured heights survive a width change. When the row width (capped at 760px by
  `.messagesTimelineInner`) or "Hide tool calls" changes, the timeline re-reads every
  mounted row's height in the same layout pass. It never calls the virtualizer's
  `measure()`: that drops every cached height, and rows whose height did not change
  would fall back to estimates and overlap. The
  regression check is `src/dashboard/frontend/tests/pan-4497-timeline-overlap.spec.ts`.
- The PTY supervisor reports what it observes about its harness to
  `POST /api/agents/:id/lifecycle`, authenticated by the session's pty-token. It emits
  `session-started`, `turn-started` (on a confirmed injection) and `exited`. The `at`
  of `turn-started` is the time of the first Enter of the message, not of its
  confirmation, which can come after the turn has ended (PAN-8540). The route
  also accepts `turn-ended`, but the supervisor does not emit it: it sees only the PTY
  byte stream. A turn's `idle` comes from the harness's own hook (claude-code's Stop
  hook), so a hookless harness stays `working` until its next edge. Each post carries
  `launchedAt`, the supervisor's start time, as its launch generation. `:id` is the
  supervised session id, so one route serves agents and conversations (`conv-<name>`).
  For an agent it appends `agent.started`/`agent.activity_changed`/`agent.stopped`.
  For a conversation, the row is the non-archived one whose `tmux_session` is `:id`,
  preferring a post-/clear sibling over its cleared parent. `session-started` marks
  that row active, unless it is a /clear-ended parent or the start is older than the
  row's `ended_at`. `exited` marks it ended at the exit time and runs attachment
  cleanup once, only if the row was not already ended. Each edge appends
  `agent.activity_changed` under the session id its hooks report under. An exit from a
  launch older than the in-flight respawn, or older than the newest launch that reported
  `session-started`, is acknowledged and not recorded. A new harness that dies inside the
  respawn window still ends the row (PAN-3962). The 10-second conversation poller stays
  as the backstop. It does not resurrect a row whose end is newer than its census
  snapshot, or whose harness a fresh probe finds gone.
- A post-`/clear` sibling shares its parent's terminal session (PAN-4485). The parent
  (`cleared_to_conv_id` set) is superseded and owns nothing; the chain head — the
  newest row, `cleared_to_conv_id` null — owns the session.
  `src/lib/overdeck/conversation-clear-chain.ts` is the one resolver: list repair
  never revives a superseded row and re-ends one stored `active`; stop and resume on a
  superseded row act on the chain head (resume answers 409 `conversation-cleared` when
  the chain is broken); delete and archive of a superseded row stop nothing;
  restart-all restarts each live session once, through its owner; plan-action,
  permission and pane-choice answers on a superseded row return 409. There is no
  boot-time conversation auto-resume.
- The `/clear`-orphan scan and fork adoption's backgrounding-marker scan check
  transcript ownership with `listConversationLocators()`/`isConversationLocatorOwned()`
  (`src/lib/overdeck/conversation-batch-lookup.ts`, PAN-5369) instead of
  `getConversationByClaudeSessionId` per transcript: the orphan scan loads every
  owned locator into a `Set` once per 10s tick and re-checks one session with the
  point query just before adopting it, and `conv_files_locator_idx` on
  `conversation_files(locator)` backs both. A short transcript (5 lines or fewer)
  is re-read only when its `size:mtimeMs` stat changes, not on every tick.
- A human conversation's Claude session is its current locator: the newest
  `conversation_files` row (PAN-2652). The launcher pin (`--session-id`/`--resume` in
  `launcher.sh`) is only the fallback for a chain head that has no locator. A superseded
  /clear row reads its own locator and never the shared pin. Agent conversations keep
  the pin first. `resolveConversationClaudeSessionId`
  (`src/lib/overdeck/conversation-claude-session.ts`) applies this for transcript reads,
  fork sources and the shared-session bridge. Claude Code can move a running process to
  a new session file in-process (backgrounding a turn), so the 10-second lifecycle poll
  adopts forks before the /clear scan. It takes candidates from the conversation's
  `sessions.json` index and from the backgrounding marker near the end of the current
  file. It adopts a candidate only after a lineage check finds a shared entry uuid with
  the current file. It never adopts a /clear session, a session in another project dir,
  or a session another conversation owns (`src/lib/overdeck/conversation-fork-adoption.ts`).
  `setConversationClaudeSessionId` uses `BEGIN IMMEDIATE` to reserve the SQLite writer
  before reading the current locator. This keeps a concurrent dashboard write from
  invalidating the read during session rotation. It makes the id current
  without duplicating a locator row (the cost ledger sums every row) and notifies the
  live stream, so an open Conversation tab switches to the new transcript with a reset
  snapshot. Resume launches `--resume <current locator>`. Stop still matches the process
  by its launched (pinned) id. Native `/compact` records the compacted fork and restarts
  the runtime on it.
- Conversation sends carry `clientMessageId`; retries preserve it and set `retry: true`.
  The server coalesces matching concurrent requests and retains their result, including
  ambiguous failures. Changed text or command confirmation requires a new ID. Receipts
  are bounded to 2,000 entries and 24 hours. A retry whose receipt was lost to restart or
  expiry is refused with an unknown outcome, never injected as a new message. This is
  safe retry handling, not an exactly-once guarantee from the underlying harness.
- Each registered project has its own sequencer, agent id `sequencer-<projectKey>` (for
  example `sequencer-overdeck`, PAN-1999). `pan pause sequencer-<projectKey>` prevents both
  explicit and automatic starts for that project only. The launcher checks the pause before
  preparation and immediately before spawning. Resume permission requires
  `pan unpause sequencer-<projectKey>`. The legacy global id `sequencer-runner` is still a
  recognized singleton so a run left from before PAN-1999 stays addressable; nothing spawns it,
  and a pause on it no longer applies.
- The backlog routes take a project: `?project=<key>` on `GET /api/backlog/sequence`,
  `/forecast` and `/sequencer-status`, body `project` on `POST /api/backlog/sequence/regenerate`,
  `/clear` and `/zones`. An unknown key answers 404; no key is the dashboard project, at the
  dashboard's directory. `GET /api/backlog/sequence` and `/sequencer-status` return `project`.
  `GET /api/backlog/sequence?issue=<ID>` takes the project of that issue and answers only the
  issue and its neighbours; `?project=<key>&choices=1` answers only the numbers and titles of
  the ranked issues (PAN-8032). `GET /api/backlog/issue-state` also returns the sequencer's
  `condition` of the issue, or null.
  Gate, planning, dependency and zone-membership edits and `GET /api/backlog/issue-state`
  resolve the issue's own project; a dependency across two projects answers 400. Regenerate
  answers 409 `sequencer_already_running` while that project's pass runs, 409 `tickets_not_read`
  while its tickets are still being read from GitHub (PAN-7682), 422 `empty_backlog`
  for a project with no open issues, and 400 when no project resolves. Route project
  resolution lives in `routes/backlog-project.ts`; the status route's per-path progress caches
  in `routes/backlog-sequencer-progress.ts`.
- A sequencer pass does not close its pane when it finishes. `spawnSequencerAgent` clears a
  finished run of the project's own sequencer before it spawns, on the operator route and the
  auto-trigger alike, and refuses with "already running" before writing any file while that
  run is still working. A finished legacy `sequencer-runner` run is cleared too, judged against
  its own recorded workspace. A run still in status `starting` 10 minutes after it started,
  with no work activity, is a failed start (`start-stalled`, PAN-6982): it is reaped and the
  next pass retries.
  `getSequencerRunStatus` decides through `isAlive` in `src/lib/agents/liveness.ts`: a run is
  done when its pane has no live harness (`pane-dead`), it wrote a fresh `sequence.md`
  (`fresh-sequence`), or its Herdr pane is idle or done at its prompt after the prompt was
  delivered, with work activity older than 60 s (`pane-finished`, PAN-3923). When the backend
  has no per-pane state (tmux), the runtime mirror's idle label stands in for Herdr's and passes
  the same `isFinishedRoleRun` rule (`idle`, PAN-4172); the label alone never finishes a run.
  A codex, kimi-code, pi, ACP or OpenCode sequencer reads `unknown` on Herdr; its transcript's
  turn-complete marker stands in for the idle label under the same rule (`pane-finished`, #4169,
  see "Non-Claude harnesses on Herdr" in `docs/TERMINAL-BACKENDS.md`).
  `pane-finished` covers a dashboard restart, which empties the
  in-process mirror, and a pass that failed before writing. After a restart the activity age
  rests on the transcript heartbeat; if no activity signal resolves, the run is refused, never
  reaped. `clearFinishedSequencerRun` probes a
  `pane-finished` or `idle` run a second time 5 s later and stops it only if it still reads done;
  after the stop it waits up to 3 s for the backend to drop the pane.

**Issue views:** The drawer and the Stage issue tab render one shared issue view;
the rail row is the third issue surface. See the kit documented in
`docs/ISSUE-VIEW.md`. Route new issue sections through `IssueViewModel`, the shared
components, and `DENSITY_SECTIONS`; update the inventory and real `data-section`
marker so the no-loss gate proves that no existing surface disappeared.

**God View:** `/god-view` centers the Confluence production canvas from [PAN-3447](https://github.com/eltmon/overdeck/issues/3447); its deliberate style-guide exemption and live-data contract are documented in `docs/GOD-VIEW.md`.

**Derived issue state on board routes (PAN-3925):** routes that derive many issues go through the server adapter's batch doors in `services/derived-issue-state.ts`: `loadIssueStatesForProject` for one project, and `loadIssueStatesForIssues` for ids from many projects (one batch per project, the projects in parallel). A batch costs the open plus the closed PR listing per repo (PAN-5042: measured open 0.75s, closed 2.1s on a busy repo — a combined `--state all` read with `statusCheckRollup` measured an HTTP 504 at ~11s instead), one `git for-each-ref` call (two on git older than 2.41), shared through a 5 s per-project branch map (`src/lib/overdeck/feature-branch-cache.ts`, PAN-6151), and no per-issue spawn but the one named under PAN-8011 below. The server's single-issue door reads branch facts from the same map; only the CLI (`pan show`) still runs `readBranchWithGit` (`src/lib/overdeck/branch-work.ts`). The server batch doors read the PR listing stale-while-revalidate (`listRepoPullRequestsStaleOk`): once the 30s TTL passes, reads get the last combined listing immediately while a single refresh runs. A read waits for the forge only when no listing is younger than two minutes. Gates that act on readiness (merge scheduling, the ready set) keep the strict `listRepoPullRequests`, or `readOpenRepoPullRequests` when only open PRs matter. Route code must not call `getDerivedIssueState` in a loop. GitLab projects resolve a batch from one MR listing per member repo (`loadGitLabPrsForIssues`, PAN-6480), and the server batch doors read that listing stale-while-revalidate (`readRepoMergeRequestsStaleOk`, the same two-minute rule as GitHub). A batch reads panes, `.pan/parked.md`, `.pan/specs/` and `workspaces/` once, and skips the work-start and Deft pipeline reads where the derivation ignores them.

PAN-8011: `pan plan finalize` commits the plan to the feature branch, so a branch ahead of main is no proof of work by itself. For an open issue without a PR or a live pane, `readStartFacts()` (`src/lib/overdeck/branch-work.ts`) asks two things. The plan's own `plan.status`, from the workspace, else from the feature branch, and never from the main checkout: `running`, `blocked` and `completed` mean that the work was started, unless an accepted start produced no agent (`workStart`). And the commits ahead of main: the finalize commit, and commits that touch only `.pan/` and `.overdeck/`, are planning, merges do not count, and any other commit is work. Neither proof means `planned` when there is a plan, also when that plan is only on the local or the fetched `origin/feature/<issue>` branch (`readBranchPlan`, `src/lib/xbrief/branch-plan.ts`; it never fetches). What git cannot answer (a failed log, a git older than 2.41, a plan that cannot be read) leaves a branch ahead of main `working`. When the local branch proves no start and `origin/feature/<issue>` holds commits that it lacks, those commits and the fetched plan's status are asked too, because another machine can have started the work. A plan home that is a repository of its own is asked for the plan's branch also when the project folder has no branch for the issue. The commits are read with one `git log` per branch that is ahead, and again only when that branch gets a new tip.

PAN-7130: with the tracker unknown (`trackerUnknown: true`, no cached row answered), a branch ahead of main alone no longer derives `working` — a squash merge leaves that forever, so leftover commits prove nothing once the tracker cannot confirm the issue is still open. `DerivedIssueState.agentLive` is present only when a live pane carries the issue's token, so a caller can tell "a live agent" from "unmerged commits, no agent" in the `working` case. When the live PR listing has no row for an issue and the tracker does not say it is open, `readStoredMergedPrs()` (`src/lib/overdeck/stored-merged-prs.ts`) is an opt-in fallback: a `conversation_pull_requests` row the pull-request sync sweep already wrote can still answer `merged`, no extra forge read. It has no default — only `workspace-registry.ts`'s `pipelineBadges`/`pipelineBadgeFor` pass it, so the reclaim and disk-action routes, which delete on `merged`/`closed`, never see a state derived from it.

**When a merged issue closes (PAN-7452):** `DerivedIssueState.closeOut` says what happens next to a merged, open issue: `not-live`, `scheduled` (with `closesAt`), `held` (with `reason`, `details` and `needsYou`) or `manual`. Only the automatic close-out patrol knows this, and it runs in the deacon child. The child sends each changed outlook over IPC (`close-out-outlook`), `deacon-supervisor.ts` notes it in `src/lib/cloister/close-out-outlook.ts`, and a listener in `read-model.ts` schedules the derived refresh of that issue. `IssueDataService.refreshDerivedStates` then calls `addCloseOut` (`services/close-out-state.ts`), which adds the delay from Settings, leaves an issue that is not on GitHub to a person (`manual`, also when `close_out.auto` is off or the delay is not a number), and drops `needsYou` while an agent works on the issue. Without an outlook or the label `verifying-on-main` the field is absent, which means "not known". `PUT /api/cloister/close-out` refreshes every merged issue after `auto` or `auto_delay_minutes` changed. The field exists only in this feed (the snapshot and `issue_state.changed`): the batch doors above, which the board routes use, do not set it. Nothing here reads GitHub, and there is no timer.

**A read that never answers (PAN-7164):** on 2026-12-23 one lost GitLab answer for one project left `GET /api/workspace-registry` and `GET /api/session-trees` open for ever. Both are polled, a browser has six HTTP/1.1 connections per host, and so no message could be sent. Three limits now apply, each a race with a timer that Overdeck owns (`src/lib/time-limit.ts`), because an abort signal alone is not a limit: on Node 22.22.0, an abort that fires as a gzip response finishes can leave `response.json()` pending for ever.

- *One request:* `withRequestLimit` covers the headers and the body. The forge and tracker clients use it (`withGitHubTimeout` is built on it). `npm run lint:fetch-limit` refuses a new server-side `fetch` that pairs a signal with a body read outside it; `scripts/fetch-limit-baseline.txt` lists the older ones.
- *One shared read:* `createSettledTtlPromiseCache` gives up a pending load after `limitMs` (5 minutes unless the cache sets its own; 60 s for the PR and MR listings), logs `[shared-read] <step> for <key> did not answer within …`, answers every caller that joined it, and lets the next caller load again. The MR facts, the branch map, the merged-PR read and the pane inventory have their own limits.
- *One project in a polled route:* `services/last-good-read.ts` runs one load per project. A caller waits at most 4 s after that load started. Then it gets the project's last good data and a mark: `stale: { since }` on a session tree, `pipelineStale: true` on a workspace row. A late answer still becomes the last good data, and a load that takes 90 s is given up and logged. The other projects never wait for it. A new polled route that reads per project uses this module.

**Messages go over the open socket (PAN-7164):** over HTTP/1.1 a browser opens at most six connections, for all tabs together, and reads that hang can take them all. `/ws/rpc` is not one of the six. `src/dashboard/frontend/src/lib/messageRequest.ts` sends a conversation message with `pan.deliverConversationMessage`, and with `POST /api/conversations/:name/message` when no socket is open.

- *One door:* both call `sendConversationMessageAs(credential, key, body)` in `services/conversation-message-door.ts`: the same sender, composer-command rule, validation and receipt. Put a new rule for a message there, never into the route.
- *Who may:* only the operator's own browser session. `POST /api/dashboard/session` says so with `messageDelivery`, the id of the server process. Another page must not try, because a call to a method that its socket lacks ends every stream on that socket. A paired device, a linked machine, a teammate, a token and an agent use the route.
- *Judged at every send:* a session can end while its socket stays open. Effect's server puts the headers of the upgrade on each request, so `ws-rpc-message.ts` runs the origin, session and scope check again. When it fails, nothing is sent and the client uses the route.
- *Two answers (PAN-7275):* a delivery needs seconds, because it ends when the message is seen to leave the input box in the agent's terminal. So the server says `received` at once, and `answered` when the delivery is settled. At `received` the bubble reads "Sent", still with **Cancel**. A delivery that fails later replaces the bubble as before.
- *Once:* both ways carry the same `clientMessageId`, and the server delivers one id once. With no `received` in 3 s the `POST` goes out beside the socket. When the socket closes before its answer, the `POST` goes out with `retry: true` and `sentToBoot`, the process the page last heard from. The same process has a receipt if the message arrived, so without one it delivers now. A message that was already a retry of the user names no process, because its first try may have gone to an older one.
- *A restart in between (PAN-7275):* the receipts are gone, but `conversation-message-commits.ts` keeps one line per message in `<OVERDECK_HOME>/conversation-message-commits.jsonl` for a day, written at the delivery gate's `commit()`, just before the first step that cannot be undone. The page keeps the message and asks every second until a server answers, for up to two minutes. Without a line nothing had happened, so the new process delivers it. With one it may have arrived, so it refuses, and the page says so. A confirmed cancel writes a line too. Only a process whose id begins with `journal-` keeps the list; a retry that names an older one is refused.
- *Never remove a method an open page may call:* a page signs in once and then only reconnects, so it calls its old method on the new server, and an unknown method ends every stream on its socket. `pan.sendConversationMessage`, the method before PAN-7275, therefore stays and only sends such a page to the route. A page that is closed or reloaded meanwhile no longer asks. Every step that cannot be undone must call `commit()` first, or a restart can repeat it.
- *Not covered:* a message to a linked machine's conversation (`@machine/name`, forwarded on the HTTP path only) or to an agent that is not a conversation, a cancel, an answer to a question, and other writes are still a `POST`.

An upload needs an HTTP connection. When it sends no bytes for 1 s, `pollPause.ts` aborts the open polls of every tab and holds new ones back until bytes move; a stopped poll goes out again by itself. All tabs must pause, because they share the connections: the tab tells the others over the `overdeck-poll-pause` `BroadcastChannel`, and they go on by themselves after 15 s if it is gone. A poll is a `GET` to `/api/` that the page already had an answer to, so the first reads of a page are never touched. The price of that rule: after a reload with a server that hangs, all reads are first reads, and an upload still waits behind six of them. Do not queue or limit reads in the page to protect a send: a gate that did so made God View show its data after 11 s instead of 7 s.

**The HTTPS address (PAN-7164):** at `http://localhost:3011` (HTTP/1.1) a browser opens at most six connections, for all tabs together. `https://overdeck.localhost` uses HTTP/2 and has no such limit. `/api/health` reports `secureUrl`, the HTTPS address that Traefik puts in front of the primary dashboard. `HttpsAddressBanner` offers it on a local plain HTTP page after the browser has reached it, so it never points at an address with a stopped Traefik or an untrusted certificate. The banner does not read `/api/health` of its own server: the new-build check keeps `secureUrl` from its answer in `useBuildDrift` (PAN-7515).

**Session lifecycle rules:**
- On WebSocket close, do NOT kill the PTY — the tmux session survives independently.
- Do NOT pre-resize tmux windows. Let the PTY spawn handle sizing via client dimensions.
- The planning launcher script MUST export TERM/COLORTERM/LANG for Claude Code rendering.
- Planning sessions use `remain-on-exit on` + `destroy-unattached off` so the session
  survives after the agent exits, until the user clicks Done.

## Render discipline (PAN-4560)

The dashboard store is a Zustand 5 store, so a `useDashboardStore(selector)` call re-renders its component whenever the selector's result is not `Object.is`-equal to the last one, after any store `set()`. A selector that returns a new object or array on every call, also for the same state, stops the screen with "Maximum update depth exceeded" (Zustand 4 only rendered too often, PAN-7815). Domain events arrive in 16 ms batches and a Claude Code agent produces at least two runtime events per tool call, so a selector that returns a new value on every call re-renders its component many times a second. The Command Deck route follows these rules.

- **Select the field, not the slice.** A row, the `App` shell and `CommandDeck` never subscribe to `selectAgents` or `selectIssues`. They select one entry (`useIssueActions` selects its issue row and its active agent), a primitive (`UpdateDialogHost` selects `countRunningAgents(agentsById)`, a number, and only while the update dialog is open; `useAgentSetInvalidation` selects the agent-id signature, a string), or a derived map kept stable by `useShallow` (`CommandDeck/agentIdsByIssueKey.ts`, the issue-title map in `usePendingInputDialogs`).
- **A selector that builds an array or object keeps identity.** Use `memoizeArraySelector`, `deriveMemo`, a per-key cache like the one in `selectBackendPanes` (the last result per issue, returned while that issue's panes are the same objects in the same order), or `useShallow`. `useShallow` compares only the entries, so it does not help when the array holds objects that the selector makes itself; keep the last result while its sources are the same, as `selectGodViewActivityFeed` does. Never write `?? []` inline in a selector; use a module-level empty constant.
- **Reducers change only the slice and entry an event is about.** Runtime events (`agent.activity_changed`, `agent.thinking_*`, `agent.message_received` and the rest) write `agentRuntimeById` only and leave `agentsById` untouched.
- **Click handlers read the store at call time.** A component that needs a slice only to look something up when the operator clicks reads `useDashboardStore.getState()` inside the handler instead of subscribing.
- **Streamed deltas reach only the open conversation.** A delta is a `setQueryData` on `['conversation-messages', name]`; it re-renders `ConversationPanel` and its timeline. `ComposerFooter` and `ConversationListItem` are memoized, so their props must stay identity-stable: `useStableComposerProps` gives the composer a send callback that reads the latest messages from a ref, and `useConversationMutations` returns one memoized object built from the mutations' stable `.mutate` functions. Archive- and stop-pending state are not per instance: the archive and stop mutations carry `mutationKey: ['conversation-archive']` and `mutationKey: ['conversation-stop']`, every hook instance reads the pending names from the MutationCache with `useMutationState`, and the returned object changes identity only when one of those lists changes (PAN-4584). Both mutations' `onSuccess` await the `['conversations']` invalidate promise before their side effects, so pending lasts until the refetch lands, not just until the POST resolves (PAN-4626).
- **Live-store consumers of the shell live in `AppLiveStoreHost`.** The pending-input dialogs, desktop activity notifications and the "Rebuild stack for" workspace invalidation follow agent, issue and activity changes. They render in `App/AppLiveStoreHost.tsx`, a sibling of the routed tree, so those changes do not re-render `App` and everything below it.
- **Aggregate chrome is the exception.** `AgentsMenu`, `StoppedAgentsBanner`, `SystemHealthPill`, `NeedsYouIndicator`, `LeftColumn` and `ConversationDock` show cross-issue totals, so they may re-render when any agent or issue entry changes.
- **The page's files are kept and compressed (PAN-7177).** `server/static-file.ts` sends everything under `/assets/` with `Cache-Control: immutable`, because those names change with the content, and `index.html` with `no-store`. `vite build` writes a gzip copy beside each script and stylesheet of 1 KB or more (`frontend/compressAssets.ts`), and the server sends that copy to a client that accepts it. No file is compressed per request. API answers are compressed only inside a link-mode secure channel, for a linked machine or a paired phone that asks for gzip (`server/channel-compression-layer.ts`, PAN-7186); every other caller gets them plain, because Node's `fetch` can lose a gzip answer when a time limit fires (PAN-7164). The scripts and stylesheets that `index.html` names are read into memory before the server binds (`keepFirstPageFiles`, about 1.4 MB) and answered from there in one step, because every step of an answer waits while the main thread is busy after a start (PAN-7369). Another compressed file is one read, not a stream of 64 KB pieces. `index.html` itself is read for every request, so a rebuilt page is served at once. All of this happens inside the route `GET *`, behind the same checks as every request.
- **"Needs you" is pushed, not polled (PAN-7177).** Twelve feeds stand behind it: `conversations/pending-input`, `agent-requests`, `questions`, `mcp-oauth/approvals`, `connectors/access-requests`, `connectors/notices`, `anywhere/chat-places`, `budgets/holds`, `usage-limit-hold`, `connection-breaks`, `backend-restart-recovery` and `fleet/needs-you`. The same read carries `to-approve`, which is a list of its own.
  - **Server.** `services/needs-you-state.ts` (on `services/watched-reads.ts`, which it shares with the status answers below) checks the sources every 5 s while at least one page holds `subscribeDomainEvents` with `needsYou: true`, once for all pages, and 0.5 s after a hook that reports a question or a permission prompt. When an answer differs, it raises the revision and emits `needs_you.changed` (in memory only). A source that fails, or gives no answer for 20 s, never delays another. The answer names it in `unanswered` and leaves its rows out; the page then polls the feeds' own routes until it is back. Free memory in the restart offer does not count as a change; its pressure band does.
  - **Older pages.** Only a page that subscribes with `needsYou: true` gets the event. A page cannot decode an event type that it does not know, so for a tab left open across an update, or an older phone app, each change would end its event stream.
  - **Route.** `GET /api/needs-you/feeds?revision=N` serves the answers that the check already computed. Without `revision`, or with one from before this server run (revisions start at the run's start time), it reads the sources again and waits 3 s for them at most. It leaves out what the caller may not read on the feed's own route: five feeds need the operator's session or the internal token, and `fleet` is refused to linked machines.
  - **Page.** `NeedsYouSync` (`components/NeedsYouSync.tsx`, mounted in `main.tsx` and, for the phone app, in `apps/mobile/src/shell/MachineView.tsx`) reads the route when the stream goes live, on each event, when the tab is shown, and every 60 s in a visible tab, in case an event was lost. It writes each answer into the feed's own query key.
  - **Readers.** A query on one of these keys takes its polling options from `useNeedsYouPolling()` (`lib/needsYouPush.ts`), never a fixed `refetchInterval`: one fixed interval brings the poll back for everyone. While the stream is down, after a failed read, and against an older server without the route, a page reads `conversations/pending-input` every 4 s and the other feed routes every 5 s, as before. Two readers still poll while they need more than changes: the open restart dialog (live free memory) and `useHeldMessageRelease` while a message is held.
  - **A new feed** needs a source in `needs-you-state.ts`, a row in `NEEDS_YOU_FEEDS` (`lib/watchedFeedKeys.ts`), its decisions in `feedDecisions()` (`packages/contracts/src/needs-you-decisions.ts`), a line in `build()` of `services/needs-you-list.ts`, and an entry in `ROOT_FEEDS` (`services/needs-you-access.ts`) when only the operator may read it. The 5 s check then finds its changes; `wakeNeedsYouWatch('<feed>')` after a write announces one within about half a second.
- **"To approve" is a list of its own (PAN-7881).** What somebody other than the owner writes waits there until the owner approves it or a countdown that the owner switched on for the writer ends, and no model reads it before that. It is never an item of "Needs you": `needs-you-list.ts` does not read the feed `toApprove`, so the two numbers do not mix.
  - **Messages of Overdeck go out at once (PAN-8465).** `services/approval-at-once.ts` sends them, unless `integrations.outgoing.show_first` is on or the owner ticked "Show me the answer first" for that message. Each is still a row of `foreign_messages`, marked `context.atOnce`, which is no card: not in the feed, not under "Decided", no countdown. What cannot go out ends `expired`, and words for the conversation wait in `chat-ties.json` (`notices`) until the tie runner can deliver them. A failed post is tried once more only when `GateDoor.mayRepeat` says a second post cannot double. At most 60 rows of one conversation go out within an hour. The setting is written through `POST /api/to-approve/people` `{ showFirst }`, which takes a person's sign-in only.
  - **The gate.** `services/approval-gate.ts` stands in front of every door that hands words from a service to an agent or a conversation. A door registers a `GateDoor` and asks `admit`. Only this module makes a `Passed`, and `IntegrationHandler.handle` takes one, so code that skips the gate does not compile. The rows are in `overdeck.db` (`src/lib/overdeck/foreign-message-records.ts`).
  - **One status line (PAN-8249, PAN-8484).** The gate tells each door three states through the optional `GateDoor.status`: `waits`, `countsDown` and `approved`. A chat or tracker shows only the first, and deletes the line at `approved`; `countsDown` changes nothing there. Slack, Google Chat, the messengers and the GitHub threads of bots do this with `showGateStatus` of `services/chat-status-line.ts`, and `intakeDoor` passes `status` on only when the handler has one. A door without `status` gets `waits` through `tell` and hears nothing of the other two. `sharedSessionDoor` shows all three to the guest, and `/team` reads the records, so the texts of the countdown and the approval live on there (`approval-writer-status.ts`). Every other text of the gate is a post of its own. A message whose files still load and whose countdown starts after that gets no `waits` line.
  - **Which doors.** All six services (PAN-7892). Slack, Google Chat and Linear pass through the intake, which registers `intakeDoor` for each handler (`factory-intake.ts`). GitHub, Jira and Rally do not, so each registers a door of its own (`githubDoor`, `jiraDoor`, `rallyDoor`) and asks `admit` after the ledger's claim and the access checks. Shared sessions and teams have doors too (PAN-7885): `sharedSessionDoor` (`shared-session-door.ts`, registered by `ShareManager`; its account is the short code, so the end of a share is `forgetAccount`) and `teamDoor` (`team-door.ts`, registered by `routes/team-door-layer.ts`, which keeps the Effect services that a start needs). A message for a service without a registered door throws, and nothing runs. Linked machines and connected apps of somebody else have the doors `machine` and `app` (PAN-7886, `peer-door.ts`, registered by `routes/peer-door-layer.ts`). No route asks them: the remote request gate never passes such a request to its route. `foreign-peer-fence.ts` gives it to `handle`, which checks the body, admits it and answers 202 `{ waiting, id, message, code: 'waits-for-approval', error }`. The payload (`PeerRequest`) holds the id of the credential and no key, and `credentialNow` looks it up again at the yes. What then runs is the handler of the route, in the name of the peer and only on this computer. `startText` shows every field of a start, so a new field of a start route needs nothing here. A new route that hands text to an agent needs a row in `HELD_ROUTES`; without one it is refused for such a peer. Whose a peer is: [DASHBOARD-AUTH.md](DASHBOARD-AUTH.md#machines-and-apps-of-somebody-else-pan-7886).
  - **Who the owner is.** Always an id, never a name: the installer in Slack, Google Chat and Linear, and `services/gate-owners.ts` for the others. That is the GitHub account of overdeck.ai, else of `gh`; the Jira account of the trigger's project; the user of the Rally key. A Jira or Rally id is kept for one hour. When it cannot be read, everybody waits.
  - **Gate lines.** In GitHub and Jira the gate tells the writer through the status comment (`services/gate-lines.ts`): `gateLines` on the delegation record, one line per writer, at most five. They are no `note`, because the gate can tell something after the run has written its note. A run takes the line of its writer out, and the comment has no "Last request" line for a request that went its normal way (`NORMAL_REQUEST_NOTES`). While `gateLines` is set, the status comment of that request goes on as the comment of the run.
  - **Questions of a run** show in Linear, GitHub and Jira only when `integrations.outgoing.questions_in_shared_places` is on (PAN-8481) and `startedByOwner` is true on the run. It is written when the run opens and never changes. Otherwise the tracker says nothing until the question is 4 hours old, and then `WAITS_FOR_OPERATOR` (`services/question-places.ts`): the status comment of GitHub and Jira while the question is open, Linear once for each question set. That line never counts as a shown question, so a reply to it is a message. A question that was posted before the setting went off can still be answered by a reply.
  - **The list of doors.** `DOORS` in `tests/unit/lib/agents/delivery-no-loss-audit.test.ts` names every line that hands text to a conversation or starts an agent, with who can reach it: `owner`, `system`, `gated`, `not-held` or `open: <issue>`. A new line fails the test until it is listed.
  - **Comments in prompts (PAN-7937).** A comment that the gate took is in no prompt that Overdeck builds. `GateDoor.comments` names the comments of a message, and `admit` keeps their keys in `foreign_message_comments`, also for a repeated message and for one that had no room; `sweep` adds those of older entries. The table has no text and no name, and its rows outlive the entry: `was_approved` then says whether the comment is left out or still held. The key comes from `trackerCommentRef` (`src/lib/tracker/foreign-comments.ts`) on both sides, and it must be the tracker's own number: `gh … --json comments` gives a node id, so read it with `gitHubCommentId(url)`.
  - **Readers of comments** call `commentsForPrompt`, or `holdBack` after a filter of their own. Those are the prompts for work, planning, the plan critic and the reviewer, and the files of `sync-discussions` (`services/synced-comments.ts`). The state of the entry decides, never the comment: `sent` and `sending` show `editedText ?? text`, everything else shows `HELD_COMMENT_LINE`. When the table cannot be read they throw, so no comment gets in. `COMMENT_READERS` in the same test names every line that reads comments of a tracker, as `held-back`, `adapter`, `pull-request`, `person` or `no-text`; a new line, or a listed one that is gone, fails it.
  - **Who decides.** `/api/to-approve` answers only a person's credential (`isPersonCredential`), also for reading. The internal token gets 403, because every unisolated agent can read it. There is no CLI verb and no MCP tool, also not for the countdown. Never add one.
  - **What is sent** is what the owner saw: the entry keeps the text, the quote and the thread, every decision carries the revision of the text, and `chat-delegation.ts` uses `written` for the card and `approved` for the work, which both decide with `plan`. A quote in a chat message (PAN-8023) has `quotedWriter`, null when it is not known, and `quoteMissing` when it cannot be passed on; the approved message carries only the quote of the entry. The same words are a repeat only with the same quote of the same writer, because "please answer" with another quote is another question. A message whose quote cannot be passed on is never a repeat.
  - **Files (PAN-7891).** A `GateDoor` with `files` can load the files of its messages. The gate loads them into `services/chat-files.ts` as soon as the entry is stored, and again after a restart, and the intake never waits for them. The entry's `attachments` is `loading` or `ready` with `kept` and `left`; until it is ready an approval gets 409 `files-loading`. `GET /api/to-approve/:id/files/:n` serves one kept file to a person's credential: a picture with its kind, everything else as a download, both with `nosniff` and a `sandbox` policy. `components/toApprove/ToApproveFiles.tsx` reads it with `fetch`, because an `<img>` does not go through the phone's secure channel, and never shows text as HTML. An approval sends files only with `withFiles: true`, which the card sends when it shows them. A yes without it, for an entry with loaded files, gets 409 `files-not-shown`, whose text an old page shows on the card (PAN-7966); a second one for the same revision from the same credential within 10 minutes (`TEXT_ONLY_YES_MS`) sends the text alone, and a message without words is refused every time. A notification for a message with files offers only "Read and approve" (`lib/push/classify.ts`); [PAN-7887](https://github.com/eltmon/overdeck/issues/7887) must keep this, because a notification cannot show files. Every end of an entry deletes its files, so `foreign_messages.passed_on` records their names for "Decided": `ToApproveDecided.files`, given only for a `sent` entry without a `reason`. The gate writes it at the yes, before the delivery. The delivery writes it again when it knows more, such as a model that cannot read pictures (`noteFiles` in `chat-file-delivery.ts`, called by `tellLeftOut` in `chat-delegation.ts` and by `chat-tie-runner.ts`); the last write wins, and a write that fails is logged as `files_not_noted`. See [CONNECT-SERVICE.md](CONNECT-SERVICE.md#files-of-a-message-pan-7891).
  - **Answers.** With "Show me the answer first", `chat-thread-relay.ts` offers the answer to `holdAnswer`, and it becomes an entry of kind `answer`. A turn lists every approved message that its answer may answer. `chat-tie-runner.ts` does the same for a channel or space that is tied to a conversation (PAN-7880).
  - **An answer with files (PAN-8250)** becomes an entry of kind `answer`, also for the owner's own question. Nothing posts it but the owner's Send or a countdown that they switched on (PAN-8410). Its files are a set of `chat-files.ts` under the key in `context.answerFiles`, made by `chat-answer-files.ts` when the conversation named them. The entry shows them as `attachments`, like those of a message, without the ones that an earlier Send already brought. The body of the yes says `withFiles: true` or `withoutFiles: true`, never both. A kept file with `link` goes out as a download link in Google Chat (PAN-8329): `text` can be read on the card, `binary` cannot, and without `link` the file goes out as text. The card says so below each file, and its yes says `linksShown: true`. A yes with `withFiles` and without `linksShown` for an entry that shows such a file gets 409 `files-not-shown` each time, because an older page calls the file text. `services/approval-answer-files.ts` sends the files through the door's `postFiles` before the text, and a failure puts the entry back with `lastError`. The page waits 170 seconds for such a Send (`lib/toApprove.ts`), because the machine gives the files 120 and the text 30. A place that refused files is remembered for 7 days in `foreign_message_settings`. See [CONNECT-SERVICE.md](CONNECT-SERVICE.md#files-with-an-answer-pan-8250).
  - **A message that a conversation prepared (PAN-8348)** is an entry of kind `answer` with `prepared`: `to` is the earlier message whose thread it goes into, null for a new one, and `replaced` says that it took the place of one that was not sent. `services/approval-kept-answers.ts` holds `keepPrepared` beside `holdAnswer` and `keepAnswer`. Its place hears nothing before it goes out, so `decline` and `sweep` tell nobody. One waits for each tie; a newer one ends it as `withdrawn`, which the list shows as "Replaced by a newer message". The feed gives `prepared` without the id of the tie. A notification never offers Approve for it, because it cannot show the thread or that a message was replaced. The tool that prepares it decides nothing. See [CONNECT-SERVICE.md](CONNECT-SERVICE.md#messages-that-a-conversation-prepares-pan-8348).
  - **The countdown (PAN-8246).** The owner can let the messages of one writer go on by themselves. A rule is a row of `foreign_message_people`: a door, an account there (`GateDoor.account`) and the id of a writer, never a name. The gate takes all three from the entry, so no request can name them. `services/approval-countdown.ts` has one `pass`, which starts and stops every countdown from the rows and not from events, so a crash between two steps heals one second later. `approval-gate-boot.ts` calls `tick()` every second, only in the primary dashboard. It takes no argument, so no route can send one entry this way.
    - **The deadline is an absolute time** in `foreign_messages.auto_at`. The feed gives `automatic.countdown.endsAt`, and the page computes the seconds; nothing in the feed changes by itself.
    - **One way to send.** A press and a countdown both go through `deliver` in the gate. The claim of the entry also requires the `auto_at` that the caller saw, so a press, a stop and a second dashboard cannot send twice.
    - **Away.** When more than 10 seconds (`AWAY_AFTER_MS`) passed since the last pass, or there was none, a deadline that is over starts again in full. One that is still ahead stays, so a reload does not restart an hour.
    - **Several messages.** Those that start in one pass for one person end `seconds` apart, oldest first. A later one gets its full time and never ends before one that counts already. `auto_seconds` keeps the real length, so every text is true.
    - **What never counts:** an answer without files, a message without a project, one whose files are not loaded, and one with `auto_off`. That is `owner` after a stop, `failed` after any delivery that did not arrive, and for a message of Overdeck also `limit` and `look`. A new rule clears `owner` for that person, never `failed`.
    - **What the agent hears.** `ApprovedMessage.writer.automatic` goes through every door to the prompt, which then says that a rule let the message through and that the owner may not have read it. A door must hand on the whole `writer`.
  - **Messages of Overdeck that go out by themselves (PAN-8410).** The same `pass`, `tick` and `deliver`, with a second kind of rule: one person in one place, in `foreign_message_recipients`, for answers with files and prepared messages. `services/approval-outgoing.ts` says which entry may count and for whom. Neither kind of rule switches the other on.
    - **The person is an id that Overdeck stored itself** in `context.outgoing`: the writer of the approved message that is answered, or of the one in `reply_to`. A name in a text never counts. Without a person the entry waits, and `outgoing.waits` in the feed is the sentence for the card. The feed holds no path and no id of a member.
    - **What waits:** what has no certain person, a secret, something else in the turn (`mixed`), an answer that the owner wanted to see first, a missing file, a file with `link` (PAN-8329: the link works outside the place too, and the gate takes `linksShown` only from a press), and a try that may have arrived. The secret check runs on the text before `safeAnswer` hides its secrets (`hidesSecret`), because afterwards nothing is left to find.
    - **The last look** (`services/approval-last-look.ts`) runs at zero and before the claim, within 30 seconds: the person is still allowed (`GateDoor.allows`), nobody from outside joined since the rule was made, and the copy and the file on the disk still have the sha256 of the moment when the conversation named the file. What it cannot check keeps the entry waiting with `lastError` and `auto_off` `look`. What is posted is always the copy.
    - **From outside** is decided in Slack only, with `users.info` for members who were not there when the rule was made. Google Chat gives the Worker no such fact, so `PlacePeople.members` is null there and the card says so.
    - **The limit:** `OUTGOING_PER_HOUR` (6) for each person, over all places of an account, counted from `auto_person` with those that count now. One above it gets `limit` and waits until the owner decides, or a loop would go on at 6 an hour with nobody looking.
    - **A newer prepared message** keeps `owner`, `limit` and `failed` of the one that it replaces, so a conversation cannot undo a stop. It does not keep `look`, because nothing was sent then.
    - **The thread hears nothing of the countdown.** "The answer waits for Ed's approval." stands there only while the answer does wait (PAN-8484, `services/approval-answer-line.ts`). The texts for the conversation never say whether there is a rule.
    - **The rules of a place end** when it is disconnected or tied to another conversation (`forgetPlace`).
  - **Who may ask for work (PAN-8477).** The owner can say for one person in one connected channel or space that the conversation may do the work their messages ask for, without a go-ahead. `services/approval-work.ts` holds the rule, and a grant is a row of `foreign_message_askers`: the id of the tie and the id of the person. Nobody has one until the owner switches it on.
    - **It is no countdown.** A rule of PAN-8246 says whether the owner reads a message first; the grant says what a message may ask for. Neither switches the other on, and the pause does not touch a grant.
    - **Asked at the delivery.** `ChatTieRunner.deliver` asks `mayStartWork` just before it builds the text, so a change also counts for a message that waits. An error counts as no. `tiedMessage` then writes `ALLOWS` instead of "unless your operator agreed to that here", for this one message. It names what still needs the owner: money, deletions, settings, secrets and work outside the project. That is an instruction to the model and not a lock.
    - **In the feed**, `askers` lists the grants and everybody else who wrote in a connected place, because a message that went on by itself leaves no card. An entry has `work` only when the conversation of its connected place gets it. `key` is what `POST /api/to-approve/people` takes as `asker`; compare it whole and never split it.
    - **It ends** with the place (`forgetPlace`) and with the account (`forgetAccount`, and `forgetWork` when Slack or Google Chat is disconnected in Overdeck). Another conversation that takes the place has a new tie id, so an old row never counts for it. A handoff keeps the tie, and so the grant.
  - **Notifications** come from `approval-gate-boot.ts` through `pushToApprove`; `lib/push/classify.ts` decides when a browser may offer Approve. An item may have a `wave`: a pending key with a new wave notifies again under the same tag, so every countdown, and a try that failed, has a notification of its own.
- **One list, one set of rules (PAN-7283).** `buildNeedsYouList()` in `packages/contracts/src/needs-you-list.ts` is the only code that decides what needs the operator and what stands for what. Never merge or add items anywhere else.
  - **One item per issue.** Agents and conversations that ask, a budget hold and a push that waits stand for their issue. Its derived state and its Activity row then add only what they offer (Retry start, Start agent), in `row`. A Flywheel request, a question asked in passing and a linked machine's row stand for nothing but themselves. When several agents ask about one issue, the item holds all of them in `subjects`, its text begins with "2 questions", and it counts as two: every number is `countNeedsYou()` of the list, what has to be answered, never the number of entries. The usage-limit hold stands for every session it holds and for the bare mark that a held agent's blocked pane puts on its issue; an Activity row of that issue stays.
  - **Every entry names something a person can do (PAN-7478).** Work that a machine does, or waits for by itself, belongs in the feed and never here. `NEEDS_YOU_ACTION` in `packages/contracts/src/needs-you-input.ts` gives the action of each kind. A kind whose action is `null` never makes an item (`actionableKinds`), a new kind does not compile without a decision, and a decision item shows its action as its text. An Activity row with `needsYou: true` says in its own message what to do next:

    | Entry | What a person does | In "Needs you" |
    | --- | --- | --- |
    | An agent drafts a plan (`enterPlanMode`) | nothing: it asks when the plan is ready | no |
    | Question, permission, plan, menu, secret, machine link, sign-in, bot, push, held handoff, budget | answers it | yes |
    | An agent's turn ended (`agentTurnEnded`) | answers the agent | yes, but not while its own subagents run. Only a real turn end counts, recorded as `turnEndedAt` in the runtime snapshot; a session start and a compaction report `idle` too and do not count (PAN-7710) |
    | Bot connected; plan near its limit | removes an unknown bot; switches the account or pauses work | yes |
    | The owner's first mention in a Slack channel or Google Chat space (`chatPlace`, PAN-7895) | allows people of that place in the dialog (`components/ChatPlaceDialog.tsx`), or chooses Not now | yes, once for each place, and only for the root session; not when everybody there is allowed already (PAN-8220). The shared title does not name the place, because agents can read it; only the browser's title (`chatPlaceTitle`) and the card do |
    | Coding agent update failed | runs the update command | yes; a failure that passes by itself is left out |
    | Planning files that no longer reach their upstream (`planHomeDrift`) | presses Repair | yes |
    | Disk, memory; a machine out of reach; GitHub App incomplete | frees it; checks the machine; adds the permissions | yes |
    | Sessions that a restart or shutdown stopped | chooses what to resume | only interrupted work of open issues, and not during a run |
    | A red `main` | starts a repair, or runs the failed jobs again | only when nothing checks it again and nobody repairs it ([MERGE-WORKFLOW.md](MERGE-WORKFLOW.md)) |
    | A review that Overdeck gave up on or was refused | requests the review again | yes |
    | An agent start that a dirty workspace or a full disk refused | commits or discards the changes; frees disk space | yes |
    | Feedback without a live agent; one that was delivered again and again | starts the work agent; tells the agent what to do | yes |

  - **The server builds it for one caller.** `services/needs-you-list.ts` takes the feeds above and nine sources of its own: waiting agents, issue states, the Flywheel's requests, the Activity rows that need a person, managed bots with a step to approve (the bot's name only, for a person who may approve, [Managed bot authority](managed-bots/authority.md)), the disk alert, harness updates, the GitHub App check and plan usage. What the caller may not read on a source's own route is left out before the list is built, so a budget hold that a phone may not see does not hide the issue row it stands for.
  - **A set of its own.** A feed that does not answer sends every page back to polling; the nine sources are a separate watched set, so that none of them can. One that fails keeps its last answer. One that never answered is named, and the list is then not sent.
  - **Only for a visible page.** `GET /api/needs-you/feeds?list=1` adds `list`. The nine sources are checked while a client holds `pan.subscribePageStatus`, which only a visible page does; a change raises the same revision and sends the same `needs_you.changed`. A list ends with its news: `NeedsYouSync` drops it when the stream goes down or the tab is hidden, starts a read that was under way again, and the page builds its own until the next answer. `NeedsYouSync` sends `list=1` only from a tab that is shown, so nothing is built for a hidden one. The Live Activity needs the list all day while a phone is paired; without a visible page it takes answers up to 15 s old, and the Flywheel's requests up to 5 minutes old.
  - **A page only removes.** `openNeedsYouItems()` takes out what this tab answered or dismissed, and `withNewerAnswers()` (`lib/needsYouNewerAnswers.ts`) what a feed that the page read after the list no longer has, so an answer never waits for the server's next list. A page without a list from the server (an older server, a stream that is down) runs the same function on its own feeds. While the stream is down, `NeedsYouSync` also reads `GET /api/activity/feed`, so that the Activity rows count on every page.
  - **No number before every source has answered once (PAN-7795).** A source without an answer looks like an empty one, so a page that starts would count 0, then 1, then 4. `beginFirstAnswers()` runs before the first render, and `NeedsYouSync` moves `firstAnswers` in `lib/needsYouPush.ts` through three states, only forward:
    - `reading`: some source has not answered, or the server's list is on its way. Every surface shows "–" and the line "Still reading what needs you." The page All projects is the exception: its counts also decide its filter and order, so it shows each project's known items at once. The left column shows no amber dot: **Work** has a grey one when there is a last number, and the heads **Conversations** and **Issues** have none.
    - `partial`: a source failed, or was silent for 5 s (`FIRST_ANSWERS_MS`). What is known shows as "3+", nothing known as "–", and the line names the source: "Not complete: still reading the Flywheel; could not read questions." A page whose event stream never comes up stays here.
    - `null`: the server's list is in use, or the page's own sources have all answered and no list is on its way. This is final for the page's life: nothing watches any more, and a read that fails later keeps the last rows.

    Never print `countNeedsYou()` of the shared list by itself: `needsYouCount(known, useNeedsYouGaps())` words the number, so that a zero is always a complete one. A new source of the list also needs a row in `lib/needsYouSources.ts`, with its name and the number of errors after which it counts as failed.
  - **Every surface shows the same item.** They read `useNeedsYouItems()` and render `NeedsYouRowActions` (`components/needsYou/`) beside their Open button: Retry start, Open conversation, Start agent, and one button per question when several agents ask about one issue.
  - **The phone** (`MobileNeedsYou`) lists what waits on linked machines apart, under **On other machines**. The number above its first group is what the Live Activity counts for this machine.
  - **Other readers.** `GET /api/needs-you` has the list as `items`, with text and ids only, and `itemsMissing`; `?items=0` leaves both out.
- **The small status answers are pushed too (PAN-7177).** `services/page-status.ts` watches 17 answers that every page shows and that rarely change: disk alert, sound control, notification pause, stranded sessions, Deacon pause, Linear and Codex sign-in, Deft issues, CLIProxy, sync, trackers, harness updates, deploy staleness, the network, what Home shows (`homeView`, PAN-8315), the message that waits on the first screen (`waitingStart`, PAN-8316) and the workspace list. `GET /api/page-status` answers with all of them, and `components/PageStatusSync.tsx` (mounted beside `NeedsYouSync`) writes them into their readers' query keys.
  - **Only for a visible page.** The server checks while a client holds the `pan.subscribePageStatus` stream, which carries the revision of the last change. A page holds it while its tab is visible, and reads once when the tab is shown. A hidden tab costs the server nothing here; it asks for the notification pause itself, once a minute, because its desktop notifications obey it. The page opens the stream only after the route has answered: the phone app can be newer than its server, and a server that does not know a method ends every stream on the socket.
  - **A set of its own.** Some of these sources are slow. In the needs-you set, one that does not answer would bring all of those polls back. Here a reader polls only when its own status is missing: it takes its options from `usePageStatusPolling('<name>', ms)` (`lib/pageStatusPush.ts`).
  - **Pace and change rule.** These rules are for all of them. `everyMs` is at least the interval the page polled at while all was well. Stranded sessions, Codex sign-in and the workspace list cost the main thread 58 to 85 ms per read, so they are read once a minute, and the list also at most 10 s after an event that can change it (`WORKSPACE_LIST_EVENTS`). The 14 of PAN-7177 together cost about 0.3 s a minute; the budget is 0.5 s. A reader that polled faster during a problem still does (a blocked Linear sign-in, CLIProxy down). `changeKey` leaves out what moves on every read, such as `checkedAt`, free space without an alert, and the sound daemon's queue and video memory; without it, every check would send an event. A view that shows such a number keeps its own poll while it is open (the sound menu).
  - **Age.** The answer gives each status's age. A page takes one when it was read later than what the page holds, so an older shared answer never undoes a click. Two answers of the server are ordered by `revision` instead: one with a higher revision replaces a held one, whatever its age (PAN-8290). The age decides only against what the page read or set itself, because it is not exact enough to order two answers: the first bundle of a page has the time of its arrival, and `askedAt - age` can be seconds too early when the server waited for a slow source before it answered. The page keeps the revision beside the cached data (`lib/pageStatusRevision.ts`). The workspace list is `large`: the answer gives only the time since it changed, and the page then reads the list's own route.
  - **The first look (PAN-7515).** The server first looks at a source when a page comes, often after that page has read the source's own route. So the route of a `large` answer records what it served (`servedPageAnswer`, `services/page-status-wake.ts`), and the first look compares with that. The same answer is no change, and the page does not read it again. Without a record the first look counts as a change, as before.
  - **Access.** Each status follows its own route's row in `route-scopes.ts`.
  - **A new status** needs a route and a source in `page-status.ts` and a query key in `PAGE_STATUS_KEYS` (`lib/watchedFeedKeys.ts`). A route file that announces its own write calls `wakePageStatus('<name>')` from `services/page-status-wake.ts`; importing `page-status.ts` there would be an import cycle.
- **The Command Deck's own answers are announced (PAN-7355).** `services/page-status-announced.ts` adds eleven answers to the same set, so that an idle tab does not read one again to learn that nothing changed. An idle, visible tab sends 6 requests a minute, or 8 while a container runs: `version`, `page-status`, `needs-you/feeds` and `costs/by-issue` once each, the epics of the Workspaces section twice, and the container numbers twice. The change summary of an open conversation adds 2 while that conversation works.

  | Name | Own route | Checked every | What counts as a change |
  | --- | --- | --- | --- |
  | `conversations` | `/api/conversations` | 10 s | Any row, or the order; not when a linked machine was last seen (`services/conversation-list-mark.ts`) |
  | `scheduledMessages` | `/api/conversations/:name/scheduled-messages` | 10 s | For each conversation, the count and the last update of the rows its page shows |
  | `systemHealth` | `/api/system/health` | 15 s, and after `system.health_severity_changed` | The state and the reasons; for the file-watcher reasons also the whole percent |
  | `machines` | `/api/machines` | 30 s | This machine without its load; each link's id, label, state and whether it is hidden; the inbound links |
  | `githubApp` | `/api/github/app` | 60 s | The last check |
  | `conversationSearch` | `/api/settings/conversation-search/status` | 60 s | All but the time of the last success |
  | `mergeTrain` | `/api/merge-train/generations` | 60 s | What `?view=members` answers |
  | `deckProjects` | `/api/issues/resource-allocated`, `/api/registered-projects` | 30 s | All but the times of the scans |
  | `sessionTrees` | `/api/session-trees` | 30 s | All but the durations, and `startedAt` of a session without one |
  | `flywheelStatus` | `/api/flywheel/status` | 30 s | `run`, `lastTick` and `previousRun`; not the board or the health strip |
  | `workspaceStacks` | `/api/workspace-stack-health` | 30 s | For each issue with containers, one string: the health of its stack and the state of each container, without ages |

  - **`changed`.** A message of `pan.subscribePageStatus` names what changed. For a `large` answer the page reads only that answer's own route (`OWN_ROUTE_KEYS` in `PageStatusSync`), and only while the answer is pushed to it. A name gives nothing away, so the own route keeps its own access rule. A message without `changed` comes first on the stream, from an older server, and when an answer came or went; the page then reads `GET /api/page-status`, which also tells it what it must poll itself. All but `scheduledMessages` and `workspaceStacks` are large. The page compares those two with what it holds, and reads only the queue or the workspace that differs.
  - **`speaking`.** The start and end of speech come as a value, so speech costs no request. Only the sound daemon knows it: after an answer, `againMs` of a source asks for the next read before its `everyMs`, and the sound control uses it to ask the daemon every second while it speaks or has a queue, and for 10 s after an announcement (`wakePageStatus('ttsControl')`).
  - **A cache write keeps `updatedAt`.** A missed message is found by the age that `GET /api/page-status` gives once a minute: the page reads again what it read before the last change. So code that patches one field of an announced or pushed answer (`speaking`, a session-tree delta, a counted-on duration) passes the held `dataUpdatedAt` to `setQueryData`. Otherwise old data looks newer than the change.
  - **What moves by itself** is left out of the change rule, and the page takes care of it: `useDeckProjects` counts durations on every 30 s, and a view that shows live host numbers passes `live` to `useSystemHealth`. The health dot reads once when the pointer or the focus comes to it and its answer is old.
  - **When the stream is down, or a source fails,** each reader polls at its old pace, as with the small answers. The project list still asks every 5 s while a project waits for its first scan, and the conversation list every 1 or 2 s while a row starts or forks.
  - **A new announced answer** needs a route and a source in `page-status-announced.ts` that returns only what a page shows, `everyMs` of at most the poll it replaces, a key in `OWN_ROUTE_KEYS`, `usePageStatusPolling('<name>', ms)` in each reader, and a row in this table. A `large` one also calls `servedPageAnswer('<name>', …)` in its route with the body that the source's `read` returns, or each first page of a server run reads it twice. The source imports its modules inside `read`.
  - **The count** is in `App/AppHealthHosts.requests.test.tsx`, for a quiet minute, a minute with speech and one without the stream. `scripts/measure-idle-tab.mjs` counts a real tab ([TESTING.md](TESTING.md)).
- **Two long lists send only what changed (PAN-7177):** the conversation list and the cost of every issue (`GET /api/costs/by-issue`). `lib/conversationListFetch.ts` is the one reader of the plain `GET /api/conversations`; a new reader of the `['conversations']` key uses its `fetchConversations`. `fetchCostsByIssue` (`components/frame/deck/issueCostRows.ts`) is the one reader of the costs. An issue's row also has `agentCosts`, the lifetime cost of each of its agents by agent id, which the server reads from `cost_agent_rollup`; without that rollup the rows have no `agentCosts`, and the ledger is not scanned for them (PAN-7320). It is inside the row because the delta reader keeps only rows. Both come from `createListReader` (`lib/listDeltaFetch.ts`). It sends the mark of the list it holds in the header `x-overdeck-list-mark` (`new` at first), and the server's `createListDelta(<key field>)` (`services/list-delta.ts`) answers with the changed rows, and with all keys in order when a row came, went or moved. A linked row's `machineLastSeenAt` moves with every heartbeat of its machine, so a change of that field alone sends no row (`createListDelta`'s quiet field, PAN-7186); a page shows the time only once the machine is offline, and that change sends the row with its latest time.
  - **One state for all pages.** Each row has the number of its last change, and a mark is `<server run>-<number>`. The server keeps one copy of the list and nothing per page. Rows are compared field by field, not as JSON.
  - **The whole list** goes to a page without a mark, or with one from another server run (after a restart, or when the phone shows another machine). A client that sends no header gets it as before, and so does a request with a query (`?linked=0`, `?limit=`) or from an isolated agent. An older server ignores the header.
- **A sidebar row reads little (PAN-7177).** An issue row reads nothing for itself, folded or not (PAN-8031): its agents come with the session trees and its conversations with the issue list. The workspace is read by an open issue (`useWorkspaceQuery`, every 30 s) and by Home's browser card. When the string of an issue's stack changes, `PageStatusSync` reads that workspace at once, and again after 35 s, because the server keeps its probe of the app for 30 s (`PROBE_CACHE_TTL_MS`). A session row reads nothing: it shows its agent's cost from the `['costs-by-issue']` answer that the left column loads (`useAgentCost` in `issueCostRows.ts`, PAN-7320). The session trees carry no cost, because a working agent's cost would make every open tab download them again. The merge batch in the tab Changes reads `GET /api/merge-train/generations?view=members`, which has only the fields it shows. The row's menu mounts when it is first opened, because it asks the server about the issue's agent (`has-session`); it then stays, because it holds the dialogs. The routes `resource-details` and `resources?view=containers` have no reader in the dashboard now; they stay for a tab that was opened before an update. Home's browser card reads the dev servers of its five issues in one request (`GET /api/browser/dev-servers?issues=`), and takes the workspace addresses from the `['workspace', <issue>]` query that an open issue reads (PAN-7369).
- **A hidden tab stays quiet (PAN-7177).** A poll must rest while the tab is hidden: a React Query `refetchInterval` does by default, and a poller that cannot use a query uses `startVisiblePoll()` (`lib/visiblePoll.ts`), never a bare `setInterval`. A hidden tab polls only `notifications/pause`, which its desktop notifications obey, and `version` for reachability, both every 60 s. A refetch that a server event starts (a new agent, a new conversation, a reconnect) goes through `refetchWhenShown()` (`lib/refetchWhenShown.ts`): a hidden tab reads once, when it is shown. `App/AppHealthHosts.requests.test.tsx` counts the requests per minute of the shell's own pollers.
- **Health and status polls live in leaf components (PAN-6445).** `App` only dispatches routes, once per page load, and returns `<DesktopApp />`, which the React Compiler compiles. The `backend-health`, `tracker-status` and `cliproxy-status` polls, both restart mutations and the dashboard-lifecycle read live in `App/AppHealthHosts.tsx` (`BackendHealthPoller`, `DegradedModeHost`, `MissingTrackerKeysBanner`, `CliproxyDownBanner`, `UpdateDialogHost`), so a poll result re-renders only its leaf and never `DesktopApp`. Relative-time labels (`AgentsMenu`, `StoppedAgentsBanner`, `HomePage`, and `ActivityFeed` at 15 s) take `now` from `useSharedTick()` (5 s by default), so they advance without a shell re-render.
- **Timeline rows keep their identity across streaming deltas (PAN-6445).** `deriveMessagesTimelineRows` reuses message, work and compact-boundary rows through `WeakMap` caches in `MessagesTimeline.logic.ts`, keyed on the immutable `ChatMessage`, the first `WorkLogEntry` of a group and the `CompactBoundary`, so `memo(TimelineRowRenderer)` bails out for every unchanged row. Only the trailing in-progress assistant row renders as streaming (`findStreamingAssistantRowId`: the newest assistant row after the last user message, while it has no `completedAt`), because the Claude parser leaves `completedAt` unset on every assistant message that stopped for a tool call. Edit from here still reads the conversation-wide flag, and only the `working` row receives `workingPhase`.
- **`highlightCache` holds sanitized Shiki HTML and is read while streaming (PAN-6445).** `highlightCode` in `ChatMarkdown.tsx` reads the cache first, sanitizes once on a miss, and writes only when not streaming, since a partial block's code changes on every delta. `CodeBlock` renders the cached string with no second `DOMParser` pass.
- **Chat content reads narrow contexts (PAN-6445).** `useTranscriptConversation()` reads a name-only context, so a pull-request link change does not re-render every `ChatMarkdown`. `StageDeckProvider` also provides an action-only value read by `useStageDeckActions()` (`TranscriptLink`, `MarkdownFileLink`, `MarkdownDocLink`); it changes only when an action or the deck key changes, because `revealPane`, `openBeside` and `openBrowserBeside` read the layout, active pane and panes from the stores at call time. `useStageDeck()` keeps the full value, `conversationBeside` included.
- **`XTerminal` decodes each socket's PTY frames with one streaming `TextDecoder` (PAN-6445),** so a UTF-8 character split across frames stays intact, skips `setConnectionStatus` when the status is unchanged (a ref guard), and reads Auto-copy through a ref, so toggling it never reconnects.

The React Compiler now memoizes every component it can compile; see [React Compiler (PAN-4561)](#react-compiler-pan-4561) for the rules that make it skip one and for the no-manual-memo policy.

**Render-count tests.** `src/dashboard/frontend/src/test-utils/renderCounter.tsx` provides `createRenderCounter()` (a `Probe` that counts React `Profiler` commits of a subtree, mounts excluded), `applyStoreEvents(events)` (applies domain events inside `act`), `resetDashboardStore()` and `seedDashboardStore(partial)`. The tests assert render counts, never that a `memo` exists, so they stay valid when the React Compiler ([PAN-4561](https://github.com/eltmon/overdeck/issues/4561)) replaces hand-written memoization. Each fixed path has one, and all run in CI through `npm run test:frontend`:

- `src/lib/__tests__/selectBackendPanes.render-count.test.tsx`
- `src/components/IssueActionMenu/__tests__/useIssueActions.render-count.test.tsx`
- `src/components/CommandDeck/__tests__/CommandDeck.render-count.test.tsx`
- `src/App/AppLiveStoreHost.render-count.test.tsx`
- `src/components/Stage/cockpit/IssueMissionControl.render-count.test.tsx`
- `src/components/chat/__tests__/ComposerFooter.streaming-render-count.test.tsx`
- `src/components/CommandDeck/__tests__/ConversationList.render-count.test.tsx`
- `src/App/AppHealthHosts.render-count.test.tsx`
- `src/components/Stage/__tests__/stageDeckActions.render-count.test.tsx`
- `src/test-utils/renderCounter.test.tsx` (the harness itself)

A test fails when a subtree re-renders more than it should. To count renders of a memoized component, count inside it (for example through a hook it calls on every render, as the composer test does with `useHandoffNotice`), because a `Profiler` wrapped around a memoized child also fires when the wrapper re-renders.

**Profiling.** A profiling build measures which components commit, how often, and their self render time, against the live dashboard:

```bash
npm --prefix src/dashboard/frontend run build:profile     # writes .tmp/dashboard-profile, aliases react-dom to react-dom/profiling
npm --prefix src/dashboard/frontend run preview:profile   # serves it on :3010 (port must be free), proxied to the dashboard on :3011
cd src/dashboard/frontend && PROFILE_LABEL=baseline npx playwright test tests/profiling/render-profile.spec.ts
```

The dashboard on `:3011` must trust the preview origin. A `pan up` dashboard does not trust port 3010 by itself (PAN-6231), so start it with `OVERDECK_TRUSTED_ORIGINS=http://localhost:3010` in its environment.

The spec installs a bippy-based probe (`tests/profiling/render-probe.ts`) before React loads and runs four scenarios: a streaming conversation (40 synthetic deltas through the profile-only `window.__overdeckQueryClient`), a domain-event burst with no conversation open (20 batches applied through `window.useDashboardStore`, each carrying the store's current sequence so replay is unaffected), composer typing, and 65 s of idle tickers. S2 and S4 open the project home `/command-deck/<PROFILE_PROJECT>` (default `overdeck`), because a bare `/command-deck` auto-selects the first conversation. It is read-only: it never clicks a control that changes server state. Results go to `.tmp/pan-4560-profile/<label>.json` and `<label>.md`; each scenario table starts with the watched surfaces, then the top 15 components by updates.

## React Compiler (PAN-4561)

The dashboard frontend and the phone app (`apps/mobile`) run on React 19. The oxc React Compiler memoizes components and hooks at build time through `@vitejs/plugin-react`'s `react({ compiler })`; there is no Babel step. The options live in `src/dashboard/frontend/reactCompiler.ts` (`{ target: '19', panicThreshold: 'none' }`) and are shared by `vite.config.ts`, `vitest.config.ts`, `apps/mobile/vite.config.ts` and the coverage scan, so tests run the same compiled code the build ships. `src/__tests__/reactCompilerEnabled.test.tsx` proves the Vitest suite runs compiled code. `@vitejs/plugin-react` (6.4.0) and `oxc-transform-react` (0.163.0) are pinned exactly so a baseline made on one machine reproduces on CI. The plugin's peer range limits the compiler version, so raise the two together.

**Builds never fail on a skip.** With `panicThreshold: 'none'` the compiler leaves a component it cannot compile as it is and the build continues. A skipped component gets no memoization at all, so the coverage test below is the gate, not the build.

**What makes the compiler skip a component, and the fix.** These are the Rules of React that the compiler checks:

- **A ref read during render** (`ref.current` in the component body or in a value passed to JSX). Read refs only in effects and event handlers. A value the render needs belongs in state.
- **A hook called conditionally or in a loop.** Call hooks unconditionally at the top of the component; split the component when a branch needs its own hooks.
- **`try/finally`, or `throw` inside `try/catch`, in a component body or a closure the compiler analyzes.** Use `promise.finally()` instead (`post(path).finally(() => setBusy(false))`), or move the work into a module-level function that the component calls.
- **A wrong dependency list of a `useMemo` or `useCallback`** ("Found extra memoization dependencies", "Found missing memoization dependencies"). The list must name what the body reads, no more and no less. An entry must be a simple expression such as `x` or `x.y`, so put a value like `workspace !== undefined` in a variable first. An `eslint-disable` comment of a `react-hooks` rule does not skip a component with this compiler version.
- **A `"use no memo"` (or `"use no forget"`) directive.** It opts the function out by hand; remove it and fix the underlying rule break.
- **Not a skip, but a stale value: a render call that reads something outside its arguments.** The compiler caches a call by its arguments, so a function with `nowMs = Date.now()` or one that reads a module-level `Map` keeps its first answer. Pass the time from `useRenderClock()` (no timer, as fresh as the last render), or make the changing input an argument. Nothing checks this; look for it when you raise the compiler.
- **Impure reads during render** (`Date.now()`, `new Date()`, `Math.random()`). Take time from a clock hook such as `useNowTick` and pass it in. A `useMemo` that lists a dependency it never reads does not work under the compiler: the compiler infers dependencies from what the body reads, so read the value you depend on.

When a fix needs more than one of these, move the logic into a module-level function, use `promise.finally()`, or split the component.

**The three ratchets.** Each one only shrinks. Raising or adding a row is a hand edit in a commit whose message names an issue; `scripts/lint-ratchet-audit.sh` rejects it otherwise.

| Ratchet | File | Fails when | Check | Update |
| --- | --- | --- | --- | --- |
| Compiler skips | `scripts/react-compiler-skip-baseline.txt` (`<count> <path>`; count = compiler diagnostics + opt-out directives) | a frontend source file has more skips than its row, or skips with no row; or a row is higher than the file's count | `src/__tests__/reactCompilerCoverage.test.ts` (frontend CI subset), or `npx tsx src/dashboard/frontend/scripts/reactCompilerCoverage.ts --check` | `npx tsx src/dashboard/frontend/scripts/reactCompilerCoverage.ts --update` |
| Manual memo | `scripts/manual-memo-baseline.txt` (`<count> <path>`; `useMemo(`, `useCallback(`, `memo(` call sites) | a file has more call sites than its row, or any with no row | `npm run lint:manual-memo` (part of `npm run lint`) | `bash scripts/lint-manual-memo.sh --update` |
| Compiler lint | `eslint-react-compiler-allowlist.json` (paths) | a file not on the list breaks an `eslint-plugin-react-hooks` compiler rule (`react-hooks/refs`, `purity`, `set-state-in-effect` and the rest, set in `eslint.config.js`) | `npm run lint` (ESLint step) | remove the path once the file is clean |

The ESLint rules use the plugin's Babel build of the compiler, which disagrees with oxc on some files, so the skip baseline (oxc, same version as the build) is the authority for "skipped" and the lint allowlist is kept separately. `react-hooks/exhaustive-deps` stays off: the compiler validates memo dependencies itself.

**The coverage test has an explicit timeout.** `reactCompilerCoverage.test.ts` compiles every frontend source file (about 1,700 in December 2026), which takes 3 to 5.3 s on CI, so its baseline test sets `{ timeout: 60_000 }` instead of Vitest's 5 s default, which failed `main` once ([PAN-6550](https://github.com/eltmon/overdeck/issues/6550)). The scan is synchronous, so the larger timeout adds no run time. If CI times approach 30 s, make the scan cheaper rather than raising the timeout again.

**No manual memo.** New `useMemo`, `useCallback` and `memo` are rejected by `lint:manual-memo`. Existing ones go away only after their file has no row in the skip baseline: in a skipped file the compiler adds no memoization, so removing hand-written memo there would undo the render fixes above. Until a file leaves the skip baseline, the Render discipline rules about identity-stable props for memoized children still apply to it.

**Renames and moved code.** A row follows a path, not a component. When a baselined file is renamed, or code moves out of it into a new file, hand-edit the rows in all three ratchet files to the new paths, in a commit whose message names an issue, because `lint-ratchet-audit.sh` treats a new path as an increase.

**Regenerating after a main merge.** Before `pan done` on a branch that created these files, re-create them so rows from files main changed are counted: `npx tsx src/dashboard/frontend/scripts/reactCompilerCoverage.ts --init`; delete `scripts/manual-memo-baseline.txt` and run `bash scripts/lint-manual-memo.sh --update`; and regenerate `eslint-react-compiler-allowlist.json` from an ESLint JSON run without it. `--init` is for that case only; normal work uses `--update`.

## Bundle splitting and lazy loading (PAN-6444)

Every dashboard page load used to eagerly fetch every route, every shell
dialog and Monaco, whether or not the tab ever visited `/context` or opened
a Plan dialog. Before this work: 45 eager assets, 12,858,852 bytes. Measured
after: 144 eager assets, 4,053,716 bytes — a ~69% cut, with routes, overlays
and heavy libraries now loading only when something actually needs them.

**The eager rule.** `App/AppRoutes.tsx` statically imports only Home, the
four skeletons, `BootstrapGate` and `BackendConnectionBoundary`; every other
route is `lazy()`. Of the remaining shell dialogs, only `ResumableSessionDialog`,
`ShutdownDialog` and `EmergencyStopOverlay` stay static — each is cheap and
always mountable, never gated behind an open flag. `App/LazyHosts.tsx` is
the one file that declares
`lazy()` wrappers for the standalone popout routes (`SharedConversationRoute`,
the four `Standalone*Route`s, `StandalonePaneRoute`), the shell overlays
(`CommandPalette`, `UpdateDialog`, `ShortcutsSheet`,
`IssueDrawer`) and the viewer hosts (`TasksViewerHost`, `PrdViewerHost`,
`XBriefViewerHost`, each gating a lazy `TasksDialog` / `PrdViewer` /
`XBriefFullscreen` on its own store id being non-null). Every lazy element is
wrapped in its own `<Suspense fallback={null}>` (or, for a route, the
branch's existing skeleton), so a chunk is requested only once the element
actually mounts.

**The palette's eager host and lazy body (PAN-7374).** The one overlay whose
window is not lazy is the command palette. `App.tsx` mounts
`components/CommandPaletteHost.tsx` through a static import: it renders the
dialog, the `<Command>` root, the search input and the query state, so the input
takes the keys in the same update as Ctrl+K. The / shortcut opens the same
host. Ctrl+J selects Conversations. The shared `Modal` handles focus and
dismissal. The results, scope controls and footer
(`CommandPalette.tsx`) stay lazy inside the host's `<Suspense>`, whose fallback
is the "Loading search…" line. With `fallback={null}` around the whole palette,
keys typed while the chunk loaded went to the Home composer, where Enter starts
a conversation. Two rules keep it that way: the host imports only types from
`CommandPalette.tsx` (a value import would make the body eager), and `cmdk` is
part of the eager bundle, because the input must sit inside the `<Command>` that
later holds the rows. The host controls the selected row. Changing the scope, filter
or sort selects the first row and scrolls to the top. Expanding a page selects the
first new row. Name sorting requests up to 50 local matches before showing 15.

The body is lazy, not late. `DesktopApp` calls `preloadCommandPalette()`
(`App/LazyHosts.tsx`) in a mount effect, which requests the chunk from
`requestIdleCallback` (at the latest after 10 s). A tab older than a deploy
would otherwise ask for a file that is gone at the first Ctrl+K, reload, and
send the rest of the typing to the composer. Popouts and the phone do not call
it, and a browser without `requestIdleCallback` (Safari) loads the chunk on the
first open as before. A failed idle import raises `vite:preloadError`, which
`recovery.tsx` answers with a reload.

**The drawer URL-sync rule.** `IssueDrawer` mounts only while
`drawer.issueId` is set, which is too late for it to sync itself from
`?issue=`/`/issues/:id` on a fresh load — nothing has opened it yet. `App.tsx`
owns that sync instead: `DrawerUrlSync` calls `syncDrawerFromUrl()` on mount,
so a direct deep link still opens the drawer. While `IssueDrawer`'s chunk loads,
`IssueDrawerOpening` stands in its place with "Opening `<ID>`…" (PAN-8168).

**The address of an issue (PAN-8027).** Only a page load, Back and Forward use `/issues/<ID>`; a click inside the
dashboard opens the drawer without it (see "A click on an issue" in
[ISSUE-VIEW.md](ISSUE-VIEW.md#a-click-on-an-issue-pan-8027)). On a phone, `main.tsx` replaces the address with
`phoneIssueSheetPath(id)` before it renders anything (`phoneIssueAddress` in `App/routes.ts`: a coarse pointer and a
short screen side under 600 px). Else `App/IssueAddressRoute.tsx`, which stands around the routed page, opens the full
page (PAN-8033), with `openInDeck` and `withDeckHistoryMode('replace', …)` once the project of the
issue is known. Without a project it opens the drawer over the last surface. While the project list is not read, it
shows "Opening `<ID>`…" instead of the page, from the first render, and after 5 seconds it opens the drawer
(PAN-8168; the four states are in [ISSUE-VIEW.md](ISSUE-VIEW.md)). An address that also has `?issue=` is a page with
an open drawer, so `showPageUnderDrawer` in `App.tsx` sets only the page behind it.

**The CSS-in-lazy-factory rule.** A library's own stylesheet imported at
module scope (`import '@excalidraw/excalidraw/index.css'`) ships in the
*entry* CSS even when the component using it is `lazy()` — Vite has no way to
know the two are only ever used together. The fix is importing the
stylesheet inside the `lazy()` factory itself, alongside the JS, via
`Promise.all`: `AutoPresoView.tsx`'s Excalidraw loader is the canonical
example.

**The shell-leak rule.** A component that is itself small and used rarely
can still drag a heavy library into the eager bundle if it imports that
library's binding statically at module scope — `CodexAuthBanner.tsx` and
`ClaudeCodeUpgradeBanner.tsx` both imported `popoutTerminal` from
`./TerminalPanel` (xterm, react-rnd) just to call it once, behind a click,
inside an already-`async` handler. The fix is a dynamic `await import(...)`
at the call site instead of a static import at the top of the file
(`components/plan-usage/planUsageActions.ts` is the existing precedent).
`PlanDialogHost.tsx` declares a lazy `PlanDialog`, and `AnywhereDialogHost.tsx`
a lazy `TailscaleSetupDialog`, for the same reason.

**Vendor code-splitting groups.** `vite.config.ts` exports
`VENDOR_CODE_SPLITTING_GROUPS`, wired into
`build.rolldownOptions.output.codeSplitting.groups`: `vendor-react`
(`react`, `react-dom`, `scheduler`), `vendor-query`
(`@tanstack/react-query`, `@tanstack/query-core`, `zustand`) — the
libraries every eager entry already needs, pulled into their own named
chunks instead of one undifferentiated vendor blob — and `vendor-motion`
(`framer-motion`, `motion-dom`, `motion-utils`), which only God View imports,
so it loads with God View and not at the start. God View's feed uses `m` inside
`LazyMotion` with `domAnimation`, which keeps that file small; importing
`motion` would add the layout and drag code (PAN-7815). A group's `test` regex
matches a module id, which Rolldown resolves the same way for a dynamically
imported module — so a library that is only ever loaded lazily (Monaco,
Excalidraw, xterm, `@pierre/diffs`, Shiki, Mermaid, pdf.js, Chart.js,
ReactFlow, `react-markdown`, `react-rnd`, `@tanstack/react-virtual`, Effect)
must never be added to a group, or it would ship eager again regardless of
where it's imported from.

**Few files (PAN-7369).** After a start the main thread is busy, and a browser asks
for 6 files at a time, so many small files wait one after the other. The groups in
`vite.config.ts` (`output.codeSplitting`) put what `index.html` needs into a few files:
`vendor-react` and `vendor-query`, then `boot-vendor` (every other
library that the entry imports statically) and `boot-app` (the app's own code, which
Rolldown writes into the entry file `index-*.js`). Rolldown's tag `$initial` marks those
modules, so a library that only a lazy page uses cannot get in. `makeCommandDeckGroups()`
puts everything else that `CommandDeck/index.tsx` imports into at most four files, split
by whether Settings and the phone page (`MobileApp`) import it as well, so those two load
nothing extra. Another lazy page that needs one module of the deck loads the whole file
that holds it; the browser keeps that file.

**The report.** `node src/dashboard/frontend/scripts/initialLoadReport.mjs`
reads a built `dist/dashboard/public/index.html`, lists every asset reached
through `<script src>`, `<link rel="modulepreload">` or
`<link rel="stylesheet">`, and prints each one's size (largest first) plus an
`eager assets: <n>  total: <bytes> bytes` line. `--max-bytes <n>` fails the
run (and prints `OVER BUDGET`) once the total exceeds it; `--forbid
<pkg,...>` fails when any eager `.js` asset's sourcemap `sources[]` names
`node_modules/<pkg>/`; `--forbid-css <sel,...>` fails when an eager `.css`
asset's text contains the selector. Use `.monaco-scrollable-element`, not
`.monaco-editor`, as the Monaco CSS marker — `src/index.css` has an
app-owned `.monaco-editor .code-changed-line` rule that stays eager by
design, and would false-positive on the broader selector. `--max-files <n>`
fails when `index.html` names more files, and `--page <name>` (for example
`CommandDeck`) prints the scripts and stylesheets that a lazy page adds, with
their gzip bytes.

**Recovery across a deploy.** A tab left open across a deploy keeps running
its already-loaded bundle; the first time it lazily navigates to a route or
overlay whose chunk hash no longer exists on the server, the fetch fails and
`recovery.tsx` (`vite:preloadError`, a window `error` on a same-origin
script/link, an `unhandledrejection`, or `RootErrorBoundary` for a harder
crash) polls the origin and reloads once — one unavoidable reload on first
lazy navigation after a deploy, not a broken tab. `public/sw.js` has no
fetch handler and caches nothing, and `index.html` is served `no-store`, so
neither can mask or delay that reload.

## Diff compare and ignore-whitespace (PAN-4503)

The diff panel can compare any two refs of a local repository, with no remote
and no PR. Two routes in `src/dashboard/server/routes/diff-compare.ts` serve it,
backed by `src/lib/diffs/compare.ts`:

- `GET /api/diffs/compare?repo=&base=&head=&mode=&file=&ignoreWhitespace=`
  returns `{ repoRoot, mode, base: { ref, sha }, head: { ref, sha }, mergeBase,
  files, diff? }`. `files` is always present; `diff` (the patch) is present only
  when `file=` names one file, the same contract the panel already renders for
  vs-main and all-turns. `mode` is `two-dot` (default: `git diff <base> <head>`,
  every difference) or `three-dot` (`git diff $(git merge-base base head) head`,
  only head's changes since the branches diverged; `mergeBase` is set).
- `GET /api/diffs/refs?repo=` returns `{ repoRoot, head, branches, tags,
  commits }` for the ref picker. It reads only `refs/heads`, `refs/remotes` and
  `refs/tags`, so checkpoint refs under `refs/pan/turn/` never appear.

Failures return 400 with `{ code, error }`: `INVALID_REPO`, `REPO_NOT_ALLOWED`,
`NOT_A_GIT_REPO`, `INVALID_REF`, `UNKNOWN_REF`, `INVALID_MODE`, `NO_MERGE_BASE`.

**Allowed roots.** `repo` must be an absolute path whose realpath is inside a
registered project's `path`, inside that project's workspaces dir, or **exactly
equal** to the cwd of an unarchived conversation. Conversation cwds are
exact-match only, so a conversation started in the home directory does not open
every repository under home. Anything else is `REPO_NOT_ALLOWED`, decided before
any git process starts.

**Refs.** Each ref is shape-checked before any git call (no leading `-`, no `..`,
no whitespace or `:`, at most 256 characters), then resolved with
`git rev-parse --verify --quiet --end-of-options <ref>^{commit}`. Every later git
command receives the resolved SHAs, never the user's string. All git calls are
`execFile` argument arrays.

**Ignore whitespace.** `ignoreWhitespace=1` (or `true`) maps to `git -w` on the
patch and numstat of every diff route: the compare route, the agent turn, full
and vs-main routes, and the conversation full and turn routes. The turn-summary
lists (`GET /api/agents/:id/diffs`, `GET /api/conversations/:name/diffs`) ignore
it. The panel stores the toggle per browser in `overdeck.ui.diff.preferences`.
The helpers live in `src/lib/diffs/diff-output.ts` (`DiffOptions`,
`diffOptionArgs`, `diffOptionsFromSearchParams`).

**URL state.** The Compare view lives in `diffTurnId=compare`, `diffBase`,
`diffHead` and `diffMode` (plus the usual `diffFilePath`). `DiffPanel` shows the
"Compare…" chip only when it gets a `repoPath` prop: `ConversationPanel` passes
the conversation cwd, and the `/popout/diff` route passes its `repo` param. The
panel's pop-out button carries `repo` and the compare keys. `/popout/diff`
renders compare mode at once, without waiting for or requiring `prefix`, and
shows a one-line "Turn list unavailable" notice when the summaries source
failed or is missing; outside compare mode a 4xx from `prefix` shows the
server's `error` text and stops the 5 s poll, while a 5xx or network error
keeps polling (PAN-6704).

**Branch review routes (PAN-6703).** Two more routes in `diff-compare.ts` feed
the branch review page. They use the same origin check and, for `repo`, the
same allowed-roots rule as the compare route, so they need no `ROUTE_SCOPES`
row:

- `GET /api/diffs/review-repos` returns `{ projects: [{ key, name, repos: [{
  name, path }] }] }`: every registered project with its review repositories,
  one per `workspace.repos[]` member of a polyrepo, else the project root named
  `.`. Paths are realpath'd; a path that does not exist is left out
  (`listReviewRepos` in `src/lib/diffs/review-base.ts`).
- `GET /api/diffs/branches?repo=` returns `{ repoRoot, defaultBase: { ref, sha }
  | null, branches, truncated }`. `branches` are the local branches ahead of
  the default base, newest commit first; each has `name`, `sha`, `subject`,
  `date`, `ahead` (capped at 1000, `aheadCapped`), `parent`, `base`,
  `aheadOfBase` and `upstream: { ref, ahead, behind, gone } | null`
  (`listReviewBranches` in `src/lib/diffs/branch-review.ts`). At most 200
  branches are read, with at most 8 git processes at once; `truncated` is set
  when more exist. Failures are the compare route's `INVALID_REPO`,
  `REPO_NOT_ALLOWED` and `NOT_A_GIT_REPO`.

The **default base** is the first candidate name that exists: the configured
PR target (`repo.pr_target ?? workspace.pr_target ?? repo.default_branch ??
workspace.default_branch`, repo-level fields only for a polyrepo member), the
branch `origin/HEAD` points at, `main`, `master`. For each name
`origin/<name>` wins over the local `<name>`, because a pull request targets
the remote branch. The local branch that is the default base itself is never
listed.

A branch's **stack parent** is the nearest other local branch whose tip is one
of the branch's own commits (`git rev-list --topo-order --max-count=1001
<head> ^<default base>`; the lowest index wins, a tie at one sha goes to the
name that sorts first). The local branch that is the default base itself
(`main` for `origin/main`) is never a stack parent, so a branch built on a
local `main` that is ahead of `origin/main` is still reviewed against
`origin/main`, the branch its pull request targets. A stacked branch's `base` is its parent and
`aheadOfBase` counts its commits on top of the parent; otherwise `base` is the
default base and `aheadOfBase` equals `ahead`.

**Branch review page (PAN-6703).** `/review` is a standalone route matched in
`App()` like `/popout/diff`, with no dashboard chrome
(`components/review/BranchReviewPage.tsx`). The URL is the only selection
state: `project`, `repo`, `diffBase`, `diffHead`, `diffMode` and
`diffFilePath`, built only by `branchReviewPath()` in `@overdeck/contracts`.
The page lists each review repo's ready-to-PR branches and mounts
`DiffPanel` with `compareOnly`, which reads the URL as a compare selection
without `diff`/`diffTurnId`, defaults to three-dot, hides the turn strip and
the pop-out button, and calls `onCompareChange` after the compare bar applies.
`pan review-branch` runs the same library functions in-process and opens this
URL.

## Supervisor deployment (PAN-5729)

The supervisor (`src/supervisor/server.ts`, `127.0.0.1:<API port + 1>`) is a
separate process from the dashboard: the `overdeck-supervisor.service` user
unit on Linux, the `ai.overdeck.supervisor` launch agent on a connected Mac,
or a plain process with a pidfile. `pan reload` builds into one of two
generation worktrees under `~/.overdeck/deployments/dashboard/` and rebuilds a
generation in place on a later reload, so no supervisor may run a generation
path directly.

- **Stable path.** `deployments/dashboard/current` is a symlink to the active
  generation (`src/lib/deploy/current-deployment.ts`). `resolveSupervisorBundle()`
  returns `current/dist/supervisor/server.js` whenever the running code is
  itself a deployed generation; a source checkout or npm install keeps its own
  `dist/`. `pan up` and `pan connect` create a missing link before they write
  the unit or plist.
- **Repoint.** `pan reload` points the link at a generation at the same four
  places it repoints the CLI (`promoteGeneration` in
  `src/cli/commands/reload.ts`), and never on a rollback or discard path.
- **Restart.** `redeploySupervisor` (`src/lib/deploy/supervisor-redeploy.ts`)
  runs after the dashboard is confirmed healthy on the new build. It finds the
  manager in `pan up` order, retargets the unit's `ExecStart=` or the plist's
  `ProgramArguments` (only the bundle word changes, so the node binary, `PATH`
  and `OVERDECK_TRUSTED_ORIGINS` the operator installed stay), and restarts:
  `systemctl --user reset-failed` then `restart --no-block`, `launchctl
  kickstart -k` (or bootout and bootstrap for a changed plist), or stop and
  start for a plain process. It then polls the supervisor's `/health`, which
  reports `pid` and `buildCommit`, until a process other than the one that
  answered before the restart names the deployed commit (`restart --no-block`
  returns while the old process may still answer). A failure fails the reload
  without rolling the dashboard back. A plist that does not match the rendered
  form is not restarted, and the error says to run `pan connect`; a
  hand-edited unit is restarted as it is, with a note. A plain process restarts
  with the reload's environment, so an `OVERDECK_TRUSTED_ORIGINS` set only in
  the shell that ran `pan up` is not carried; the systemd and launchd paths
  keep the installed value. `OVERDECK_SKIP_SUPERVISOR_CYCLE=1` skips the
  restart, since a caller inside the supervisor's process tree would kill itself.
- **Restart markers stay per invocation.** The supervisor watchdog sets
  `OVERDECK_SKIP_SUPERVISOR_CYCLE`, `OVERDECK_RESTART_LOCK_HELD` and
  `OVERDECK_RESTART_INITIATOR` on the `pan restart` it spawns.
  `scrubAgentIdentityFromDashboardEnv` deletes them (and
  `OVERDECK_RESTART_GATE_CLAIMED`) from the dashboard's spawn env, and the
  composer `/pan reload` deletes them from its child, so a dashboard the
  watchdog restarted cannot make a later reload skip the supervisor or a later
  restart skip the lock and the operator gate.
- **Drift check.** `pan doctor` compares the dashboard's `/api/health`
  `buildCommit` with the supervisor's (`doctor-supervisor-build.ts`).

On Linux, when `spawnDashboardDetached` starts the dashboard in its own
transient systemd unit (PAN-2804), a supervisor restart does not stop it. When
`systemd-run` fails, the dashboard falls back to a detached process in the
invoker's cgroup and warns that restarting that unit can kill it; a dashboard
the supervisor watchdog started that way can stop with the supervisor. macOS
never uses a transient unit: the dashboard is a detached process in its own
process group, outside the launch agent's group. A supervisor that boots
beside a healthy dashboard only starts its health poll.

- **Restart target.** The restart always uses the promoted generation's
  bundle through `current` (`currentSupervisorBundle`), also when `pan reload`
  runs from a source checkout; the checkout's own `dist/` is used only for a
  plain start.
- **Watchdog `pan`.** The supervisor spawns `pan restart --dashboard` from
  `current/dist/cli/index.js` when it runs from a generation
  (`resolveBundledPanInvocation`). The generation it loaded at start can stop
  being the active one (a reload that left the new dashboard unverified, or a
  failed supervisor restart), and the next reload rebuilds that generation in
  place; `current` always names an intact one.
- **Link creation is create-only.** `ensureCurrentDeployment` (`pan up`,
  `pan connect`) creates the link with `symlink()`, which never replaces an
  existing entry, so it cannot undo a promotion a concurrent reload made. Only
  a dangling link is replaced.

### What a start does, in order (PAN-7176)

1. **Before the server listens:** the read model reads every agent's state file and replays the runtime events. Each
   millisecond here delays the first answer. The replay reads 7,500 events instead of 143,000: for the four frequent types in
   `RUNTIME_SEED_LAST_ONLY_TYPES`, only the last event per agent, `activity`, `hookName` and `direction`. These fields decide
   what such an event sets, clears or leaves, so the last one replaces the earlier ones. All other types are read whole,
   because `agent.model_set` and `agent.channel_reply` carry fields forward. The rule must be checked again when a reducer
   case of these four types reads another field.
   The first look for remote agents (`primeRemoteAgentFolders`, PAN-7188) starts beside the start work, and the server
   waits for it before it listens.
2. **Right after listening:** the services in `main.ts`. `listAgentStatesAsync` uses the files that `listAgentStatesSync` has
   parsed before listening, as long as their time and size are the same.
3. **Never delayed, however busy the start is:** `adoptSurvivingVerificationWorkers`, restart recovery, message delivery and
   the Deacon. They rescue running work. A job of this kind may only get cheaper: the search for verification workers reads
   asynchronously, so 1,650 folders do not block the main thread.

There is no general queue for start jobs. Most of them cost 0 to 3 ms, and the first page asks for the expensive ones.

### How the lists of agents learn of a change (PAN-7379)

`~/.overdeck/agents/` holds thousands of folders, nearly all of ended agents, and the lists of agents run many times a minute.
They do not ask the disk about every state file each time.

- **Rule for writers:** write or delete the state file first, then call `noteAgentStateChange(id)`
  (`src/lib/agents/agent-state-changes.ts`). It appends the id to `~/.overdeck/agent-state-changes.log`, so other processes
  see it too. `writeAgentStateJson`, `saveAgentState`, `saveRemoteAgentState` and `removeAgentStateDir` do this. New code
  that writes `state.json` or `remote-state.json` goes through them.
- **What a list asks:** the files with a note, those it never asked about, and those of agents that are not stopped.
  `listAgentStatesAsync` and `listAgentStatesSync` share what they keep. `listActiveRemoteAgentStates` keeps only which
  folders have a remote state file and reads these files each time;
  the agent directory asks it which agents to open one for (`agentsWithRemoteState`, PAN-7423). Readers get the same answer as from a full read, also
  about ended agents.
- **The first look for remote agents** (`src/lib/remote/remote-agent-folders.ts`, PAN-7188) asks every folder for a
  remote state file asynchronously, 16 at a time. The dashboard waits for it in `main.ts` before it creates the server,
  the Deacon in `deacon-main.ts` before Cloister starts. A new long-running process that lists remote agents must call
  `primeRemoteAgentFolders()`. A synchronous list without it, for example in a command of the CLI or while the first
  look runs, looks into every folder itself, so it is complete.
- **After the notes file was replaced**, the list of remote agents keeps what it knows and looks into all folders again
  asynchronously. The dashboard, which replaces the file, lists directly before and after, so it misses no note. The
  Deacon and a peer dashboard see an agent saved in an old folder at that moment when this look is done.
- **The full look** (`agent-state-full-look.ts`) finds what left no note, for example a write by an older installation. It
  goes through 200 folders every 5 s, so a change of an ended agent shows after 5 minutes at the latest. The dashboard and the
  Deacon each run it, because each keeps its own lists. A new process that lists agents for a long time must start it too.
- **Lists run at the same time.** Notes, questions and answers have their place in one order (`clock` in
  `agent-state-read.ts`): an answer never replaces one whose question is newer, so a slow read cannot bring back an old state.
- **Code that starts, stops, resumes or deletes one agent reads that agent's own file** (`getAgentState`), never a list: a list
  can be behind by one full look.

### How conversation rows are shared (PAN-7189)

About 20 parts of the dashboard server ask for the conversation list, many of them on a timer. They share one result
instead of running the list query each time.

- **What to call:** `listConversations()` for all listed rows, `listActiveConversations()` for those whose status is
  `active` (`src/lib/overdeck/conversations.ts`). For a single column, take it from these rows: a second query scans the whole
  table again and costs more.
- **How long a result is kept:** until any process writes to `conversations` or `conversation_files`. Six triggers put a new
  random token in the table `conversation_rows_token`, and each call compares it first
  (`src/lib/overdeck/conversation-shared-rows.ts`). Without that table, every call runs the query.
- **New write statements need nothing.** The triggers see them, also from the CLI, a worker thread or raw SQL. An update drops
  the kept rows even when it stores equal values, so a writer that often does that should skip it, as `updateConversationCost`
  does.
- **Code that drops and recreates one of the two tables must call `ensureConversationRowsToken` afterwards.** The triggers go
  with the table, and without them the old rows would be served for ever.
- **Rows are frozen.** An assignment to one throws a `TypeError`; copy the row first. The array is the caller's own.
- **The shared rows depend on those two tables only.** Agent, planning and specialist rows also need session files, so the
  shared query leaves them out.

`npx tsx scripts/measure-conversation-reads.ts` shows the difference on a temporary database. It stands for 30 s on a quiet
server: 40 reads over 5,500 rows, with other commits in between and one conversation write. Five runs on 2026-12-27:

| | 40 reads together | Each |
| --- | --- | --- |
| Before: the query for each caller | 135–204 ms | 3.4–5.1 ms |
| After: shared rows | 12–17 ms | 0.3–0.4 ms |

The script exits 1 when the shared reads take 20 ms or more.

### Supervisor watchdog restart policy (PAN-5974)

The watchdog (`src/supervisor/watchdog.ts`) polls `/api/health` every 10 s
and tells a dead dashboard from a starved one.

- **Hard failures** (connection refused or reset, a non-OK status) restart
  after `failThreshold` (3) in one failure streak. Timeouts between them do
  not reset the count (PAN-5987), so a server that alternates refused and
  timed-out probes restarts at its third refusal. Before the first healthy answer, the
  boot grace (`OVERDECK_SUPERVISOR_BOOT_GRACE_MS`, 5 min) defers them. CPU
  pressure never holds them.
- **A verified foreign dashboard** (a health answer whose `repoRoot` or `mode`
  is not the primary's) is the exception: the first mismatch evicts the port
  holder and restarts the primary at once, with no failure count and no boot
  grace.
- **Timeouts** restart only after `busyFailThreshold` (12) failures in a row,
  and two more holds apply when the failure that reaches it is a timeout.
  First, no timeout restart happens within the boot grace after the supervisor
  starts or after it spawned a successor; the successor's grace counts from
  the spawn, not from when `pan restart` finished its own health wait. A first healthy
  answer does not end this hold, because the successor's boot work starts
  after it. Second, while host CPU is saturated (`assessCpuPressure`, the same
  `resources.governor_cpu_psi_hold_avg60` threshold the lane warning uses), the
  watchdog logs the dashboard as starved and waits until the timeout streak
  has lasted `OVERDECK_SUPERVISOR_STARVED_MAX_MS` (15 min). A pressure reading
  that fails counts as not saturated.
- **Timeout restarts back off (PAN-3522).** The first successor after a
  timeout restart gets the 5 min grace. Each further timeout restart without
  sustained health doubles it (10, 20, 40 min) up to
  `OVERDECK_SUPERVISOR_BACKOFF_CAP_MS` (60 min), and the watchdog logs a
  `NEEDS YOU` line when a restart reaches the cap. Without this, a successor
  that never answered was restarted every grace window forever: the restart
  cap (`maxRestarts` within `windowMs`) never trips, because `windowMs` is as
  long as the grace. Only 5 min of uninterrupted healthy answers reset the
  backoff, because a fresh server can answer once before its boot work starts.
  The backoff holds only timeouts: a refused or non-OK probe still restarts
  as described above.
- **A restart that replaced the server resets the failure streak**, also
  when `pan restart` then fails its own health wait, because that path leaves
  the new server running. The watchdog lists the PIDs listening on the port
  (`pidsOnPort`) before the spawn and again after `pan restart` exits
  (PAN-5987). When the same PIDs still hold the port and no new one does,
  `pan restart` exited before it replaced the hung server: that server keeps
  its streak and gets no new grace, so the next timeout retries and the
  restart cap (`maxRestarts` within `windowMs`) gives up after three tries.
  An empty or failed lookup proves nothing, so it keeps the grace. A spawn
  that never started a child keeps the streak and the grace as they were.
- **A healthy answer** clears the streak, the restart attempts and a previous
  give-up, so a later crash is recovered again.

## Dashboard copies (PAN-7119)

`npx @overdeck/core` runs the dashboard from `~/.npm/_npx/<hash>/`. A later npx run, an
`npm install -g` or an in-place update of the `pan connect` runtime replaces those files, and
the running server can no longer load its content-hashed lazy chunks: every first-time
`import()` fails with `ERR_MODULE_NOT_FOUND`. So the dashboard runs from a copy Overdeck owns.

- **Which roots are copied (D-1, D-2).** `installKindOf` (`src/lib/deploy/dashboard-copy.ts`)
  names a package root `npx` (an `_npx` path segment), `runtime` (`<home>/runtime`) or
  `npm-global` (`<prefix>/lib/node_modules/@overdeck/core`). A source checkout, a `pan reload`
  generation, a copy, the desktop app and pnpm, yarn, bun or project-local installs are `null`
  and start in place.
- **The copy.** `ensureDashboardCopy` builds `<home>/dashboard-copies/<version>-<fingerprint>/`
  (fingerprint: the first 12 hex characters of SHA-256 over `package.json`,
  `dist/cli/index.js`, `dist/dashboard/server.js` and the origin, the install kind plus the real
  source root, so an npx and a global install of one version get separate copies and each
  record routes updates to its own install). npx and runtime copies take the whole
  `node_modules` folder; a global copy takes the package folder. Files are hard links; when
  the first link fails (another filesystem, a root-owned install) they are `COPYFILE_FICLONE`
  copies after a check for twice the size in free space. It is built under `.tmp-<pid>-<hex>`,
  checked (fingerprint unchanged, bootable), given `copy.json`, then renamed into place. An
  existing copy is never rewritten, because a changed mtime would mark its server incoherent.
- **Re-run from the copy (D-3, D-4).** `runEarlyCliSteps` (`src/cli/cli-preflight.ts`) sends
  `serve` (and bare `npx @overdeck/core`), `up`, `restart` (dashboard scopes), `connect` and
  `join` to `runFromDashboardCopy` (`src/cli/dashboard-copy-reexec.ts`), which makes the copy
  and runs `node <copy root>/dist/cli/index.js <same args>`. Everything derived from
  `packageRoot` then points into the copy. `connect` under npx is skipped; its second run, from
  the runtime, is copied. A failed copy prints one warning and runs in place (D-8).
- **Another version is left alone (D-11).** Before copying, `up` and `serve` read `/api/health`
  (which now reports `version`); a primary dashboard of another version gets one stderr line
  with the npx restart command and exit 0. Only `restart`, `connect`, `down`, `shutdown` and an
  operator-started update change the running version.
- **Stable identity (D-5).** A dashboard run from a copy has `repoRoot` = the real path of
  `OVERDECK_HOME`, whatever its version (`dashboardCopyWorkingDirectory`, used by
  `resolvePrimaryDashboardIdentity`, `resolveSupervisorPrimaryRepoRoot` and `serve`). The
  supervisor's watchdog evicts a dashboard whose identity differs from its own
  (`ForeignDashboardIdentityError`), so a version in the identity would undo every update.
  `pan connect` therefore also compares the running `buildCommit` to replace an older copy.
- **The supervisor moves first (D-6).** `moveSupervisorToCopy`
  (`src/lib/deploy/copy-supervisor.ts`) retargets a supervisor of another build at the copy's
  `dist/supervisor/server.js`, with `OVERDECK_HOME` as the unit's `WorkingDirectory=` or the
  plist's working directory, through `redeploySupervisor`. `pan restart` calls it after the
  approval gate and the lock and before the old dashboard stops; `pan up` after the supervisor
  starts. The other order fails: an old supervisor treats the new dashboard as foreign and
  stops it. A failed move warns and the restart goes on. A systemd unit is moved only from the
  canonical home (`supervisorUnitAllowed`), and a launch agent only when its plist's
  `OVERDECK_HOME` is this process's home (`supervisorAgentHome`); another home's supervisor is
  left alone.
- **Updates (D-12).** `updateRuntimeHome` and `updatedPackageRoot`: an npx or runtime copy
  updates into the connect runtime, a global copy updates its global install. The sync after
  the install and the restart after it run the updated CLI (`UpdateManager.installedRoot()`).
- **Keep rules (D-9).** `removeUnusedDashboardCopies`
  (`src/lib/deploy/dashboard-copy-cleanup.ts`), run by `startDashboardCopyService` 60 s after
  boot and every 24 h in the host's primary dashboard that runs from a copy, keeps a copy that
  is this process's own, is under an hour old, appears in any running process's command line
  (`/proc/*/cmdline` on Linux, one `ps` on macOS), or appears in the `pan`/`overdeck` shims, the
  supervisor unit or the launch agent. An unreadable or empty process list, or another platform,
  removes nothing. A copy is renamed to `.trash-*` before it is deleted; `.tmp-*` and `.trash-*`
  folders older than an hour go too. There is no `current` link for copies (D-7): direct paths
  in command lines are what make safe cleanup possible.
- **The error when it happens anyway (D-10).** `deploymentCoherenceLayer`
  (`src/dashboard/server/deployment-coherence-layer.ts`), the first entry of
  `makeRoutesLayer`, rewrites a status-500 answer or a defect on `/api/*` while `/api/health`
  reports the deployment incoherent. The status stays 500, because clients treat 503 as
  "restarting", and the body is `{ "error": <cause and fix>, "code": "dashboard-files-changed",
  "detail": <original text or null> }`. Background fork and start failures store the same text
  through `startFailureMessage` (`src/lib/deploy/deployment-coherence.ts`).
- **Smoke.** `scripts/npx-replace-smoke.mjs`, run by the `npx-replace-linux` CI job, replaces
  the npx folder under a running dashboard with a version whose chunks are renamed.

## CPU weight and the runaway patrol (PAN-4311)

The dashboard runs in its own transient systemd unit started with
`CPUWeight=<resources.dashboard_cpu_weight>` (default 1000; the supervisor
unit uses the same value). That weight enables the `cpu` controller in
`app.slice`, so under contention the dashboard's cgroup gets its weighted
share instead of competing thread by thread with every agent in the Herdr
unit. It fixes scheduler starvation of the event loop. It does not fix the
event-loop p99 the dashboard causes itself with its own blocking work.

The runaway-process patrol (`src/lib/cloister/runaway-process-patrol.ts`)
runs in the dashboard **main** process, not the deacon child, because
`/api/resources` is built there and `isIdle` has runtime data only there.
`main.ts` starts it next to `startResourcesSnapshotService()` and stops it on
the same shutdown path. Every 30 s it reads `/proc` with async
`fs/promises` calls only (no child processes, no `*Sync` reads): one `stat`
per process in the Overdeck cgroups, and `environ`, `cmdline` and `cwd` once
per process identity. Its latest sample feeds `/api/resources`
`hostProcesses` and the load-spike sampler. By default it only reports,
because stopping a process can lose work (see "Runaway processes" in
[PIPELINE-GATES.md](PIPELINE-GATES.md)).

**Resources paid band and Held by issue (PAN-5840).** The Fly read is
`src/dashboard/server/routes/resources/paid-resources.ts`, a 60 s background collector
(`PAID_RESOURCES_INTERVAL_MS`) that `startResourcesSnapshotService()` starts and
`stopResourcesSnapshotService()` stops; the snapshot only reads its cached value, never the
Fly API. It lists only machines named by a local store: `~/.overdeck/fly-machines.json`, an active
`RemoteAgentState`, or a remote workspace YAML. Owner precedence is the remote agent's issue, then
the workspace's issue, then the linked machine's label. With all three stores empty it makes no API
call and `paid` is `null`; a failed read keeps the last machines and records `error`. Prices go
through the single `priceFlyMachine()` seam (PAN-8473): the hour is `priceFlyGuest` for the machine's
size, and its disk price when it is stopped or suspended; this month is `deriveComputeCosts` over the
compute event log, read with `readComputeEventsAsync`. The price table includes
`[remote.fly.pricing]`, and `priceSource` says so. A size without a price row, and the month of a
machine without events, are null and read "not measured". `buildHeldResources`
in `held-by-issue.ts` is pure: it places every non-exited backend pane exactly once (an issue row's
live agents, Conversations, Finished, or terminal panes with no agent), attributes a no-agent pane
to an issue by its `workspaces/feature-<issue>` cwd, and adds stacks, paid machines and remote
agents to issue rows. The snapshot serves it as `held` beside an unchanged `agents[]`.

**Resources viewers (PAN-6438).** The Resources snapshot service builds the full payload only while
someone reads it. `src/dashboard/server/routes/resources/viewer-activity.ts` is a leaf that holds the
time of the last `GET /api/resources` or `POST /api/resources/actions/preview`; the snapshot service
and the disk breakdown collector both import it, so neither imports the other. While a viewer came in
the last 90 s (`RESOURCES_VIEWER_TTL_MS`), the service runs a full build every 3 s
(`RESOURCES_SNAPSHOT_INTERVAL_MS`). Otherwise it runs a light tick every 30 s
(`RESOURCES_IDLE_INTERVAL_MS`): it reads only the host vitals, records one history sample (all metrics
except memory and swap, see below) and feeds the
host-process burst retention, and runs no process census, Herdr shell-pid probe or idle-age read: it
reads agent cost only when a live agent pane exists, for the history's cost-per-hour series (PAN-6484),
with no stacks, held resources, reclaim, forecast, titles or `JSON.stringify`. Startup runs a light tick. A `GET` or action preview that finds the cached snapshot
missing or older than 15 s (`RESOURCES_STALE_AFTER_MS`) awaits one full build (shared with any build in
flight) and then answers; a failed build serves the previous snapshot. Every `GET /api/resources`
caller counts as a viewer. The exception is `GET /api/resources?view=containers`
(PAN-7176), which only a tab from before PAN-8031 still asks: it answers `{ containers }` from the Docker collector's cache and never builds the snapshot.
`loadClosedIssueIds()` in `reclaim.ts` reads IssueDataService's derived-state cache first, then a 60 s
per-issue cache, and sends the rest in one `loadIssueStatesForIssues()` batch, never one
`getDerivedIssueState()` per issue; a full build calls it once, and the disk collector reads closed
state through it too. A `.venv` delete re-checks its issue through `getDerivedIssueState()` just before
`rm` and refuses unless the issue is merged or closed; its preview refuses while the disk collector's
closed-issue answers are older than 10 minutes. `forecast.ts` reads `resource-forecast-peaks.json`
once and keeps it in memory; `saveForecastStore()` updates the copy.

**Host memory in the resource history (PAN-7055).** Memory and swap do not come from the snapshot tick. A
tick records only after its Docker, terminal-backend and cost reads settle, and it reads the health
sampler's accepted snapshot, which keeps old metrics while a state change waits for three samples or a
collection times out. So on a paging host the history could stop or stay flat. `system-health-service.ts` now hands
every host reading to `recordHostMemorySample()` (`routes/resources/history.ts`) as soon as it completes
(`setHostSampleObserver`), with no extra child process. It records `mem` and `swap` (percent) and
`memAvailable` and `swapUsed` (GiB); `memAvailable` buckets also carry `min`, because an average and a
maximum both hide a dip. It uses the same `availableMemoryBytes` as the vitals
strip and the memory governor on every platform (PAN-7076). The open 5-minute bucket is appended
to `resources-history.jsonl` about once a minute and fsynced; the loader keeps the last line of a slot, and a restart
inside a slot continues it. Lines without the new keys still load. An idle tick waits at most 10 s
(`RESOURCES_READ_DEADLINE_MS`) for the agent cost job and for `statfs`, then records the other metrics
without them. A full build for a viewer has no such limit, so CPU, disk, agents and cost can still pause
there; memory and swap do not.

**Resources agent stats (PAN-5843).** On Herdr, an agent row's root pid comes from
`readPaneShellPid` (`pane.process_info`), not a tmux session lookup. `agents-stats.ts` caches
each pane's resolved shell pid, keyed by pane id, and reuses it across polls; a cached pid is
trusted only while its pane's `terminalId` is unchanged (a Herdr restart recreates the pane with
a new terminal) and the pid still appears in the latest process table, else it is probed again.
Cost is looked up by `paneAgentKey(pane)` (`@overdeck/contracts`), never the Herdr pane id — the
pane id and the agent's cost-event id can differ. An agent row's idle time comes from
`displayIdleAgeMs` (`src/lib/agents/liveness.ts`), memoized 15 s per agent key so a resources
poll does not reread the runtime mirror and transcript heartbeat every tick. It reads the same
event-sourced runtime mirror as `idleAgeMs`, but excludes a mirror entry a fresh boot seeded from
the live pane's `stateSince` (`updatedAtSequence` 0) — that is a guess at when the pane entered
its state, not evidence of work activity, and counting it would show every freshly booted Herdr
agent as freshly active regardless of how long it had actually been idle.

## Terminal permission prompts and held messages (PAN-4278)

Claude Code draws a blocking tool-permission prompt in a conversation's pane (`Bash command`,
the command, sometimes a reason such as `Dangerous rm operation …`, then `Do you want to
proceed?` with `1. Yes`, optionally `2. Yes, and always allow …`, and `No`). It fires even
under `--permission-mode bypassPermissions`, and a background subagent's prompt draws in the
main view too, titled `Bash command · from the <type> agent`. The card in the conversation view
is for Claude Code **conversations** only; work, review and test agents keep the "blocked on a
terminal dialog — open its terminal" toast. An agent's prompt is still found, with two or three
options: `detectAwaitingInputFromPane` (`src/lib/agent-input-detection.ts`) asks the same parser
and reports `tool_permission`, which counts as a pending input in Needs you (PAN-7875).

**Two sources, the pane decides.** `src/lib/agents/permission-prompt.ts` parses the prompt from
a plain-text screen (fixtures in `src/lib/agents/__fixtures__/claude-code-2.1.280/`). A
session started with `--name`, as every issue agent is, also draws a border with that name below
the key hints (`────── agent-slk-1 ─`; in a narrow pane no rule precedes the name). The parsers
accept that border only as the last non-blank line, so an answered prompt with output or the
composer below it is still refused (`__fixtures__/claude-code-2.1.358/`, PAN-7875). The
`PermissionRequest` hook (`POST /api/hooks/permission-event`) records, per conversation and per
agent key (`agent_id ?? 'main'`), the tool, an input preview, the subagent's description
(`subagents/agent-<id>.meta.json`) and the request time in an in-memory registry
(`src/lib/overdeck/conversation-permission-registry.ts`); a clearing hook removes only its own
agent's entry. Hooks alone cannot keep it current — a user Deny fires neither `PostToolUse` nor
`Stop` — so the pane is the evidence: an entry whose prompt the pane showed and no longer shows
is dropped on the next read, and a confirmed dashboard answer clears its entry. `conversationPendingPermission` (`src/lib/overdeck/conversation-permission.ts`)
reads the pane through `resolveAgentPaneIo` (Herdr or tmux) and joins the two. A prompt on screen
is `answerable`; so is one taller than the pane that has lost its `───` rule and title off the
top, recognized as **clipped** (PAN-4466) when its question matches `Do you want to …`, its
options and `Esc to cancel` footer are the last thing on screen, and no rule is in view. A
clipped prompt's agent comes from the hook registry (or reads `Unknown agent` when none
matches), and `inputPreview` carries the start of the command — the pane shows only the tail. A
registry entry without a prompt on screen is `answerable: false`. The registry is lost on a
dashboard restart;
the dialog then labels the agent from the prompt's title. `GET /api/conversations/pending-input`
carries `pendingPermission` (and skips the PAN-3113 pane-choice check while one is pending);
`GET /api/conversations/:id` adds `permissionRequest` to `pendingInputKinds`.

**Pane choice menus (PAN-3113, PAN-5681).** Both reads pass the permission read's screen
(`ConversationPermissionRead.paneText`, Herdr or tmux) to `claudeConversationPaneChoice`, which
parses it and reads nothing itself. A `▔` rule bounds a dialog's context, like a `─` rule.
Claude Code's usage-limit menu is recognized by its options ("…limit to reset", "…usage
credits"); `usageLimitOfMenu` takes the "⎿  You've hit your … limit · resets …" line from the
rows just above the dialog, else the time in "continue automatically at …". It carries
`pendingPaneChoice.usageLimit` (`headline`, `resetsAt` as shown) and reports the `usageLimit`
kind instead of `paneChoice`. The conversation list read does no pane read, so the frontend
folds the feed's pane choices into the rows (`withPendingPaneChoices`); the row then shows the
awaiting-input indicator and sorts into Needs you. `PaneChoiceCard` renders the usage-limit
variant with one button per option. `POST /api/conversations/:id/pane-choice` answers through
`resolveAgentPaneIo`, so a Herdr pane is answered with `pane.send_keys`. The exact-label parsers
(folder trust, PAN-4242; Claude Code's account dialog and copy confirmation, PAN-6224) run
whenever the numbered parse finds no menu, including below a stray numbered run in the
transcript. Anchors: the folder-trust dialog matches on its "Yes, I trust this folder" label;
the account dialog on a title starting "This session belongs to another " plus a first row of
exactly "Exit Claude Code"; the copy confirmation on a "Copy this session to …?" / "Continue
this session as …?" title with "Continue" and "Go Back" rows. No automatic Overdeck path
answers the account dialog or the copy confirmation — Change login swaps the machine's login
under every session, and Copy shares the conversation's history with another account.

**Usage-limit hold (PAN-5856).** `services/usage-limit-hold.ts` runs in the primary dashboard
only (started from `main.ts`). Every 30 s it reads each live Claude Code agent and conversation
pane through `resolveAgentPaneIo` (four at a time, with the legacy tmux fallback) and keeps the
sessions whose screen shows the usage-limit menu as an in-memory hold set: reset time (the
transcript's `quotaLimits.resetsAt`, else the menu text parsed at first sight), window, and
resume mode (`auto` for agents, `conv-flywheel` and lanes; `operator` for other
conversations). It does not use agent enrichment, whose pane read is tmux-only on Herdr
(PAN-5685). A resume run answers "Stop and wait for limit to reset" by label through
`answerSessionPaneChoice`, then sends the continue message through `messageAgent` or the
conversation message door, one session at a time behind the memory-pressure wait; a
conversation with a queued scheduled message gets it through `deliverScheduledHeadNow`
instead. Routes: `GET /api/usage-limit-hold` (`UsageLimitHoldSnapshot` from
`@overdeck/contracts`), `POST /api/usage-limit-hold/resume-all` and
`POST /api/usage-limit-hold/stop`. The frontend folds the snapshot into one blocking Needs-you
decision rendered by `UsageLimitHoldCard`, and `heldSubjectKinds` drops a held session's own
pane- or runtime-derived kinds so the menu is not listed twice. `OVERDECK_DISABLE_USAGE_LIMIT_AUTO_RESUME=1`
turns off automatic resumes only; detection, the row and **Resume all now** keep working.

**Broken connections to Claude (PAN-7651).** `services/connection-break.ts` runs in the primary
dashboard only and lets a session go on whose turn ended because the connection broke; the rules
are in [PIPELINE-GATES.md](PIPELINE-GATES.md#a-broken-connection-to-claude-pan-7651). Its
in-memory snapshot (`ConnectionBreakSnapshot`) is the feed `connectionBreaks`, with the route
`GET /api/connection-breaks` for a page without an event stream, such as the phone page `/m`.
`useConnectionBreakFeed` reads it once for the page and publishes it to a store
(`lib/useConnectionBreak.ts`), from which each row reads its own session without a request. All
texts come from `connectionBreakText` and `connectionBreakSentence` in the contracts package.
**Continue** in a row sends one message through the conversation's own message route.

**Usage limits on every harness (PAN-6057).** `services/usage-limit-hold-sources.ts` lists the
live agents and conversations of every harness with a detection kind
(`usageLimitDetectionFor`, `lib/overdeck/conversation-usage-limit.ts`) and finds each one's
limit: `pane-menu` (Claude Code's menu, unchanged), `transcript` (Claude Code without a menu,
Codex `usage_limit_exceeded`, ACP/OpenCode/Grok `prompt_failed` limit text) or `pane-text`
(Kimi Code, `kimi-pane-usage-limit.ts`). Each hold record has a `limitKey` (menu headline,
limit record timestamp or pane line); a resumed key is not held again, and a `transcript` or
`pane-text` entry resumes by sending the continue message with no menu to answer. Reset
precedence (`resolveHoldResetAt`): structured transcript value, then the plan-usage snapshot's
used-up window (`exhaustedResetAt`), then message text, then pane text. With
`usage.auto_continue` (default on) conversations resume automatically too; per-entry
`POST /api/usage-limit-hold/:id/auto-continue` and `POST /api/usage-limit-hold/:id/resume`
cancel or resume one entry. Cancellations, each session's last automatic attempt, resumed keys
and automatic resume times persist in `~/.overdeck/state/usage-limit-hold-state.json` (mode
0600; `usage-limit-hold-store.ts`, which also serves `OVERDECK_USAGE_LIMIT_HOLD_FIXTURE` for
UAT), so a restart or `pan reload` keeps the rails. Every entry, menu entries included, waits
for the operator when first seen more than 30 minutes after its reset or after three automatic
resumes of its session in 24 h; a `message-owed` retry is automatic only while its entry still
is. Settled and snoozed conversations are not scanned, and an ACP failure followed by a newer
`prompt_queued` no longer counts as a limit. A new
hold writes one activity entry (`usage-limit-hit:<session>:<limitKey>`) with a desktop
notification and TTS when `usage.notify` is on.

`services/plan-usage-alerts.ts` subscribes to `plan_usage.changed` and writes one activity entry
per active-account window per reset at `usage.warn_percent` (`plan-usage-near:…`) and when used
up (`plan-usage-out:…`). `services/idle-compaction.ts` (opt-in,
`usage.idle_compaction: before_cache_expiry`) sends `/compact` to an idle Claude Code
conversation of 200k+ tokens whose last turn is 50-60 minutes old;
`POST /api/conversations/:name/compact-and-send` (`routes/conversation-compact-send.ts`) sends
`/compact` and then the operator's message once the compact boundary moves.

**The card (PAN-6014, PAN-6195).** A pending permission is answered inside the conversation's own
view, never in a modal. `ConversationPermissionCard` (`components/chat/`) sits above the composer
in `ConversationPanel`'s conversation mode and reads the shared `['conv-ask-user-question']`
query. `permissionPromptView` (`lib/permissionPromptView.ts`) decides how the prompt is answered:
`terminal` only when the server could not parse it in full — unanswerable, unsigned, clipped (its
rule and title scrolled off the top of the pane), or with zero detail lines (nothing but the
hook's possibly-cut preview) — and `inline` for every other whole, signed, on-screen prompt,
whatever its length, its safety reason, or its box-drawing. An inline card shows `<agent> ·
<tool>`, every row the pane drew (`permission-command`, scrollable, never the hook's possibly cut
preview), Claude Code's safety `reason` verbatim in a warning block directly above the buttons
(`permission-reason`) when the prompt has one, a line quoting what allow-always covers when the
prompt offers it (`permission-always-scope`), and **Allow once**, **Allow always**
(only when offered) and **Deny** — no button auto-focused. The parser also recognises Claude Code
2.1.336's "Claude Code can't be sure it read this command the way the shell will, so it can't
rule out a dangerous removal" as the `reason`, and the server's prompt `signature` now includes
the reason, so a prompt whose warning changed after the card read it is refused
(`prompt-changed`) like any other changed prompt. Every `terminal` prompt shows no answer buttons;
its text names why (not on screen, clipped, or "can only be read in the terminal") and, when the
host can switch views, **Open terminal**. `ConversationPanel` resolves that button in order: its
own `noTerminal` prop (the phone — no button, text says to answer from a computer) → a host
`onOpenTerminal` prop (the Flywheel pane, which switches its own Conversation | Terminal toggle
and focuses `conv-flywheel`'s `XTerminal` — never `onViewModeChange`, which would also enable
`useNeedsTerminalAutoSwitch` there) → `onViewModeChange` (the Stage and the conversation popout,
whose `viewMode` is local state seeded from `?view=`) → a `navigateToDecisionSubject` fallback to
`/conv/<name>?view=terminal`. A hook-only entry (`answerable: false`, no prompt on screen) may be
stale, so its card also offers **Dismiss** (`lib/permissionDismissals.ts`, this browser session
only). An answer posts `POST /api/conversations/:id/permission {signature, choice}`
(`lib/terminalPermissionAnswer.ts`), which re-reads the pane, refuses without sending keys when
the prompt is gone (`prompt-gone`) or differs (`prompt-changed`), then sends **arrow keys to the
chosen row and Enter** — never digits, never Escape — and confirms the prompt left the screen
(`delivery-unconfirmed` otherwise). The card stays in "Confirming…" until the feed stops
reporting that prompt's signature. The PAN-4278 `TerminalPermissionDialog` modal, which popped
over any page with the pane parse and garbled long prompts, is gone.

**How long a prompt has waited (PAN-7057).** A prompt's `since` is the earliest of its tool call in the transcript
and its hook entry. Claude Code writes the call before it asks, so `waitingToolCall`
(`src/lib/agents/permission-prompt-start.ts`) finds the start again after a dashboard restart, which empties the
registry; a prompt with no entry then gets one rebuilt from the transcript. With parallel calls this is the longest
the prompt can have waited. The shared pending-input feed is the one signal: `withApprovalWaits`
(`conversation-approval-waits.ts`) folds it into the conversation list as `permissionRequest` and
`approvalWaitingSince`, so rows, the Agents Directory, lanes, `list_conversations` and `read_conversation` all carry
it, and linked rows take it from the link's cached Needs-You feed. An agent's `approvalWaitingSince` comes from its
enrichment. The label is `permissionWaitLabel` in `@overdeck/contracts`.

**Late approvals (PAN-7057).** `latePermissionAnswerRefusal` (`packages/contracts/src/permission-wait.ts`) refuses to
allow a prompt older than `LATE_PERMISSION_ANSWER_MS` (1 hour, a constant) with 409 `late-approval-unconfirmed`,
`since` and `ageMs`. The caller confirms by sending `confirmedSince` equal to that `since`, so nobody can confirm an
age they were not shown. Denials are never checked. Every route that answers a prompt runs it: the conversation
permission route, both pane-choice routes, the Codex approval route and the agent permission response.
`answerSessionPaneChoice` refuses a permission prompt when its caller passes no `permissionGuard`, because a
two-option prompt also parses as a menu; `pan answer` therefore sends those to the dashboard. In the frontend,
`postPermissionAnswer` (`lib/latePermission.ts`) is the one door that shows the dialog and resends.

| Answer path | Age check | Recorded | Agent told after a long wait |
| --- | --- | --- | --- |
| Dashboard, phone, linked machine, `pan answer`, MCP tools (Claude Code conversation) | Yes | Yes | Yes |
| The same paths, for an agent's prompt | Yes | Yes | No: agents have no hook registry |
| The same paths, for a Codex approval | Yes | Yes | No: Codex runs no Overdeck `PostToolUse` note |
| Keys typed in the terminal (Claude Code conversation) | Not possible | When the call finishes or the turn ends | Yes |
| Keys typed in the terminal (Codex, or an agent) | Not possible | No | No |
| ACP harnesses | Overdeck answers at once by policy, so nothing waits | No | Not needed |

Claude Code documents no timeout for its own prompt, and its hooks stop after 600 seconds, so neither ends a long
wait.

**The note and the record (PAN-7057).** `settlePermissionOnHook` (`conversation-permission-release.ts`) reads what a
hook says about a waiting call. When the call finished after waiting more than an hour, the
`/api/hooks/permission-event` answer carries `note`, and the hook program (`sync-sources/hooks/events/post-tool-use.ts`) prints it as `PostToolUse` or
`PostToolUseFailure` `additionalContext`; Claude Code puts it beside the tool result, and nothing is typed into the
session. The hook prints nothing for `PermissionRequest` or `Stop`, where output could be read as a decision, and
nothing in a bare conversation. The wait excludes the tool's own `duration_ms`. `recordPermissionAnswer`
(`src/lib/permission-answer-record.ts`) writes one `timeline` activity row per answer and never the command.

**Nothing but an answer may press Enter on a prompt.** `paneHasBlockingChoiceMenu` also asks
`parsePermissionPrompt`, because a prompt with a long or wrapped "always allow" row is not a numbered menu to the menu
parser, and the highlighted row is "Yes" (PAN-7057). tmux `sendKeys` looks before it pastes, whatever the text, and types
nothing onto a menu or prompt: a pasted digit can pick a row, and an earlier copy of the message on screen makes the
paste look verified. It looks again before Enter and before resending it. Keyed delivery and the PTY supervisor tier
check first for the same reason, and a plan action is refused while a permission prompt is on screen, because its digit would pick a row.

**Held dialogs.** A question or plan answer is keystrokes, and Enter would land on a permission
menu, so `usePendingInputDialogs` keeps a subject's question and plan dialogs closed while its
permission prompt is up: a conversation with a `pendingPermission` (not dismissed), or an agent
with a pane-detected `tool_permission`. Other subjects' dialogs still open.

**Terminal focus.** A terminal opened for the operator (a Needs-you row, a notification, the
card's Open terminal) takes keyboard focus: `lib/terminalFocusRequest.ts` holds a one-shot
request that the `XTerminal` with that `focusKey` consumes at once when it is already live, or
on its first snapshot. A request expires after 10 seconds, so a later reconnect cannot take focus.
On the Flywheel pane, the card's own Open terminal (PAN-6195) requests focus with the
conversation's name (`conv-flywheel`), the same `focusKey` its `XTerminal` is given, so clicking
it both switches the pane's toggle and focuses the terminal.

**Needs you and notifications.** A pending permission is a blocking `permissionRequest` row in
Needs you, described `<agent> · <tool> · click to answer` when answerable or `<agent> · <tool> ·
answer in the terminal` when not (PAN-4466), and showing the start of the command and `waiting
<relative time>`; rows sort oldest first. A conversation row with no issue ref falls back to the
conversation's title instead of its raw name. Clicking a permission row opens the subject's
conversation view in one click (PAN-6014, `openPendingInputSubject` in `lib/navigateToDecision.ts`):
`/conv/<name>` for an `inline` prompt, where the card answers it, and `/conv/<name>?view=terminal`
for a `terminal` one. An agent's prompt is never parsed (only `pendingQuestionReason:
'tool_permission'` reaches the dashboard), so its row opens `/issues/<id>?tab=terminal&agent=<id>`,
the issue's per-agent Conversation | Terminal session in terminal mode. A toast or
desktop-notification click on a conversation's prompt navigates the same way. A desktop notification fires when a prompt is first seen and again 5 and 30 minutes after
it started waiting, while it is still pending. Every pending-input toast and desktop notification
is keyed by its subject and closes as soon as its question leaves the live feed, including a
permission prompt's 5- and 30-minute reminders (PAN-5604). Opening an `inline` conversation
permission this way (toast Answer, Needs-you click) also records a one-shot
`conversationViewRequest` (`lib/conversationViewRequest.ts`, PAN-6195, 10-second TTL): a
`ConversationPanel` for that conversation, in any mode, switches itself back to conversation mode
on first sight of the request — so the card lands even in a pane a prior Open terminal left in
Terminal mode — but never re-fires once consumed or past its TTL.

**Held messages.** The composer route checks for an on-screen prompt **before** switching the
agent selector to main (PAN-4268), because that switch's `Down`/`Enter` would answer the menu.
With a prompt up it pastes nothing and answers 409 `permission-pending`. A registry-only entry
never holds a message: the hook is best-effort, so a lost clearing post must not block every
send. The composer keeps the message as a `held` bubble ("Waiting: the agent needs a permission
answer first", with Cancel, which keeps the text) and resends it once a feed read newer than the hold shows no
on-screen (`answerable`) `pendingPermission` for that conversation, with a fresh `clientMessageId`
and no `retry` flag —
the receipts cache holds the 409 under the old id. A second `permission-pending` holds it again.
A clipped prompt is answerable, so it holds messages exactly like any other on-screen prompt
(PAN-4466). Held bubbles live in memory only: a page reload drops them.

**Not delivered.** When `deliverAgentMessage` returns `ok: false` (for example a Herdr refusal,
or a Herdr client failure before `agent.prompt`), the composer route logs `[conversations]
<name>: not delivered via <path>: <failure>` and answers 502 `not-delivered`; a delivered send
logs `delivered via <path>`. The outbox shows **Not delivered — resend**, and Resend uses a fresh
`clientMessageId`. The eaten-message watcher counts a redelivery only when it returned `ok: true`.
One silent path remains by design: Herdr reports `agent_prompt_stalled`/`timeout` on an
`agent.prompt` wait as delivered, because it types the text and Enter before it watches, and
its contract says never to re-send. The frontend's 4-minute "Not found in transcript" timer is
the only cover for that case.

## Scheduled messages: send when limits reset (PAN-4641)

When a Claude Code conversation stops on a usage limit, the operator can queue a message on the
server instead of waiting. The server holds it and sends it about a minute after the limit
resets. Only Claude Code conversations support this; other harnesses, agents and vault browse
copies are refused.

**Reset time.** `providerErrorFromTranscriptTail` (`src/lib/overdeck/conversation-provider-error.ts`)
sets `usageLimit` on an API-error record whose `error` is `rate_limit` or whose `apiErrorStatus`
is 429. The reset time comes from, in order: `quotaLimits.resetsAt` (unix **seconds**, with
`quotaLimits.rateLimitType` such as `five_hour` or `seven_day` as the window); the
`resets 9am (America/New_York)` / `resets Oct 1, 3pm (…)` message text, parsed by
`parseLimitResetText` (`limit-reset-text.ts`); otherwise unknown (a proxied 429).
`readConversationUsageLimit` (`conversation-usage-limit.ts`) answers `limited` while the last
main-chain turn is such a record and its reset is in the future or unknown.

**Store.** The overdeck.db table `conversation_scheduled_messages` is read and written only by
the door `src/lib/overdeck/conversation-scheduled-messages.ts`. A row's `not_before` is the
reset plus a 60 s grace, `now + 15 min` when the reset is unknown, or `now` when no limit is
active. A conversation holds at most 20 undelivered rows; text is limited to 50 000 characters,
and `/pan` commands are refused.

**Status machine.** `pending → sending → sent → delivered`. The tick
(`tickScheduledMessages`, `src/lib/overdeck/scheduled-message-delivery.ts`) runs every 60 s and
acts on each conversation's **head row** only (lowest id not delivered), so messages send in
queue order and a `failed` or `unknown` head blocks the rows behind it until the operator
dismisses it.

- A due `pending` head whose conversation is still limited with a known future reset is re-armed
  to that reset without counting an attempt.
- Otherwise the row is claimed atomically (`pending → sending`). An ended conversation, or one
  whose harness process is gone, is resumed first through `handleConversationResume`.
  `conversationStarts` (`src/lib/overdeck/keyed-turns.ts`) lets one resume or restart of a terminal
  session run at a time, so a second one waits and then finds the process alive (PAN-8376). A failed
  resume puts the row back to `pending` for the next tick and counts an attempt. A blocking
  choice menu in the pane defers the row; the pane is read through `resolveAgentPaneIo`, so the
  check works on Herdr and tmux. A throw inside the claimed section never leaves the row in
  `sending`: before the paste it returns to `pending`, after it the row becomes `unknown`.
- The delivery door `handleConversationMessage` is called directly (not through the HTTP
  receipt cache). 2xx → `sent`; 409 → back to `pending`; other 4xx → `failed`. A 5xx that certainly
  typed nothing (`knownNotTyped` in `src/lib/overdeck/door-answer.ts`: `deliveryUnknown: false` without
  `mayHaveTyped: true`, e.g. a dialog refused the paste) returns to `pending` and counts an attempt; any
  other 5xx, a text that was pasted and not submitted, or a thrown error → `unknown`. An
  `unknown` row is never pasted again automatically.
- A `sent` row's outcome is read from the transcript: a newer assistant reply → `delivered`; a
  newer usage-limit error → re-armed to the new reset with `attempts + 1`; no newer assistant
  record within the 10-minute outcome window → `delivered` with `last_error: no transcript
  confirmation`. A re-arm past `MAX_SCHEDULED_ATTEMPTS` (24) marks the row `failed`.
- Delivered rows are pruned after seven days. Each paste emits an `info` activity entry linked to
  `/conv/<id>`; each re-arm, failure and unknown outcome emits a `warn` entry.

**Patrol.** `src/dashboard/server/services/scheduled-message-patrol.ts` hosts the tick in the
dashboard process, because the delivery and resume doors live there (the Deacon runs in a
forked child). At start it marks rows a crash left in `sending` as `unknown`, then runs one tick
and ticks every 60 s. It does not start on a peer dashboard or with
`OVERDECK_DISABLE_SCHEDULED_MESSAGES=1`, skips ticks while the Deacon is frozen, and skips a
tick while the previous one is still running. Archived conversations are skipped; their rows
wait until the conversation is unarchived.

**Routes.**

| Route | Answer |
| --- | --- |
| `GET /api/conversations/:name/scheduled-messages` | 200 `{ supported, limit, awaitingStart, messages }` (rows `pending`, `sending`, `failed`, `unknown`); 404 |
| `POST /api/conversations/:name/scheduled-messages` `{ message, forStart? }` | 201 `{ message, limit }`; 404; 422 `{ error, code }` (`empty`, `too-long`, `command-not-schedulable`, `limit-detection-unsupported`, `vault-browse-copy`); 409 `queue-full`, `already-started` |
| `PATCH /api/conversations/:name/scheduled-messages/:id` `{ message }` | 200 `{ message }`; 404; 409 `not-editable` (row not `pending`); 400 |
| `DELETE /api/conversations/:name/scheduled-messages/:id` | 200 `{ removed: true }`; 404; 409 `already-sent` (row `sending` or `sent`) |

**Client.** `useScheduledMessages` (`components/chat/scheduledMessages.ts`) polls the GET every
15 s through one shared poller per conversation, which rests while the tab is hidden. The composer offers **Send: when the limit resets** in
the Send menu and, while the conversation is limited, a notice with a **Send when limits
reset** button. Queued rows render at the end of the timeline as dimmed user bubbles
(`messagesTimeline/ScheduledMessageRow.tsx`) with the expected send time, Edit and Cancel
(Dismiss for a failed or unconfirmed row). From a terminal: `pan tell <conv> --when-limit-resets
"<msg>"` queues a message and `pan conv pending <conv>` lists the queue.

## Messages kept until a conversation can start (PAN-8169)

Every new conversation is stored first and launched second. `POST /api/conversations` writes the row and its
first message in one transaction (`createKeptConversation`, `src/lib/overdeck/kept-start.ts`) and wakes the driver.
When all is ready the launch follows at once. When a tool, the agent, a sign-in or an API key is missing, the
conversation waits and starts by itself as soon as the gap is closed. Lanes call `startConversationRuntime`
themselves and don't take part.

**Store.** A kept message is a row of `conversation_scheduled_messages` with `reset_source = 'start'`. The
scheduled-message patrol leaves these rows alone. The column `conversations.awaiting_start` says where the start is:

| Value | Meaning |
| --- | --- |
| `NULL` | The conversation doesn't wait: it has started, or it was made before PAN-8169. |
| `ask-account` | A message of the first screen, and nobody knows yet which account it goes to (PAN-8316). Ends by itself when somebody is signed in, or with a choice. |
| `change-account` | A person pressed "Use another account". Only a choice ends it, never a sign-in. |
| `waiting` | It waits for something, or for its next try. |
| `failed` | It was tried three times, or nobody can tell whether a message arrived. Only a person starts it again. |
| any other text | The random token of the attempt that launches and delivers now. |

Every write of an attempt has `WHERE awaiting_start = <token>`, so an attempt that a stop or another server replaced
can write and paste nothing.

**The account** (PAN-8316). A first message of the simple view is stored as `ask-account`. The driver asks `decideStartAccount` (`src/lib/overdeck/start-account.ts`) before it checks or installs
anything; without an answer `startWait` has the action `account`. `POST /api/start-account` takes `account` (`claude`,
`chatgpt`, `google`, or `null` for "Use another account") and optionally `conversation`. It refuses first and puts the
row back to the question, so that no start begins meanwhile. Then it writes `models.default_conversation_model` in
`config.yaml` and the chosen account, gives the row the program, the model and the effort, and wakes the driver. So the next messages go to the same account without a question.

The question and the launch must agree on who is signed in. So `checkClaudeLogin` (`src/lib/first-run-checks.ts`) takes
only the yes from Claude Code's credential file. Before a no it asks `claude auth status`, as the launch does, because
Claude Code renews a lapsed token by itself. A ChatGPT sign-in file that nobody can read counts as unclear.

The account can change while the row is live, its value is `ask-account`, `change-account`, `waiting` or `failed`, and no
message is being sent or may have arrived. Otherwise the answer is 409 (`already-started`, `being-sent`). So a
message never reaches two accounts. A check can run while a person changes the account: `beginStartAttempt` claims the
row only when it still has the program that was checked.

**Readiness.** `checkStartReadiness` (`src/lib/overdeck/start-readiness.ts`) looks for the agent's program, the
tools of the first start, the terminal backend, the provider's API key and the sign-in. Only a certain gap holds a
start; an unclear or failed probe launches. A missing agent that Overdeck can install is installed. On a
metered connection, and where automatic installs are off, the person gets the Install button instead.
An OpenAI model needs the ChatGPT sign-in of Codex, also when Claude Code or another agent runs it. The person then
gets the sign-in of Codex, and Overdeck installs Codex first when it is missing.
Two gaps have a line and no button, because nothing in the dashboard closes them (PAN-8248):

- `kimiCode.binaryPath` or `acp.kimi.binaryPath` is set and names no program that can run: "The path to Kimi Code in
  your Overdeck configuration does not work". Overdeck looks nowhere else, so an install would not help.
- An OpenAI model runs on Oh My Pi, whose own ChatGPT sign-in is missing or expired: "Oh My Pi has no ChatGPT sign-in
  that works. Sign in with /login inside Oh My Pi, or use another coding agent for this model". The launch refuses in the
  same case. An OpenAI API key does not change that while somebody is signed in to ChatGPT, because it is billed by use (PAN-8474).

A project can sign Claude Code in by itself, with Bedrock, a gateway token or a key in its Claude settings or with its
`secrets_file`. So `claude auth status` runs in the folder of the conversation with the environment of its launch and the
sign-in variables of those settings (`src/lib/claude-code/sign-in-status.ts`, PAN-8132). While npm installs an agent,
its program counts as missing, because npm puts a placeholder at its place first.

**Signing in without a window (PAN-8317).** The sign-ins of Claude Code, Codex and Antigravity on the first screen, in its
help and in a waiting conversation run in a hidden terminal (`services/setup-sign-in.ts`, name prefix `reauth-hidden-`).
The program opens its own page in the browser, and nothing shows the terminal. The other sign-in buttons (the **Get set
up** card, the settings, Plan usage) open a window as before. There are four ways:

| | A screen, and the person sits at it | No screen, or the person is at another computer |
| --- | --- | --- |
| Claude Code | `browser`: the program opens the page | `paste`: the page shows an address, and the person types in the code from it |
| Codex | `browser` | `code`: the page shows an address and a one-time code |
| Antigravity | `browser` | `paste` |

The right column counts when `isHeadlessAuthHost()` is true or the caller is not trusted as local, because the page sends
the browser back to `localhost`. The fourth way is `window`, the terminal window of the other buttons: a pair of program
and system in `WINDOW_ONLY` always keeps it, and one in `WINDOW_WITHOUT_SCREEN` keeps it in the right column. Both lists
are empty. Only for `browser` may the program open a page on the screen of the server.
[SIGN-IN-PROGRAMS.md](./SIGN-IN-PROGRAMS.md) says what each program prints and asks, and what proved it.

- **State.** The server reads the terminal once a second. A run is `open`, `asks`, `ended`, `failed` or `timed-out` (10
  minutes). It `asks` when two reads in a row hold a line that the server does not know, or after 15 s without an
  address (for `paste`: without the address and the line that wants the code); then "Open the window" shows that same
  terminal. The exit code ends a run. Only the existing check says "signed in": a run that ended well without a sign-in
  counts as `failed` 30 s later. `offline` is a failed lookup of the provider's host. It only adds a line.
- **What leaves the server.** The state, for `code` the address and the one-time code, and for `paste` the address on the
  provider's own host while the program wants the code. The rest of the text of the program is never logged, stored or
  sent. Address and one-time code are not in `startWait` or the page status, whose readers need only
  `read:conversations`: with them somebody could sign Overdeck in to an account of their own.
- **Routes.** `GET` and `POST /api/sign-in/:program` for the help (the operator only), and
  `GET` and `POST /api/conversations/:name/sign-in` (`operate`; both agent fences refuse it). The body is
  `{ do: 'open' | 'again' | 'stop' | 'window' }`, or `{ do: 'code', code }`. `window` needs `admin` and sets the one-time
  cookie of `/ws/terminal`.
- **The code (PAN-8447).** For `paste` a person types in the code from the page, and the program that runs already gets it.
  - *Who.* Only `isPersonCredential`: a browser session, a paired device or a paired phone. Every token, the internal
    token and a linked machine get 403 `person-only`, also when agent isolation is off. A linked conversation shows no
    field: its owner sees the same actor for a person and for an agent.
  - *How.* It has 1 to 2048 visible ASCII characters, so no key such as Escape reaches the terminal (400 `not-a-code`).
    `pasteSecretAsync` gives it to tmux through standard input, and Herdr gets it over its socket. `sendKeys` would write
    it to a file, and `send-keys` would show it in `ps`.
  - *What stays.* `codeSent`: that one was sent. Not the code, its length or a hash. While the program answers, the line
    with the code counts as no question, by its place behind or below the line that wants it.
  - *A wrong one.* An end with an error, a good end without a sign-in, and a second wish for a code all give `failed` with
    `codeSent`. On a second wish Overdeck ends the program too, because a new code needs a new page.
- **Only a click opens a page.** "Continue with …" counts for 10 minutes in the memory of its tab. So the page opens by
  itself once the program is installed, but not after a reload, after a restart or in a second tab. "Open the page again"
  starts the program again, because the address that Claude Code prints is for a code.
- **End.** One run for each program. It ends with Ctrl+C and then the close of its terminal, because Antigravity lives on
  without one. Another account, a stopped or archived conversation and the end of the server end it, and a start of the
  server closes what an earlier process left.

**Driver.** `src/lib/overdeck/kept-start-driver.ts` runs in the dashboard process
(`services/kept-start-service.ts`). It checks a waiting conversation every 5 s, and every 30 s once it has waited
5 minutes for a person. The first delivery joins the kept messages in order with a blank line into one paste of at
most 50 000 characters. A message that starts with `/` is never joined. The rest become ordinary queued messages. A
launch that fails although nothing is missing is tried again after 5 s and 30 s; then the row is `failed`. A cause that
another try cannot change, such as a missing part of Overdeck, makes it `failed` at once (PAN-8476). A message
that arrives in the pause, or while the failing launch still runs, does not shorten the pause; **Try again** does. A peer
dashboard starts only the conversations it created.

The driver checks that the start is still its own, closes the old pane and launches the new one under one file lock,
`pane.lock` in the conversation's state folder. So a start that another process replaced never closes the terminal of
the start that replaced it. The lock counts as abandoned after 75 s, because Herdr can take 60 s to detect the agent.

A queued message after the first one is confirmed by an answer of the agent that is newer than the paste, and the next
one goes out then. `readDeliveryOutcome` (`conversation-usage-limit.ts`) reads Claude Code's transcript from its end,
which also finds a new usage limit, and every other transcript with the parser of the page. Without an answer the message
counts as delivered after 10 minutes.

**Crash rule.** A message is claimed (`pending → sending`) in the moment before the paste. A claimed message is
never sent again before the old session is stopped and its transcript is read (`kept-start-evidence.ts`):

- The transcript has a user row with our text: the message is delivered.
- It has no user row: the message is sent again.
- It has only other user rows, or it can't be read: `failed`, with "Overdeck could not check whether your message
  arrived". Only a person sends it again.

At boot the driver takes over every attempt token that another process left, and settles it by the same rule.

When the message is delivered, the session is gone and no kept message is left, the driver finishes the start and resumes
the session once. The agent is told that Overdeck resumed it (`system`), or that a person did (`operator`) when a person
resumed a stopped start. A message that is left resumes the session by its own delivery. During a shutdown nothing resumes.

**What the pages get.** Each waiting row of `GET /api/conversations` has `startWait`
(`packages/contracts/src/start-wait.ts`): a state, one line, and at most one action for a person (`account`,
`tool`, `sign-in`, `settings`, `retry`). `StartWaitNotice.tsx` renders it.

**Why a start failed (PAN-8476).** `spawn_error` has what Overdeck saw and, after an empty line, what the tool wrote last
in this launch: the last 20 lines, at most 2,000 characters, without secrets and without the path of the home folder.
For Claude Code the first part already has its last five lines, so nothing follows.
`explainStartFailure` (`src/lib/overdeck/start-failure.ts`) makes the line of `startWait` of it: one sentence that says why
and what to do. It is computed from the row, so a restart of Overdeck changes nothing. **Show details** on the card shows
the whole text. To add a known cause, add a row to `CAUSES` there.

- Codex, the ACP agents and Prime Agent run behind a Node program of Overdeck, whose pane can close with it. Their
  launcher sends stderr to `agents/<session>/launch-stderr.log`. Codex's own errors are in `appserver-events.jsonl`.
- Every other tool draws its screen in the pane, so the last lines of the pane count. On Windows the pane of Pi and Kimi
  Code closes with them, so there the details can have only what Overdeck saw.

**Try again** is `POST /api/conversations/:name/resume`. To add a message, `POST` it to
`/api/conversations/:name/scheduled-messages` with `forStart: true`. It answers 409 `already-started` when the start has begun
to send, and the composer then uses the ordinary send. An agent's message to a waiting conversation gets a retryable 409.
The composer sends a `clientMessageId` with it, and the same one again when the answer got lost. An id that the
conversation has stored already adds nothing: the answer is the stored row, also after the start (PAN-8248).

`GET /api/conversations/:name/scheduled-messages` has `firstStartText`: the text of the first kept message as it is now,
also after its delivery, or null when there is none. The browser's copy of a first message
(`src/dashboard/frontend/src/lib/firstMessage.ts`) goes when that text is another one. With null it goes only when the
conversation still waits, or when the copy has the mark `kept`, which says that this server version stored the message.

**A resume keeps no message (PAN-8132).** Herdr starts again beside Overdeck after a restart of the computer. So
`POST /api/conversations/:name/resume` of a conversation that has started before waits up to 60 seconds for the tools,
and then answers 409 with `code: 'setup-needed'`. A missing coding agent answers 409 at once
(`src/lib/overdeck/conversation-resume-setup.ts`).

## Codex sign-in failures (PAN-5633)

A used or revoked Codex refresh token is invisible in `~/.codex/auth.json`: the access token can
still look refreshable. The proof is a failed turn, and Codex records it in the session's rollout
as a `task_complete` that carries `error`, with the structured code in `codex_error_info`
(`unauthorized`, `context_window_exceeded`, ...). A successful `task_complete` has no `error` key.

- **Signal.** `readCodexLastTurn` (`src/lib/conversations/codex-thread-status.ts`) reads the
  rollout's last 128 KiB and walks back to the newest turn event. `task_started` means running;
  `turn_aborted` or a `task_complete` without `error` means done; a `task_complete` with `error`
  is a failure classified as `auth`, `context-window` or `other` (the code first, then the
  message text as a fallback for auth).
- **Live-session scan.** `scanCodexAuthFailures` (`src/lib/codex/auth-failure-scan.ts`) reads the
  newest turn of every live Codex session (active Codex conversations plus running Codex agents,
  capped at 64) and returns the auth failures. One scan serves every caller for 15 s, and
  concurrent callers share the in-flight scan.
- **Healing rule.** `activeCodexAuthFailures` (`src/lib/codex-auth.ts`) keeps only failures at or
  after the mtime of `~/.codex/auth.json`. A `codex login` rewrites that file, and every managed
  `CODEX_HOME` symlinks to it, so one login heals every session. No restart is needed: a running
  app-server re-reads the shared file on its next turn.
- **Continue after a sign-in (PAN-7429).** The messages of the failed turns are already in the Codex
  thread, so Overdeck sends none of them again. `startSignInResumeWatch`
  (`src/lib/overdeck/conversation-sign-in-resume.ts`, primary dashboard only) reads the mtime of
  `auth.json` every 5 s, because `codex login` can run in any terminal. On a new write that holds a
  valid sign-in it wakes the `codexAuth` page status and goes through the active Codex conversations.
  `readCodexSignInRun` (`src/lib/conversations/codex-sign-in-run.ts`) reads the unbroken series of
  newest turns that failed on the sign-in. For each such run the watch asks the conversation's
  app-server host for the op `continue-after-sign-in`, which sends one `turn/start` with `input: []`
  and `turnTrigger: "overdeck_sign_in_resume"`. Codex then answers every waiting message in one turn.
- **When the watch does not continue.** It leaves a run alone when work may have begun, or when it
  failed more than 24 hours ago. "No work" is an allowlist of record types: an unknown record, or a
  turn that starts more than 4 MiB before the end of the rollout, counts as begun work. It waits
  while the Deacon is frozen. Each write of `auth.json` gives one attempt; a continuation that fails
  again is newer than that write, so it waits for the next sign-in.
- **The button.** `POST /api/conversations/:name/resume` with `{ "afterSignIn": true }` runs the same
  door, `resumeAfterSignIn`, for a live session. The person's click is the confirmation, so it also
  continues a turn that may have done work and one older than 24 hours.
- **Refusals.** The host decides, because it sees every caller: it reads the rollout again, checks
  for an active turn and claims the failed turn id in memory. The door answers 409 with
  `nothing-to-continue`, `sign-in-needed`, `turn-active`, `turn-changed`, `already-continued`,
  `work-may-have-begun` or `session-too-old` (a host that started before this op existed), and 503
  `session-unreachable` when the host does not answer, has no thread, or Codex rejects the turn.
- **Timeline.** The continued turn has no user message, so the Codex parser adds the row `Codex
  sign-in works again. Overdeck continued with your unanswered messages.` and counts the turn as
  working from its `task_started`. After the next answer, the `Turn failed` rows of the old sign-in
  become `Sign-in had expired`. An older history page that holds the failure but not the answer keeps
  the original text.
- **Status route.** `GET /api/settings/codex-auth` passes the scan to `checkCodexAuthStatus`, which
  returns `status: 'burned'`, `source: 'native'` and `affectedAgents` (the failing session ids)
  while an active failure exists.
- **Spawn gates.** `assertCodexNativeAuthForSpawn` (`pan start` and every CLI spawn path) refuses a
  new Codex-harness spawn while an active failure exists. The dashboard issue-spawn route
  (`codexSubscriptionSpawnBlock`, `src/lib/codex/subscription-spawn-gate.ts`) refuses only a GPT
  model on a ChatGPT subscription, which signs in through the same credentials; a Claude spawn
  is never refused by a Codex sign-in failure.
- **Banner timing.** `useCodexAuthStatus` polls every 30 s and treats data as stale after 15 s
  (`CODEX_AUTH_REFETCH_MS`, `CODEX_AUTH_STALE_MS`). With the 15 s scan cache, the banner appears
  within about 45 s of a failed turn and names how many Codex sessions are failing.
- **Conversation rows.** The failed turn also sets the row's `providerError` (see the Live view
  section above), the Codex parser ends the turn on `task_complete` so `isWorking` turns false,
  and the timeline shows a `Turn failed` error row with the message.

## Degraded mode (PAN-4279)

When a tab loses touch with its server, the dashboard never blocks the UI. The
last-known pages stay mounted, visible and navigable, and the top bar reports
the outage. `lib/connectionState.ts` is the single source of truth: a Zustand
store that holds the inputs and derives one **connection phase** from them.

| Phase | Meaning | Sentence (`components/ConnectionStatus.tsx`) |
| --- | --- | --- |
| `restarting` | The server announced a planned restart and the stream is not back yet (see "Planned restart notice" below). | "Overdeck server is restarting — showing data from HH:MM", plus the lifecycle issue and reason. |
| `unauthorized` | The session mint returned 401. | "Dashboard session could not be established (HTTP 401) — see docs/DASHBOARD-AUTH.md", with **Retry**. |
| `unreachable` | The server does not answer HTTP. | "Can't reach the Overdeck server — showing data from HH:MM", with **Retry** and **Force Restart**. |
| `delayed` | HTTP answers, but the `/ws/rpc` domain stream is reconnecting or has not bootstrapped. | "Live updates are delayed — reconnecting · showing data from HH:MM", with **Retry**. |
| `live` | HTTP answers and the stream has bootstrapped. | Nothing. After any degraded phase, "Reconnected" shows for 2.5 s. |

Precedence is `restarting` > `unauthorized` > `unreachable` > `delayed` > `live`.

**Planned restart notice (PAN-8411).** A planned restart closes the sockets like a crash does, so the
server tells its pages first.

- **Who sends it.** The command that restarts, not the signal handler: when the handler runs the sockets
  are already closing, and Windows has no SIGTERM handler. The stop door posts
  `POST /api/system/restart-notice` before the first SIGTERM (`lib/dashboard-restart-notice.ts`, at most
  1 s, and an older server or a refused connection only means "go on"). The route emits one
  `dashboard.lifecycle_started` with `emitOnly`, so nothing is stored or replayed, and waits 100 ms.
- **Which stops announce.** `restartDashboard` (`pan reload` and so the deploy after a merge, `pan restart`,
  `pan connect`, Home's update, the Restart button, the supervisor) and the stop of `pan restart --full`.
  `pan down`, `pan shutdown` and `pan up` do not, and a crashed server cannot, so they stay red.
- **Who receives it.** A page that subscribed with `restartNotice: true`. A page from an older build does
  not ask, because it would wait for an end event that the new server never sends, and would hold every
  message.
- **Where it lives.** `EventRouter`, which the browser app, the phone app and the pop-out pages mount,
  starts and ends the notice in the connection store.
- **How it ends.** The first of three: the stream becomes live again after it was down (in the same store
  update, so held messages go out at once); a `dashboard.lifecycle_completed` or `_failed` event; or
  `RESTART_NOTICE_LIMIT_MS` (60 s), after which the page says the server cannot be reached. A restart that
  stops after its announcement therefore leaves the amber line for at most 60 s.

`src/dashboard/frontend/tests/pan-8411-planned-restart.spec.ts` restarts an isolated dashboard after the
notice.

**Shutdown (PAN-8411).** The shutdown handler of `server/main.ts` ends the process, not Effect's `runMain`,
whose own signal listeners would call `process.exit(130)` at the handler's first `await`.
`server/shutdown-exit.ts` holds that rule: `runMain` gets `shutdownTeardown`, which does nothing once the
handler began and is Effect's default teardown otherwise (a failed port bind, a signal before the handler is
registered). The handler logs `[overdeck] shutdown finished in <n> ms` and exits with code 0, and after 4 s
(`SHUTDOWN_LIMIT_MS`) it exits anyway with a warning. The stop door (`lib/platform-lifecycle.ts`) gives the
process 5 s from SIGTERM: it waits for the ports and then for the process, and only then sends SIGKILL. So a
restart now waits for the shutdown, at most those 5 s.

**Where it shows (PAN-7212).** Nothing that comes and goes by itself may move the page, because a click
or a drag at that moment lands in the wrong place. So the state takes the place of the health dot, which
is in the bar at every width: a spinner, a warning sign or a check. Beside it, from 1500 px, stand one or
two words ("Updates delayed", "Restarting…", "Offline", "Session refused", "Reconnected") in a slot whose
room is always kept. From 1280 to 1499 px the bar has no room for that slot beside the breadcrumb, so
the words cover the token rate in the agents button, which says nothing about now while the connection is
gone; it keeps its size. Narrower, the sign stands alone. The sentence is the button's name, its tooltip, a live region, and the first thing in
the health popover, with the actions. There is no toast: it would lie over the message box for ten
seconds. The message box itself says it where the user writes, in the empty space
under the box (`chat/ComposerOutageLine.tsx`) or in place of Home's hint: in a conversation the message
waits and goes out by itself, on Home a send cannot start. `tests/pan-7212-notices-in-place.spec.ts`
stops and starts a server and compares every position.

- **Reachability rule.** A response is *reachable* when its body is JSON with a
  string `status` field, at any HTTP status. `/api/health` answers 503 with
  JSON in its "incoherent" states, and the server is still up then. A network
  error, a 3 s timeout, or a non-JSON body (a proxy's 502/503/504 HTML page) is
  *unreachable*. A 403 `team-route-not-shared` for `/api/version` also counts as
  an answer (PAN-8446): a teammate's credential does not reach that route, so a
  teammate never sees the first-load screen for it, and `/bots` says that they
  have no access. Two sources write reachability: the App's `/api/version`
  poll (2 failed polls mean unreachable, one success means reachable; every 60 s
  while the stream is live, because the stream then proves that the server answers,
  and every 5 s while the stream is down, the server is marked unreachable or the last
  poll failed) and
  EventRouter's `probeServerHealth()` (`GET /api/health`). EventRouter probes on
  every stream retry, staleness strike and bootstrap failure, so a stream
  outage reads `delayed`, never `unreachable`, while HTTP still works.
- **Freshness stamp.** `HH:MM` is `lastLiveAt`: the time of the last successful
  bootstrap or applied domain-event batch. Before any bootstrap it is the
  cached snapshot's timestamp (`loadSnapshotCacheEntry()` in
  `lib/snapshotCache.ts`). The clause is omitted when no time is known.
- **Pending input waits for live data.** Before the first live bootstrap the store holds the
  localStorage snapshot cache, which can carry answered questions, so agent questions and plans
  (`useLivePendingAgentInputs`, gated by `lib/agentPendingInputGate.ts`) raise no toast, desktop
  notification or dialog until a live bootstrap and its post-snapshot replay have applied. During a
  reconnect the gate shows the last settled lists, so open toasts and dialogs stay put until the new
  data has caught up. Conversation pending input comes from a live HTTP poll and is not gated.
- **First-load screen.** `App/BackendConnectionBoundary.tsx` renders the
  first-load screen ("Can't reach the Overdeck server" or "Overdeck server is
  restarting", "The dashboard will load as soon as the server answers.",
  Retry) only when the tab has no snapshot at all (no cache, no bootstrap) and
  the phase is `unreachable` or `restarting`. It is the only full-page outage
  state. With a snapshot, the boundary always renders its children. It keeps
  one duty: when the phase leaves `unreachable`/`restarting`, it requests a
  coalesced refresh through `lib/fullQueryRefresh.ts` (PAN-6720) — a 1 s
  trailing window shared with CommandDeck's reconnect refresh, so a flapping
  recovery refetches every React Query once instead of once per boundary —
  and cancels a refresh still waiting when a new outage starts.
- **Bootstrap.** EventRouter races `getSnapshot` against a 20 s timeout
  (`BOOTSTRAP_TIMEOUT_MS`). A timed-out or failed attempt sets the stream
  down, probes health, and schedules a reconnect on a fresh transport with the
  existing backoff (2 s doubling, 30 s cap, ±20 % jitter). Retries continue
  forever; there is no give-up window. A generation counter makes a superseded
  attempt a no-op, so a late answer never overwrites newer state. The 2 s
  fallback poller runs until the first bootstrap succeeds, and it stands down
  while a backoff reconnect is scheduled.
- **Gap replay (PAN-4559).** The server's `replayEvents` reads with
  `readFromBounded` (`src/dashboard/server/event-store.ts`), a `LIMIT`ed
  statement, and returns at most `REPLAY_MAX_EVENTS` (500) stored rows and
  `REPLAY_MAX_PAYLOAD_BYTES` (1 MiB) of payload. Past either cap it answers
  `{ tooFarBehind: true }` (contract `ReplayEventsResult` in
  `packages/contracts/src/rpc.ts`) and reads no further. On a live gap the
  client then re-bootstraps through `getSnapshot` on the same transport (no
  `resetTransport()`), and a follow-up small replay drains the live events it
  deferred. If the replay right after a fresh snapshot is already too far
  behind, that bootstrap attempt counts as failed and the normal reconnect
  backoff applies. A replay that fails for another reason still only resets
  the coordinator (tracked in PAN-4566).
- **Ping timeout (PAN-5767, PAN-4551).** After 20 s without a frame from the server the
  page gives the socket up and opens a new one. Every stream fails and is
  re-issued on the new socket, the domain stream too; conversations send
  `resume`, so the server sends only the rows the tab is missing. The domain
  stream's first event then starts the settled reconnect below, which bootstraps
  once. The 35 s staleness watchdog stays for a socket that is open while its
  domain stream is silent.
- **Settled reconnect (PAN-6720).** An automatic reconnect re-bootstraps only
  after it has held for `RECONNECT_SETTLE_MS` (2 s) with no new stream
  failure, capped by `RECONNECT_SETTLE_MAX_WAIT_MS` (15 s) under endless
  flapping. Retry, the staleness watchdog and failed-bootstrap reconnects stay
  immediate.
- **Retry.** The banner's and first-load screen's Retry calls
  `requestReconnect()`. EventRouter registers that on mount: it abandons any
  in-flight attempt (even one that will never settle), resets the backoff, and
  reconnects on a fresh transport. The banner's Retry also refetches the
  `backend-health` poll.
- **Write actions.** While the phase is `unreachable` or `restarting`, every
  issue action with a server endpoint (`ISSUE_ACTIONS` entries with
  `endpoint !== null`) is disabled but stays visible, with the reason "Can't
  reach the Overdeck server — available again when it reconnects."
  (`blockedOffline` in `useIssueActions.ts`). `delayed` blocks nothing, because
  HTTP works. Mutations outside the issue-action registry keep failing with
  their own error toasts.
- **Held composer messages.** A prompt submitted while `unreachable` or
  `restarting` is not POSTed. `holdSend` keeps it in the composer outbox, and it
  is sent once, oldest first, when the phase returns to `live`, keeping its
  `clientMessageId`. The conversation draws it as a row of the timeline, in the
  normal user bubble (`lib/heldMessages.ts`, PAN-8450): after every other entry,
  in the order the messages were written, under the id of the bubble it becomes
  (`optimistic-<clientMessageId>`), so it stays where it is when it goes out.
  The same row alone is not enough in a long conversation: from the moment the
  server is back until the transcript has something new, a timeline that is
  pinned to the end keeps the row's place on screen instead of scrolling for the
  "Working…" row (`messagesTimeline/heldHandover.ts`), and a bubble whose
  waiting line took two lines keeps its height.
  Under the text it says "Goes out when Overdeck is back, in a few seconds"
  (`restarting`) or "Goes out when the connection is back" (every other phase but
  `live`, where it reads "Sending…" while it waits its turn). **Cancel** is its
  only button. An issue's message box has no timeline, so `IssueMessageDock`
  draws the same row above the box. A cancelled message is not red; only a
  message that failed is. A `/pan` command is not held: it shows "Can't reach the
  Overdeck server — commands need a live connection" and keeps the draft. Held
  messages live in the in-memory composer store, so a full page reload drops
  them; drafts already persist in localStorage.
- **Asset recovery.** `recovery.tsx`'s "Reconnecting to the dashboard…" modal
  shows only for the `root_error_boundary` trigger, when React itself is down.
  Chunk and asset load failures poll `/` silently, then reload. A failing script
  or stylesheet counts as a dashboard asset only when its URL has the page's own
  origin **and** scheme (`sameOriginResourceUrl`, and `sameOriginResource` in the
  `index.html` boot watchdog). A `blob:` URL inherits the page's origin but is not
  served by the dashboard, so its load failure (for example a script the desktop
  CSP blocks) never triggers a reload (PAN-6182).

Outage surfaces that PAN-4279 removed or folded into the banner: the
`display: none` route wrapper and "Waiting for backend data" page, the
"Connection lost — reconnecting…" pill, both EventRouter "Server unreachable —
Retry" overlays (the 3-minute fallback window and the 6-retry escalation), and
the AppChrome restart, "Backend is unreachable" and "Backend is back up"
banners. Kept on purpose: the `RootErrorBoundary` crash fallback and the reload
circuit-breaker overlay (crashes, not connectivity), `XTerminal.tsx`'s inline
reconnecting status, and region-scoped boundaries (`LoadingBoundary`,
`ProjectMembershipBoundary`, the Flywheel unreachable chip). Browser coverage
is `src/dashboard/frontend/tests/pan-4279-degraded-mode.spec.ts`, which runs on
an isolated dashboard.

## New-build banner (PAN-5236)

A dashboard tab keeps running the frontend bundle it loaded until something
tells it otherwise — a deploy does not push new code into an open tab. This
banner is that something: it tells a tab its own bundle is older than what the
server is now running, and offers a one-click way to catch up.

`lib/buildDrift.ts` compares two commits:

- **Bundle commit** — `vite build` compiles the current `git rev-parse HEAD`
  into the frontend as `__OVERDECK_FRONTEND_BUILD_COMMIT__`
  (`vite.config.ts`'s `resolveFrontendBuildCommit`). It is `null` under
  `vite serve`, because `pan dev` hot-rebuilds only the server, so a dev tab
  would otherwise always look stale.
- **Server commit** — `GET /api/health`'s `buildCommit`, the same field
  `StaleBuildChip` reads. The same answer gives `HttpsAddressBanner` the
  machine's HTTPS address (`secureUrl`), so the page start reads the route
  once. `buildDrift.ts` fetches it itself, once per
  `useConnectionState` stream rising edge (`streamLive` going `false` →
  `true`, on first bootstrap and every reconnect). A failed or timed-out fetch
  (3 s, `fetchServerBuildCommit`) keeps the previous value and is repeated every
  5 s (`BUILD_DRIFT_RETRY_DELAY_MS`) while the stream is live, until one read is
  answered; a reconnect asks at once. An answered read is not repeated on the
  same stream (PAN-8257).

**Drift rule:** both commits are non-null, non-empty strings and they differ
(`isBuildDrift`). Either side `null` — dev server, native phone bundle, or a
server running from source — never shows the banner.

On drift, `useNewBuild` (`components/NewBuildBanner.tsx`) gives "A newer Overdeck is
running. Reload to update.", plus "Unsent drafts are kept." whenever any
`conv-draft:*` localStorage key holds text (`hasSavedDraft()`). Reload calls
`window.location.reload()`; because drafts are already flushed to localStorage
on `pagehide`, nothing new needs saving. Before reloading it writes the
current server commit to `sessionStorage` under
`overdeck.build-drift.reloaded-for` (`markReloadedFor`). After the reload,
`reloadAlreadyTriedFor(serverCommit)` suppresses the banner for that exact
server commit: a server-only rebuild (no new frontend bundle) would otherwise
show the same mismatch forever. A genuinely newer server commit after that
clears the suppression and shows the banner again. Nothing reloads
automatically — there is no timer and no retry loop.

The main app shell says it in the health dot's place (`TopBarHealth` in
`AppHealthHosts.tsx`, PAN-7212): an arrow on the dot, "New version" beside it, and
the sentence with **Reload** first in the popover. A connection problem goes first.
`NewBuildBanner` is mounted where there is no such bar: the web `/m` phone browser shell
(`MobileApp.tsx`, with `safeAreaTop`, in both the list and full-screen views),
the standalone conversation pop-out (`StandaloneRoutes.tsx`) and the pane window
(`StandalonePaneRoute.tsx`). It pushes those pages down once and stays until the reload. The native
phone app (`apps/mobile`) never shows it — its bundle cannot be reloaded to
update, so there is nothing a reload would fix.

This is a different problem from `StaleBuildChip` ("Build behind main" in the
top bar), which compares the *server's* build with `origin/main` to flag
that the running server itself is behind — not whether a given tab's own
bundle matches that server. A tab can show the new-build banner while the
server is perfectly up to date with `origin/main`, and vice versa. Browser
coverage is
`src/dashboard/frontend/tests/pan-5236-new-build-banner.spec.ts`, which runs
on an isolated dashboard.

## Agents page: Live and History (PAN-3920, PAN-4197)

`/agents` opens the **Live view** (`components/Agents/live/`): what is running and progressing,
what needs the operator, and what waits in the pipeline, with nothing finished. Rows fall into
three sections, **Needs you**, **Live** and **Waiting**, each row with one reason (table below).
Rows with nothing nameable to wait on (idle with no blocker, or stopped) are not Waiting: they
fold into a collapsed **Idle** footer (`▸ N idle sessions · History`, the choice kept in
localStorage) that the header does not count. A list pane (at least 360px) and a collapsible
preview pane sit in `react-resizable-panels`, saved in localStorage under the layout id
`agents-live`. The preview is `DirectoryDetail` (header, issue context, live transcript), dated
from the runtime snapshot like the row. A click selects and previews (`?entry=`, replaceState);
**Open** (neutral, shown on hover or selection), Enter or a double-click goes to the live thing:
a conversation's `/conv/<name>`, or the agent's session pane in its project's Command Deck (the
`agent` pane the rail tree opens, then `/command-deck/<project>`); an agent with no registered
project falls back to `/issues/<id>`. The header shows the counts in the glyph vocabulary
(`● 6 live  ◐ 1 need you  ○ 3 waiting`; zero counts dimmed, a nonzero need-you in its tone and
clickable to scroll to the section), the preview toggle, and one **History** link. `?view=history` (and the old `?view=directory`) opens the Agents Directory,
described below as History; any other `view` opens Live. `?show=live` lists only the Live section
and `?show=stuck` only the stuck agents (`stuckRows()` in `live-model.ts`), each with a sentence and a **Show all** link; Work →
Analytics counts the same rows through `useLiveAgentSections()`, so its cards equal the lists they open (PAN-7871). The Grid, Table and Timeline views are
gone: the Grid showed every non-dead strike as running.

**Live scope.** The Live view reads `GET /api/agent-directory?scope=live`
(`buildLiveAgentDirectory`), which has no time window. It answers
`{ generatedAt, windowHours: 0, scope: 'live', entries }` and keeps an entry when:

1. its state is live (`working`, `idle`, `blocked`, `unknown`);
2. it is a native agent with a pause gate (`pause`, below) and its issue has a derived state that
   is not `merged` or `closed` (an agent with no issue is kept). `state.json` keeps a pause after
   its issue finishes, and an old closed issue has no derived state, so such a pause is dropped
   (PAN-5466). Home's paused count (`selectActivePauses`) applies the same rule and also leaves out the post-merge
   `awaiting close-out (verify on main)` pause;
3. it is the newest (by `startedAt`, then id) `work`/`strike` agent of an issue whose derived
   state is `in-review`, `changes-requested` or `ready`.

Every ancestor of a kept entry is re-added, and the sort is the window answer's. In both scopes a
native agent whose id is a conversation's tmux session is that conversation's own pane and is
listed once, as the conversation. The derived
states come from `getSharedIssueService().listDerivedStates()` on the server, so the client never
receives the full history to filter. The answer is memoized 3 s in its own cache; a `scope` other
than `live` answers 400, and `windowHours` is ignored with `scope=live`. The window answer carries
`scope: 'window'`. Every native agent entry whose `state.json` has `paused: true` carries
`pause: { by, reason, since }` in both scopes: `by` is `operator` for `isOperatorPause()`,
`scheduler` for `yieldedByScheduler`, else `machine`; `reason` is `pausedReason`; `since` is
`pausedAt`, else `yieldedAt`.

**Lanes and successors (PAN-4223).** A conversation entry's `parentId` is `conv:<parent name>`
whenever its row has a parent link (`parent_conversation_id`), so gauntlet lanes nest under the
conversation that launched them and handoff/fork successors under their predecessor. A lane entry
carries `lane: { run, key, role, iteration, reportStatus }`; a successor carries `continuesFrom`
(the predecessor's legacy conversation id, linked as `/conv/<id>`). `keepWithAncestors` never
climbs a **succession edge** (a conversation entry with a `parentId` and no `lane`): a live
successor keeps its own row and does not pull its ended predecessor into the live scope, while a
live lane still pulls in its ended launcher. In the Live view a lane with its parent on the page is
a child line of the parent row (a needs-you lane also keeps its own row), and a successor always
keeps its own row with its `continues ←` link. History nests both by `parentId`, capped at two
levels; a deeper row renders at the second level with `flattenedFrom` naming its real parent. A
`pan handoff --fresh` successor (PAN-4565) has no parent link at all — its row has no `parentId`
and no `continuesFrom` — so it renders as a root entry with no `continues ←`.

**Command Deck conversation groups (PAN-4223, PAN-7110).** `conversation-tree.ts` nests every
conversation whose parent link names a row in the rendered list, lanes and successors alike, in
pre-order. A top-level group ranks where its best member would sit in the flat active-then-inactive
order, so an ended predecessor with a live successor ranks with the successor. A row whose parent is
not in the list renders at top level (`orphanOf`).

`conversation-thread.ts` (`layoutThread`, no React) turns one top-level node into flat `ThreadRow`s,
the input of both the desktop list and the phone list. The root and its line of successors are
**members** at one indent; at each member the main line continues with the successor whose successor
subtree holds the best candidate (active first, failed last, then newest), which is the one
**Latest** row. Under each member, on its bar: its lanes (critics one step further under their
builder), other successors as **side branches**, then its **archived line**. Every member can
close; closing hides its bar and every later member, and its summary counts what it hides
(`summaryText`). A closed member still shows the selected conversation's row. A root starts open by
`groupStartsOpen` (PAN-7107: a successor, or a lane that needs you), or when its only children are
archived; later members start open. `useThreadOpenState` keeps the closed names in localStorage
under `commandDeck.groups.collapsed`, a JSON array of conversation names: a name there closes that
member, top-level or not, so names stored before PAN-7110 keep their meaning. Names the viewer
opened against the default, and open archived lines, are session-only.

Rows are rendered by `ConversationThreadRow` (memoized with a shallow comparison over every
`ThreadRow` key) as `role="treeitem"` rows inside the `role="tree"` rows element, whose arrow keys
`VirtualConversationRows` handles over mounted and unmounted rows (`treeKeyTarget`). It handles Page
Down and Page Up too (`pageKeyTarget`, also from a button inside a row): a browser scroll would
unmount the focused row. The text of a
row is `ConversationRowContent`, shared with the phone list; one `ConversationDetailsCard` per list
shows a row's full facts.

**Archived children (PAN-7110).** List rows carry `archivedChildCount`, a correlated count on
`conversations_parent_idx` with the list's name and origin filter, so an archived lane counts under
the conversation that launched it. The children are read only when the viewer opens the line:
`GET /api/conversations/:name/archived-children` (`listArchivedChildren`,
`src/lib/overdeck/conversation-archived-children.ts`, scope `read:conversations`) returns them in the
list row shape, oldest first, or 404 for an unknown name. `useArchivedChildren` runs one query per
open line, keyed by name and count. Linked and vault rows have no archived line.

**Unread mark (PAN-7135).** Only the looking is stored: `conversations.read_at` (epoch ms, null until
news was first seen), `conversations.marked_unread` (the operator's own mark), and one baseline, the
`app_settings` row `conversations.read_baseline_at`, inserted once when a database first opens with this
schema so that everything older counts as read. The read time is the latest of `read_at`, `created_at`
and the baseline. News is derived on each read: the newest finished turn in the transcript
(`newestTurnEndSince`, `src/lib/agents/transcript-turn-end.ts`, which opens no file that was not written
since the read time and afterwards reads only added bytes), a pending AskUserQuestion or plan, and an
approval wait. `src/lib/overdeck/conversation-read-state.ts` holds the one rule; `withCurrentRows`
applies it with the read time of now, so a fresh write wins over an older list snapshot. Lanes, critics,
archived, linked and vault rows are never unread.

`POST /api/conversations/:name/read-state` (scope `approve`; `applyReadAction`,
`conversation-read-actions.ts`) takes one of three actions: `read` (the panel came into view, or **Mark as
read**), `seen` (it left view, or got news while in view) and `unread` (**Mark as unread**). Only a
person reads, so `link-fence.ts` refuses the route for an agent of a linked machine. Only `read`
clears `marked_unread`. The one-write rule: `read_at` moves only when news lies between the read time and
the arrival of the report, and the `UPDATE` repeats that condition, so any number of viewers cause one
write per finished turn. `useConversationReadReports` (`lib/conversationReadReports.ts`) sends the
reports from `ConversationPanel`; the list hides the mark of a conversation in view.

**New answers (PAN-7670).** `conversation_seen_answers` holds the message ids of the answers that were
on screen for a second in a viewed conversation (`useSeenAnswers.ts`). They arrive as `answers` in a
`seen` report; **Mark as read** sends `"all"`, which leaves one row with an empty id. An answer is new when it
came after the latest of `app_settings` `conversations.answers_baseline_at`, the conversation's start and
that row, and its id is not stored (`src/lib/overdeck/conversation-seen-answers.ts`). The list row's
`newAnswerCount` lives in memory (`services/new-answer-counts.ts`): the list answers with what is known and
starts a background round for conversations active in the last 7 days and since their last count, at most 50
in a round and 2 at a time. A `seen` report counts its conversation again.

**Reasons.** `live-model.ts` classifies each row on the client from the entry plus real-time store
facts: the issue's derived state, the agent snapshot's pending inputs, and the runtime snapshot.
The first match wins. "Issue agent" means `kind: 'agent'`, an issue, and role `work` or `strike`.

| # | Condition | Reason | Section | Tone |
| --- | --- | --- | --- | --- |
| 1 | `blocked` | question waiting / permission prompt / plan approval (a conversation's terminal permission prompt, main agent or subagent, is answered from its conversation view: see "Terminal permission prompts and held messages") | Needs you | needs-you |
| 2 | operator pause | paused by you | Needs you | needs-you |
| 3a | the connection to Claude broke (PAN-7651) | what the row says, for example "Connection to Claude broke, goes on by itself" | Waiting; Needs you when Overdeck gave up or it is the operator's conversation | waiting; stuck |
| 3 | issue agent, attention `api-error`, or any entry with `providerError` | API error or usage limit | Needs you | stuck |
| 4 | issue agent, attention `stuck`, `idle` | stuck · idle `<age>` | Needs you | stuck |
| 5 | issue agent, issue `ready` | ready to merge | Needs you | needs-you |
| 6 | `working` | `<tool>` / thinking / working | Live | live |
| 7 | remote and `unknown` | running on Fly | Live | live |
| 8 | scheduler or machine pause | held by Overdeck | Waiting | waiting |
| 9 | issue agent, PR checks red | CI failed | Waiting | stuck |
| 10 | issue agent, issue `changes-requested` | changes requested | Waiting | waiting |
| 11 | issue agent, issue `in-review` | in review | Waiting | waiting |
| 12 | issue agent, PR checks pending | CI running | Waiting | waiting |
| 13 | `idle` | idle — no known blocker | Idle | waiting |
| 14 | otherwise | agent stopped | Idle | waiting |

`deriveIssueState`'s fourth attention value, `work-not-started` (PAN-4399, a
gave-up, refused or stalled post-planning auto-start read from the workspace journal —
see "Work agent not started" in `docs/PIPELINE-GATES.md`), never appears in
this table: it is derived only when there is no live pane at all, so no row
here can carry it. The note of a left-list row (`issueStateNote`) and
the "Start work" card in the Needs-you strip's **Planned, not started** group
(`NeedsYouStrip.tsx`) render it instead.

Needs you sorts oldest wait first. Live sorts by start time so rows never reshuffle under the
pointer as agents write output; Waiting and Idle sort most recent activity first. A subagent
nests under its parent row (at most three lines, then `+N more`, each with its state glyph). A
row's first line is the issue id and title (the role only when it is not `work`); its second
line is the reason, then what it is doing or waiting on, then the age. For a live agent that is
its runtime snapshot's tool name (`currentTool`, bare, no longer `running <tool>`) and, when the
hook reported one, the tool's own description (`currentToolDescription`, e.g. `Bash · Commit
WI-7`) — never the agent's raw pane output; there is no output subscription on this row anymore.
A row's `since` (and its quiet age) is the newest activity across the row and every one of its
subagents, not just its own: an orchestrator with a working subagent is never quiet just because
it made no tool call itself. `quiet <age>` replaces the age in the stuck tone past five silent
minutes — the two never render together. Tones are the `--state-*` tokens in `index.css` (live blue, because
green is for an outcome, needs-you amber, stuck red, waiting warm neutral, done emerald); see the style
guide's "State Tokens". The same tokens tone the History row badge. Two lint checks keep the rules for
what the dashboard shows: `npm run lint:running-color` fails on a new green color for a running state,
and `npm run lint:anywhere-commands` fails on a new command in the texts of Settings → Anywhere.

A conversation entry is keyed in the directory by `conv:<name>`, but its runtime facts
(`agentRuntimeById`) are keyed by its tmux session — `DirectoryEntry.runtimeId` carries that
session id when it differs from `id`, and the Live view looks runtime facts up by
`runtimeId ?? id`. `DirectoryEntry.providerError` (`{ message, at }`) is set on a conversation
whose transcript's last turn ended in a provider error (billing, a usage limit) while the
session otherwise looks idle (`readConversationProviderError`, `src/lib/overdeck/`) — reason 3
above fires on it exactly like an issue agent's `api-error` attention, with the error's own
message and timestamp. Codex conversations set it from the rollout's newest `task_complete.error`
(`readCodexConversationProviderError`, `src/lib/overdeck/codex-provider-error.ts`, PAN-5633). A
Codex `providerError` adds `kind` (`auth` | `context-window` | `other`) and, for `auth`,
`authRecovered` (true once `~/.codex/auth.json` was rewritten after the failure). With
`authRecovered: true` it also carries `signInRun` (`{ messageCount, workMayHaveBegun }`, PAN-7429):
the messages that still wait, read by `readCodexSignInRun` and cached until the rollout changes.
`SignInResumeNotice` shows them above the composer with a **Continue** button. The pop-out window
reads `GET /api/conversations/:id`, which has no `providerError`, so it shows no notice. The `message`
is an operator sentence, followed by `Last error: <message>` in the first and third case:

- `auth`, not recovered: `Codex sign-in failed. Re-authenticate from the Codex banner.`
- `auth`, recovered: `Codex sign-in works again. Open the conversation and press Continue.`
- `context-window`: `The context window is full and compaction failed. Hand this conversation off to a new one.`
- `other`: the error message alone.

When there are no visible rows, the Live view renders one column, never the two-panel layout: the
loading/error status or the empty message (`Nothing is running or waiting. Finished work is in
History.`), followed by the Idle footer when there are idle sessions — no preview pane, so there
is never a second, contradictory "Select an agent…" message alongside it. The preview's own
Agents rail (a conversation's subagent list, `SubagentRail`) starts collapsed there regardless of
what the user left it at on the conversation's own page — see `docs/CONVERSATION-SUBAGENTS.md`.

### History: the Agents Directory

`/agents?view=history` opens the Agents Directory: a tree (location → project → issue, plus one
"Conversations" group per project), a list of the selected node's entries, and a detail pane
with the entry's transcript and issue context. The three panes are `react-resizable-panels`,
saved under the layout id `agents-directory`, and the tree pane collapses. Under the 24h/7d
toggle the tree says `Live agents always show. Finished ones show if active in the last 24 hours.`
(or 7 days), and each node's `live/total` count has the title `<n> live of <m> shown`.

**Derived on read; stores nothing.** `GET /api/agent-directory?windowHours=<1..168>` (default
24) recomputes the entries from `~/.overdeck/agents/*/state.json`, the backend pane inventory,
the conversation list (500 rows, the same enrichment `GET /api/conversations` shares), transcript files and `remote-state.json`
(`src/dashboard/server/services/agent-directory.ts`). Nothing it computes is written, and no
`agent_directory.*` event exists. The server memoizes each window's response for 3 s and shares
one in-flight build between concurrent callers. `windowHours` outside 1–168 answers 400.

Each entry with an issue carries `issueTitle` from the shared issue service's tracker cache
(never a live tracker call; `null` when the cache does not hold the issue). A subagent's `model`
is read from the tail of its own transcript (`src/lib/conversations/transcript-model.ts`,
memoized per file mtime), else its parent's. The row badge adds the issue's derived attention on
top of the entry state: the issue's idle work agent shows `stuck` or `API error` exactly when
`deriveIssueState` reports that attention. The UI never prints `unknown`.

Sources: native agents (every `state.json` except `conv-*` dirs), pane-only agents (panes with an
`agentId` or `issue` token but no `state.json`, i.e. `pan spawn` panes), conversations, the
Claude/Codex subagents of every non-stopped conversation and agent, and external agents (every
`~/.overdeck/agents/ext-*/registration.json`, `src/dashboard/server/services/agent-directory-external.ts`).
An external agent's `parentId` naming a conversation's tmux session nests it under that
conversation, like a worker's. Agents are joined to panes by
`BackendPane.agentId` (see TERMINAL-BACKENDS.md "Pane metadata").

| Entry | `working` / `idle` / `blocked` / `done` / `unknown` | `stopped` |
| --- | --- | --- |
| Agent (native or pane-only) | the pane's state; a remote agent is `unknown` | pane `exited`, or no pane; a remote agent whose `remote-state.json` status is `stopped` or `error` |
| Conversation | `blocked` when input is pending, else `working` when a turn runs, else `idle` | session not alive |
| Subagent | `working` when its transcript changed in the last 120 s and the parent is not stopped; else `done` | — |
| External agent | `working` when the recorded pid is alive with its recorded start time (D21); else `done` when the transcript's last turn is complete; a pid-less registration is `working` while its transcript changed in the last 120 s | dead pid (or none) and an incomplete transcript |

Live entries (not `stopped`/`done`) are always listed; the rest only when their last activity is
inside the window, and a parent is kept whenever one of its children is. The frontend polls every
5 s while the tab is visible and refetches (at most every 2 s) when the pane inventory changes.
Transcripts reuse existing routes: `/api/agents/:id/conversation` (with `?subagentId=` for an
agent's subagent) and the conversation routes. User guide: `reference/agents-directory.mdx`.

**External agents (PAN-3920 Phase C).** An agent another tool launched is recorded, never
inferred, by a write-once `~/.overdeck/agents/ext-<source>-<slug>/registration.json` (flag `wx`)
plus the append-only `sessions.json`, whose `path` makes the agent transcript route serve it
unchanged (the route takes the registration's `cwd` as the workspace and makes no tmux lookup).
The registration holds facts only: who launched it, the external id, harness, model, cwd, issue,
parent, label, pid and the pid's start time (field 22 of `/proc/<pid>/stat`). Liveness (D21) is
`/proc/<pid>/stat` existing with the same start time, `kill(pid, 0)` without `/proc`, and no
subprocess. Two writers share one core (`src/lib/agents/external-register.ts`,
`external-registry.ts`): `pan worker register` / `POST /api/workers/register` (internal-token
auth; the `codex-plugin` source is reserved), and the Codex-plugin adapter
(`services/codex-plugin-importer.ts`), which the primary dashboard starts from `main.ts`. The
adapter scans `~/.claude/plugins/data/codex-openai-codex/state/*/jobs/*.json` every 15 s
(`OVERDECK_CODEX_PLUGIN_DATA` overrides the root), registers each job the first time it sees it
with the parent resolved then (conversation by Claude session, else the agent or conversation
whose `sessions.json` holds that session, else `claude-session:<uuid>`), and links the job's
Codex rollout once its thread id is known. It never writes under `~/.claude/plugins`. Cleanup
keeps `ext-*` directories (`isExternalAgentDirectory`).

File safety (`src/lib/agents/external-paths.ts`): every file another tool names is `realpath`ed
and must be a regular file under its root, checked at registration and again before every read,
because it can be replaced later. Transcripts: `~/.claude/projects`, `$CODEX_HOME/sessions`
(default `~/.codex/sessions`), `~/.overdeck/agents`; the job log: the plugin data root. Reads
open with `O_NONBLOCK` and re-check the descriptor with `fstat`, so a FIFO never pins a libuv
thread. A registration is written to a temp file, fsynced and `link()`ed to `registration.json`,
so the name only appears with complete content; a file that does not parse counts as absent and
is replaced. The transcript link is appended with the async `appendSessionIdToHistoryAsync`.

## Activity feed

The feed renders in the desktop frame's right activity panel and on the **Feed** half of `/activity`. The top bar's History button and the `]` shortcut outside editing toggle the frame panel on every desktop route, including Command Deck, backlog and God View. `DesktopApp` persists open state under `overdeck.ui.sessionFeedSidebarOpen` (a saved `true` or `false` wins at every width; with no saved value, or an unrecognized one, `readSessionFeedSidebarOpen()` in `RightColumn.tsx` starts it closed below 900 px and open at 900 px and wider, PAN-6648; the default is read once at load and never written). `RightColumn` (`components/frame/RightColumn.tsx`) persists width under `overdeck.ui.sessionFeedSidebarWidth`, starting at 320 px and clamping left-edge drag to 240–640 px. Below 900 px it renders a right overlay drawer within the viewport; its overlay or feed close button dismisses it. PAN-6977: `App.tsx` wraps `<main>` and the feed in one `page-host` element, and the feed sizes itself against it with `fitSidePanel` (`components/frame/sidePanelFit.ts`): it shrinks to leave the page at least 480 px (`PAGE_MIN_WIDTH`), and when its own 240 px minimum no longer fits (a page host under 720 px) it opens as the same overlay drawer in a wide window too. With no saved value, `readSessionFeedSidebarOpen()` also starts it closed where it would be an overlay: where the window minus the saved left column width leaves less than 720 px. Feed entry navigation leaves it open. The `/activity` page remains available, and both feed hosts may be open together. As a drawer the feed takes the focus and closes on Escape through the shared hook — see "Focus and Escape (PAN-7073)" under Work dock below.

**Audience (PAN-6732).** Every `activity.entry` row carries `audience`, set where it
is emitted (`EmitActivityOptions.audience` is required, so the typechecker refuses a
producer that does not choose):

| Audience | What it is | Where it shows |
|---|---|---|
| `feed` | The operator must know: needs them, failed for good, a deploy or restart, a lasting resource condition, an access or security change, a tool update | Feed |
| `timeline` | One issue's history; pass `issueId` | The issue's timeline |
| `diagnostic` | Debugging only: phase timings, request logs, retries, housekeeping | Diagnostics |

Diagnostics lists every audience. A row stored without the field reads as `diagnostic`
(`audienceOf`, `packages/contracts/src/activity-feed.ts`). The reducer keeps `feed` and
`timeline` rows in `recentActivity` (50) and `diagnostic` rows in `diagnosticActivity`
(300), so telemetry never evicts news. `activity.entry` is stored for 7 days;
`activity.detailed` is in memory only (PAN-6439), so diagnostics that must survive a
restart stay in `activity.entry`.

**The feed is a projection of stored events.** Stages come from stage facts
(`planning.started`, `issue.statusChanged`, `agent.created` and the server-only
`pipeline.journal`), never from Activity message text.
`services/activity-feed-projection.ts` folds the stored events (7 days) at boot with
`createActivityFeedFold`, keeps the last 24 hours of rows (and, for 7 days, issues that
need the operator, and machine conditions and a red `main` that have not cleared), then applies each new event and broadcasts the changed row as
`activity.feed_row` (`emitOnly`; `row: null` when a row leaves). Nothing it holds is
stored. The client loads `GET /api/activity/feed` at bootstrap, patches
`activityFeedByKey` from the events, and calls `composeFeed` to build the sections,
because groups depend on the time and the selected project:

- **One row per issue**, with the newest stage, one sentence and its time. A repeated
  fact is not news: `agent.created` is re-emitted at every dashboard restart with the same
  `startedAt`, so it neither moves nor re-dates a row. Late checks and verdicts do not
  reopen a merged issue.
- **Needs you** holds open questions, escalations, `feed` rows with `needsYou: true`, and
  a start that gave up. A same-id row with another audience, or any later stage fact,
  clears it. An agent's permission request also leaves at its `agent.stopped`; a request row
  stored after that stop never shows. A failed resume leaves when the agent's next resume reports
  under the same id (`agentResumeFailureId`). A new work agent clears only its own failed resume,
  not its reviewer's (PAN-6848, PAN-6854). Which question is open follows the rule of
  `packages/contracts/src/operator-decision.ts`, the same one `pan ask` and the answer dialog use
  (PAN-7594): an answer, a withdrawal, a later verification or a newer question ends it. A merge
  ends only a question asked after a refused merge and keeps a question about something else.

  **Whose session a hook speaks for (PAN-7478).** An agent waits for an answer when the last hook
  of its session says that its turn ended. A `claude` that the agent starts from its own shell
  inherits `OVERDECK_AGENT_ID`, so its hooks would say that for the agent. The identity of the hook program
  (`sync-sources/hooks/lib/identity.ts`) tells the two apart. Each launcher exports a new
  `OVERDECK_LAUNCH_ID`, and the first session of a launch writes `<launch id> <CLAUDE_PID>` to
  `agents/<id>/harness-owner`. Another live process of the same launch is a child: its hooks send
  no event, write no session and finish no plan. They still record its cost, and its tool calls
  are still refused while `pan shutdown` drains. In any doubt (no `CLAUDE_PID`, another launch id, a
  recorded process that is dead) the session is the agent's own and takes the file over. A turn
  that ends while a subagent of its own still runs (`background_tasks` in the Stop input) counts as
  working. A background shell does not count, because a dev server never ends.
- **Groups**: three or more issues that enter Planning or Planned within 15 minutes are
  one row. So are issues closed in bulk with no merge behind them.
- **System rows** take their family from the id prefix (`dashboard-restart:`,
  `harness-update:`, `memory-governor:`, `cpu-governor:`, `runaway-process:`,
  `disk-alert:`, `cost-alert:`, `mcp-refusal:`). Restarts and tool updates are one row per day. A lasting condition keeps
  one id until it clears, and the clear re-emits that id as `timeline`. The memory and CPU
  governor share one row: its newest report replaces or clears the last one, whatever the id,
  because a Deacon restart forgets the episode.
  The other producers also forget: on the first healthy check after a start they call
  `clearStaleActivity` with the condition's id and the `diagnostic` audience (disk alert,
  disk pressure, supervisor), and the runaway patrol reads the feed's rows once and clears
  each process group that has exited (PAN-6848).

An operation that retries by itself reports only its last failure, through
`emitFinalFailure` (`src/lib/activity-logger.ts`), which also delivers from a CLI process.
`emitActivityEntry` from a CLI process has no event store and drops the row.

**Issue timeline.** `GET /api/issues/:id/activity` returns the issue's stage trail and its
stage facts plus `feed` and `timeline` rows from the event store
(`buildIssueTimeline`), up to 7 days back. A later `feed` or `timeline` row with the same id
replaces the earlier one; a `diagnostic` row does not, so a failed resume stays in the history
after the agent resumes (PAN-6854). An expanded feed row and the issue drawer's
Activity tab read it. The route adds the issue's review routes to `items`: one line per
decision and one per verdict, with ids `review-route:<n>` and `review-route:<n>:outcome`
(PAN-7867). They come from `review_route_decisions` and `review_route_outcomes`, not from
the event store, so they stay longer than 7 days. All other lines end after 7 days. If the
tables cannot be read, the server logs it and sends the other lines.

**The page.** `ActivityPanel` (`components/ActivityPanel.tsx`) has two halves, **Feed**
(the default) and **Diagnostics**, with sub-tabs Activity log, Domain events
(`activity.detailed`) and Speech (`activity.tts`). Both are always available. The choice
persists in `localStorage` key `overdeck.ui.activityStream`; the old values `normal`,
`detailed` and `tts` open the matching sub-tab. Activity log loads stored rows from
`GET /api/activity`, which takes `audience` (one, or several separated by commas),
`issueId`, `q` and `limit` (default 100, at most 1000). A filtered read starts at the newest
rows and goes further back only while too few match. `ActivityFeedTab` and `RightColumn` render the same feed component
(`components/activityFeed/`), which lays out by its own container width: 560 px or less is
the narrow layout, so the 320 px panel and a phone look the same. The feed follows the
selected project (`isRealProjectKey`); system rows show only under All projects. Its
Needs you section keeps the inline decision cards (MCP sign-in, held kickoff, agent
requests) and lists exactly what the top bar counts (`useNeedsYou()`, PAN-7283): see "One list,
one set of rules". A question that this tab closed without an answer is not counted; it is listed
below under **Closed without an answer**, so that it can be found again. The agent-request card (`components/chat/PendingAgentRequestCard.tsx`) also
pins to the top of the owner's `ConversationPanel` (PAN-5541 WI-6).

**Issue titles in notifications (PAN-6118).** The event store stamps the
issue title into `activity.entry` `message` and `activity.tts` `utterance` at
append time (`withActivityIssueTitle`,
`src/dashboard/server/services/cached-issue-title.ts`), from the issue cache
only, in all four append paths (`append`, `appendAsync`, `emitOnly`,
`appendOnce`). The formatter is `@overdeck/contracts` `issue-title.ts`.
Entries stored before PAN-6118 keep their bare ids; the stamp only applies
going forward.

Two row kinds are derived in the client and placed in the feed by time: conversation
lifecycle rows from `GET /api/conversations`, polled every 30 s
(`useConversationFeed.ts`), and gauntlet run cards. Memory observations are not in the
feed; the issue timeline shows them as "Agent status" lines.

**Needs you lists held handoffs (PAN-4596).** The pending-input feed
(`getConversationsPendingInputFeed`, `src/lib/overdeck/conversation-reads.ts`)
also returns every unarchived, non-superseded conversation whose kickoff is
held (`conversations.held_kickoff IS NOT NULL`), whether or not its session is
alive, with `heldKickoff: { since, focus? }`. `useDecisions.ts` maps it to the
non-blocking `heldKickoff` kind, labeled "Held handoff — kickoff not sent". A
held-only row has an **Open conversation** button that navigates to
`/conv/<name>`, where the held handoff view offers Start; it has no Answer
button, because there is no dialog to reopen.

**Needs you lists MCP sign-ins (PAN-4946).** `useDecisions.ts` polls
`GET /api/mcp-oauth/approvals` every 5 s while the server does not push it (`fetchMcpSignInApprovals`,
`src/components/Settings/anywhere/anywhereApi.ts`), but only when
`GET /api/anywhere/status` reports `viewer.kind` of `root-session` or
`internal-token` — a paired device or another machine never requests the
approvals route. Each pending approval becomes a blocking `mcpSignIn`
decision carrying the `McpSignInApproval` record; `DecisionCard` renders it
as `McpSignInCard` (approval code, a level select defaulting to the requested
level, Approve/Deny) instead of the generic Answer button, and
`MobileNeedsYou` shows "Approve on the desktop" for it.

**Conversations show transitions.** A conversation row is dated by a lifecycle fact:
`endedAt` when the conversation ended, otherwise `createdAt`, labelled `ended` or
`started`. It is never dated by transcript activity (`lastActivityAt`), which moves on
every turn and used to pull every busy conversation back to "Just Now" on each poll. The
feed keeps a conversation only when that timestamp is inside a 24 h window
(`FEED_WINDOW_MS`).

**Gauntlet runs are one card.** Lane conversations never render as their own
cards. `groupGauntletRuns` (`gauntletRunEntries.ts`) folds them into one run card
per `(projectKey, gauntletRun)` with a counts line (`6 builders · 6 working`), a
state dot and the latest event. The card's time is the newest lane report,
failed start, end or launch, never transcript activity. A run card shows while any
lane is alive or its latest event is inside the window. The
card opens the launching conversation; its expand control lists the lanes and
fetches `GET /api/lanes?run=<run>` only on expand, once, with no polling, for git
facts and archived lanes.

**Other rules.**

- Singleton runners (`flywheel-orchestrator`, every `sequencer-<projectKey>` and the
  legacy `sequencer-runner`; `isSingletonAgentId` in `@overdeck/contracts`) never render.
- The conversation card's status dot is derived from the row: waiting when the
  session is alive with pending input, active when it is alive and working,
  idle otherwise.
- With a project selected, the feed keeps that project's issue rows, the conversations in
  its resolved conversation set, and run cards with a lane in that set
  (`useProjectScope(selectedProjectKey)`).

The `details` of an `activity.entry` is a string or an object: resource annotations (the
spike sampler and the runaway-process patrol) store
`{ category: 'resources', targetKind, ... }`, which `routes/resources/history.ts` queries
as `$.details.category`, and Diagnostics shows an object as indented JSON (PAN-6483).

## Plan homes that drift (PAN-7324)

A push of planning files that stops leaves its commits on the local branch, and each later push stops there too.
`services/plan-home-drift-service.ts` (primary dashboard only) looks at every registered plan home whose files may be
committed (`decideProjectArtifactCommit`): first 3 minutes after the start, then 10 minutes after each look. The look
(`src/lib/overdeck/plan-home-drift.ts`) reads local refs only, asks no forge, and starts its git through the spawn helper.

- **What counts:** commits that touch `.pan/` and whose change the upstream lacks. More than 20, or an oldest one of more
  than 24 hours, is a drift: the limits above which a verb leaves a conflict to a person. A branch that is only behind, or
  whose unpushed commits hold no planning files, is none. Commits that a combined push sent already do not count.
- **What the operator sees:** one non-blocking Needs-you item per plan home (`planHomeDrift`): what is only saved on this
  computer, since when, why, and what Repair does. The card uses no git terms. Commits and file names are under **Details**.
  So each refusal of a push has a second text for the operator (`plain`). Every push writes or removes both texts in the
  checkout's git directory (`overdeck/plan-push-stopped.json`, `plan-push-stopped.ts`), because most pushes run in a CLI
  process. Nothing decides by them.
- **When Repair is not possible:** the card says why and that nothing was changed. **Let an agent look at it** opens the
  new-conversation dialog with a message; the operator starts it.
- **Routes:** `GET /api/plan-homes/drift` serves the last look. `POST /api/plan-homes/:project/repair` runs
  `pushPlanArtifacts` with `byPerson` (`docs/BACKLOG-SEQUENCING.md`, "When both sides changed"), which then always keeps a backup of the local tip, and looks again. It takes only
  a person's credential; an agent's token, a CLI token and the internal token get 403. The phone shows the item without the button.

The item comes only with the server's list (`GET /api/needs-you`), so no page polls for it. `plan-artifact-commit.ts`
starts the git that only reads or adds objects through the spawn helper. In a trial with a real drift of 189 commits the
repair took 4 s and started 4 programs directly instead of 296.

## Needs-you push (PAN-2354)

The primary dashboard pushes a notification to the operator's phone when an
agent or conversation needs them. The machine sends Web Push itself: the
payload is encrypted to the phone (RFC 8291 `aes128gcm`) and signed with the
machine's own VAPID key, so neither the push service nor overdeck.ai can read
it. ntfy is an optional second provider that gets titles only. Operator docs:
`configuration/push-notifications.mdx`.

**Which turn answers a denied question (PAN-5802).** The AskUserQuestion hook
denies the tool call, so `scanPendingInputs` (`src/lib/agent-enrichment.ts`)
keeps the question pending until an operator turn arrives. An operator turn
is a `user` record with `origin.kind: 'human'`; records with any other
`origin.kind` (`task-notification`, `coordinator`, `peer`) never answer it.
Records without an `origin` object still count unless they are `isMeta`,
`isCompactSummary`, or their text starts with `<task-notification>`,
`<system-reminder>` or `<local-command`. Text pasted into the terminal by
`pan tell` is recorded as `human` and does answer it.

**Which records the scan reads (PAN-6640).** `scanPendingInputs` reads
`tool_use` blocks (AskUserQuestion, ExitPlanMode, EnterPlanMode) only from
`assistant` records and `tool_result` blocks only from `user` records.
Claude Code also writes `api-request-blob` records: timestamp-less copies of
past model requests that repeat old `tool_use` and `tool_result` blocks. The
scan reads the last 512 KB of a transcript, so a blob can be inside that
window while the question it copies, and its answer, are not. Reading the
copy re-showed an answered question dated "now". Every record type other
than `assistant` and `user` is skipped for this reason.

**Questions older than the scan window (PAN-6682).** The window is the last
512 KB of the transcript, aligned to a line start `W`
(`readPendingInputWindow` in `src/lib/pending-input-window.ts`). A
hook-denied AskUserQuestion whose `tool_use` line falls before `W` stays
pending until an operator turn — the same rule as above — but more than
512 KB of non-operator records (task notifications, `api-request-blob`
copies, large attachments) between the denial and `W` used to push it out of
the window and drop it from Needs-You. `carriedAsksBefore`, also in
`pending-input-window.ts`, closes that gap with a second, capped scan over
`[W - 16 MiB, W)` that `scanPendingInputs` merges ahead of the window's own
questions. The carry adds only AskUserQuestions; it never carries
`EnterPlanMode`/`ExitPlanMode` state, which stays scoped to the live window.
A per-transcript memo (`(path, ino, offset)`, 512-entry LRU) makes a rescan
of an unchanged transcript read only the bytes appended since the last
scan; a cold scan (no memo hit, or a different inode) reads at most 16 MiB
before `W`. An operator turn found inside the window resolves everything
before it too, so the scan skips the carry entirely for that turn.

**Detection.** `src/dashboard/server/services/needs-you-push-service.ts` feeds
one dispatcher from five sources:

1. `agent.enrichment_changed` events: agent questions (including `pan ask`
   decisions, whose `toolUseId` starts with `operator-decision:`), plan
   approvals and permission prompts.
2. The conversation pending-input feed (`getConversationsPendingInputFeed`),
   scanned every 5 s, but only while a push target exists (a Web Push
   subscription, a ready ntfy topic, or a phone with a push key while the
   directory is online). With no target nothing is scanned. When the
   terminal backend does not answer the liveness read, the feed returns
   503 `liveness-unknown` instead of an empty list, and the scan observes
   nothing, so no pushed question reads as departed (PAN-5048).
3. The wake path. The AskUserQuestion PreToolUse hook's
   `ask_user_question_blocked` heartbeat (`routes/agents/runtime-events.ts`)
   and a waiting `conversation.permission_changed` event call
   `wakeNeedsYouPush()`. After a 500 ms debounce it scans conversations and
   calls `pollEnrichmentNow()` (agent-enrichment-service), so a Claude Code
   question reaches the phone in about a second.
4. Edge events: `agent.heartbeat_dead`, and `pipeline.journal` entries of type
   `verification.started`, `merge.completed` (finished), `merge.failed`,
   `review.stall-escalated`, `conflict.repair-escalated`,
   `merge.refusal-escalated` and `verification.deferral-escalated` (PAN-5762)
   (failed). A `merge.failed` that an agent or a later try takes care of sends
   nothing (PAN-7580).
   An `agent.heartbeat_dead` for an agent whose stop was recorded before that
   event (`readRecordedAgentStopAt` with `beforeSequence`) sends nothing
   (PAN-5074), so a planning agent ended by finalize never pushes "The agent
   stopped responding."
5. Open questions from Codex's own tool (PAN-8359), read from `agent_questions`
   in the same 5 s scan as source 2. The subject is `question:<id>` and the key
   `auq:<id>`. A row that is being sent still counts as waiting, because
   resuming a conversation can take longer than the grace time.

It runs only when `isPeerDashboardProcess()` is false; a peer would send every
push twice.

**Keys and priming** (`src/lib/push/dispatcher.ts`). Each subject
(`agent:<id>`, `conv:<name>`, `question:<id>`) keeps a set of pending keys: `auq:<toolUseId>`,
`plan:<toolUseId>`, `perm:<signature>` (`perm:pending` without a signature). A
key notifies on its rising edge and is forgotten when it disappears, so the
next prompt notifies again. `auq:` and `plan:` keys are globally unique, so a
key already active under another subject (a conversation seen both as an
enrichment agent and as a feed row) is not sent twice. Items asked more than
60 s before the service started are recorded silently, so a restart never
replays old questions. Edge notifications dedup by tag for 24 h. At most 6
notifications go out per rolling minute; the rest are counted into one
`<N> more items need you` summary.

**Closed trigger list** (`src/lib/push/classify.ts`): question
(`pendingAskUserQuestion`), approval (`pendingProposedPlan`, a permission
prompt), finished and failed (the edge events above). Pane choices, held
kickoffs, rate limits, session-resume gates, `verification.failed` and plain
`agent.stopped` never notify.

**Providers for PAN-2080.** `src/lib/push/types.ts` defines `PushProvider`
(`name`, `hasTargets()`, `send(notification)`) and `NeedsYouNotification`
(`title` for Web Push, `publicTitle` that carries only the kind plus an issue id
or "a conversation", `body`, `url`, `tag`). `webpush-provider.ts` and
`ntfy-provider.ts` implement it; Slack, email and TTS plug in the same way.
Both use a 5 s timeout and one retry after 5 s for network errors, 429 and 5xx.
A Web Push 404/410 deletes the subscription, and a subscription whose paired
device is revoked is deleted before sending.

**Native provider (PAN-4843).** `src/lib/push/native-provider.ts` is the third
provider, `native`, for the Overdeck phone app. For each active `phone` access
token with a `pushKey` it seals the payload with `crypto_box_seal` to that key
and sends a `push` frame to the overdeck.ai directory. It reaches the directory
through a lazy `directory: () => PushDirectoryPort | null` getter
(`currentDirectoryClient`), because `main.ts` starts the push service before
`startAnywhere` has called `setDirectoryClient`: a captured client would stay
`null`. The plaintext is `PhonePushPayload` (`packages/contracts/src/connect.ts`):
`{ v, machine, kind, title, body, url, tag, issueId, ts }` with the full title,
since only the phone can read it. It is trimmed to `PUSH_PLAINTEXT_MAX_BYTES`
(2,256 bytes, which seal to exactly `PUSH_SEALED_MAX_CHARS` base64 characters),
body first and then title, on code-point boundaries. Each phone's send waits up
to 10 s for the `push-result` with its `requestId`: `ok` maps to success,
`no_registration` and `unknown_client` to `skipped`, `rate_limited`,
`delivery_failed`, a timeout or an offline directory to `transient`, and a
payload that cannot fit to `rejected`.

**Files under `<OVERDECK_HOME>/push/`** (directory 0700):

- `vapid.json` (0600): `{ publicKey, privateKey, createdAt }`. Created once with
  temp file plus `link()`, never overwritten: a new key would orphan every
  subscription.
- `subscriptions.json` (0600): at most 20 records `{ id, endpoint, keys, label,
  credentialId, createdAt, lastSuccessAt, lastFailureAt, failureCount }`,
  written atomically through one in-process queue. Endpoints must be `https:`
  on Google, Mozilla, Apple or Microsoft push hosts (SSRF guard).

**Routes** (`routes/push.ts`, admin scope): `GET /api/push/vapid-public-key`,
`GET /api/push/status` (hosts and a masked ntfy topic only), `POST` and
`DELETE /api/push/subscriptions`, `POST /api/push/test`.

**The seam with PAN-2355.** There is exactly one service worker,
`src/dashboard/frontend/public/sw.js`, always registered with
`navigator.serviceWorker.register('/sw.js', { scope: '/' })`. PAN-2355 owns the
manifest, the worker, registration and the `/m` phone shell; PAN-2354 owns the
keys, the subscription store and routes, the send path and the **Turn on
notifications** control. Second-lander rule: whichever issue lands second
extends the existing `sw.js` and manifest, never adds a second worker or script
URL. The payload contract is `{ title, body, url, tag }`, where `url` is a
same-origin path: `/m?subject=<encodeURIComponent(id)>` for questions and
approvals, `/m` for everything else. A click focuses an open window and
navigates it to `url`, else opens one; a cross-origin `url` becomes `/m`.

**The phone's tabs (PAN-7945).** `/m` has the tabs Home, Chats, Projects and Tools
(`components/mobile/mobileNavigation.ts` says which address belongs to which). `/m` without
parameters stays **Needs you**, because notifications and old links use it; Home is `/m?tab=home`,
and an unknown `tab` opens Home. `phoneHistory.ts` marks each history entry with machine, tab and
depth, so the Back button of the page stays in the tab, while the phone's own Back walks the entries
in time order. `phonePlace.ts` puts back scroll and focus from ids only, never from screen text.
`phoneActions.tsx` is the one list of what a project and a chat can open: add a tool there.

**The phone pipeline screen (PAN-4661).** The shell adds the routes
`/m/pipeline` and `/m/pipeline?issue=<id>`; `App.tsx` matches those two paths
exactly, never a `/m/` prefix. The screen reads `selectIssues`,
`derivedIssueStateByIssueId` and `selectAgents` from the store `EventRouter`
fills, and groups with `groupPipelineIssues` in `lib/pipeline-state.ts`,
which the desktop `PipelineView` shares — one definition of "active issue",
one phase order, one sort. It adds no API route and no HTTP request.

**The phone timelapse screen (PAN-6709).** The shell adds `/m/timelapse` (the
project list, reached from **Codebase timelapse** in Projects and Tools),
`/m/timelapse?project=<key>` and `/m/timelapse?workspace=<id>`, each with an
optional `&issue=<ID>` that Back returns to; `workspace` wins over `project`.
`App.tsx` matches `/m/timelapse` and `/m/timelapse/` exactly, like the other
`/m` paths. The issue sheet's **Timelapse** row finds the issue's workspace
through `GET /api/issues/:id/workspace` (`read:state`, `routes/issue-workspace.ts`),
which returns `{ workspace: { id, name, isGitRepository } | null }` from
`getWorkspaceForIssue`: the workspace list route is admin-only, and agent events
carry a directory basename, not the registry id. The screen reads PAN-6669's
`GET /api/projects/:projectKey/timelapse` and
`GET /api/workspace-registry/:id/timelapse` (`read:costs`, which phone tokens
carry) through `useTimelapseData`. `MobileApp` lazy-loads
`components/mobile/timelapse/MobileTimelapseScreen.tsx`, so the player is not in
the `/m` start-up bundle, and the phone app's build maps `@overdeck/timelapse` to
its browser core source (`apps/mobile/vite.config.ts`, `tsconfig.json`). There is
no live mode: `pan.subscribeTimelapseLive` needs admin, so a phone token cannot
open it.

**Pipeline row verbs (PAN-5934, PAN-6067, PAN-8028).** The state of a row is the
word of `issueStateWords`. A badge stands beside it only for a fact about the agent:
AGENT IDLE, WORK STARTING, WORK STOPPED, NO AGENT or PLAN
RELEASED. All other verbs say the state again and are not shown. The desktop
`PipelineView` row verb comes from `agentPhaseVerb` (`lib/pipeline-state.ts`), only in the
Work and Plan lanes; Review and Ship rows have none. It reads
`backendPanesById` through the contracts presence rule (`working`/`blocked` =
running, `idle`/`done`/`unknown` = idle, `exited` = gone), plus the work agent
records (`workAgentByIssue`, with a 5-minute launch grace for `starting`
records), `Issue.planningComplete` and the `released` label. The lane still
comes from the derived state alone; `src/lib/agents/liveness.ts` is
server-only and the frontend never imports it. What a Ship row is comes from
`shipRowStatus` in `lib/pipeline-state.ts` (PAN-6349), for a row
`getPipelineIssuePhase` actually places in `ship`: post-merge limbo
membership → merged, derived `ready` → ready to merge, derived
`closed` → closed, anything else → merged. The project tree's meta
line (`featureRowMetaParts`) uses the same helper, so the two surfaces cannot
disagree about a ship-lane row's status. The words of every row, the hover card, the
phone and the issue header come from `issueStateWords`
(`lib/issueStateWords.ts`, PAN-7616), which takes those of a merged issue from
`mergedWords` (`lib/mergedWords.ts`, PAN-7452, reads
`DerivedIssueState.closeOut`), and `issueNextSteps` leaves its Close out button away while
`closesByItself` is true. Work's **Blocked** and **Not ready to merge** filters
(`isBlockedFromMerge` / `isOpenMergeRequest` in `lib/work/workIssues.ts`) never
move an issue to another group (PAN-8035), so a still-open PR is never shown as
merged.

**Pipeline Spend tile (PAN-6098).** The tile reads `useRollingSpend`
(`hooks/useRollingSpend.ts`), which fetches `GET /api/costs/rolling?window=day`
→ `CostResolver.summary('day')`, a SUM over `cost_events` with
`ts >= now - 24 h`. It refetches 5 s after a `cost.event_recorded` domain
event (a trailing throttle, so a burst of events causes one refetch) and
every 60 s while the tab is visible (the app QueryClient default
`refetchIntervalInBackground: false`; returning to the tab refetches through
react-query's `refetchOnWindowFocus`), because `appendCostEvent` writes emit
no event and a rolling window shrinks with time even with no new rows. It
renders an em dash until a total arrives and whenever the latest fetch
failed, so a failed refetch after a success never shows a stale amount. The
route is not in `ROUTE_SCOPES`, so it needs `admin` (agent tokens never read
it; see PAN-6093). The per-row ledger cost on Pipeline rows still comes from
`useCostStream`, whose route reads `cost_events` too (PAN-4544).

## Deft pipeline routes (PAN-4849)

PAN-4820 shipped the per-issue Deft pipeline as library and CLI code
(`src/lib/deft/`, `pan skills deft use|back|save|show`).
[PAN-4849](https://github.com/eltmon/overdeck/issues/4849) serves it to the
dashboard from `src/dashboard/server/routes/deft.ts`. The state routes read
the issue's worktree with `src/lib/deft/state-reader.ts`, which uses
`fs/promises` only and never throws (a malformed file becomes an `errors`
entry). The review-cycle route loads PR data through Overdeck's cached PR,
check-run and discussion loaders plus one async `git log`
(`src/lib/deft/review-cycle-load.ts`) and derives the view model with the pure
`src/lib/deft/review-cycle.ts`. Escalation and menu answers from the question
dialog go through `POST /api/agents/:id/answer-question`
(`src/lib/deft/pending-answer.ts`). The frontend reads these through
`components/deft/queries.ts`:

| Route | Purpose |
|---|---|
| `GET /api/issues/:id/deft` | One issue's Deft state for the cockpit (scopes, escalations, gates, drift) |
| `GET /api/issues/:id/deft/review-cycle` | Deft's review cycle for the issue's PR (verdict, exit fields, reconstructed rounds, lease) |
| `GET /api/deft/issues` | Batched Deft state for the board, tree rows and pipeline strip |
| `POST /api/issues/:id/pipeline` | Run on Deft / Back to Overdeck; shells `pan skills deft use|back` |
| `POST /api/issues/:id/deft/escalations/:escId/resolve` | Answer a Deft escalation (rewrites the escalation file) |
| `POST /api/issues/:id/deft/scopes/signoff` | Sign off a scope item's disposition as a human event |

The one Deft fact already in the read model is `deftPipeline` on the derived
issue state's facts (`src/lib/overdeck/derived-issue-state.ts`), which lets a
Deft issue's PR derive `ready` without an Overdeck approval.

## Optional host tools (PAN-5168)

On macOS, a `child_process`/Effect spawn of a bare command name that is not
on `PATH` makes libuv try `posix_spawn` once per `PATH` entry, and XNU
creates a short-lived process for each try — roughly 10 dead processes per
failed spawn. An idle dashboard with neither Docker nor tmux installed
created 13–20 of these per second, rising to about 60/s with many
conversations open, because several pollers ran on fixed timers against
missing binaries.

`src/lib/host-tools.ts` is the one cached, spawn-free PATH lookup every such
poller goes through. It exports `resolveHostTool(name, deps?)`, a PATH-only
lookup (`stat`/`access`, no spawn) cached per tool name and `PATH` value;
`noteHostToolSpawnFailed(name, error, deps?)`, which a poller calls from its
own spawn's `catch` so a tool that vanishes gets marked missing; and
`refreshHostTools()`, which clears the cache for a fresh lookup. A tool found
once stays cached until `refreshHostTools()` runs or a spawn failure through
`noteHostToolSpawnFailed` triggers a fresh lookup that itself misses. A
missing tool is re-looked-up (PATH only, never a spawn) at most once per
`HOST_TOOL_MISSING_RECHECK_MS` (60 s) — the back-off that keeps a poller from
spawning a missing binary on every tick. Critically, an ENOENT from
`noteHostToolSpawnFailed` marks a tool missing only when the fresh lookup it
triggers also misses: a missing `cwd` reports the same `spawn <cmd> ENOENT`
shape, and that must not wrongly suppress a tool that still exists.

Five pollers are gated this way: `DockerStatsCollector` (`src/lib/docker-stats.ts`),
resource discovery's `loadDockerContainers`
(`src/dashboard/server/services/resource-discovery-shared.ts`), stack
health's `collectDockerContainerLifecycleSnapshot`
(`src/lib/workspace/stack-health.ts`), the runtime census's
`listHostTmuxPanes` (`src/lib/runtime-census.ts`), and the conversation
liveness module's default tmux helpers
(`src/lib/overdeck/conversation-liveness.ts`). Any new poller of an optional
host tool follows the same rule: call `resolveHostTool` before spawning, and
call `noteHostToolSpawnFailed` in the spawn's `catch`.

The cache is per process: the dashboard server, the deacon child and the
`pan doctor` CLI each keep their own. The dashboard re-checks on its own via
the 60 s back-off and on every `PUT /api/settings` save
(`applySavedSettings` in `src/dashboard/server/services/settings-saved.ts`
calls `refreshHostTools()`); `pan doctor` prints a fresh lookup as its "Host
tools" row.

Tests opt out of the gate through one env var,
`OVERDECK_TEST_ASSUME_HOST_TOOLS=1` (set by default in `tests/setup.ts`),
under which `resolveHostTool` returns the bare tool name as if found — so
existing tests that mock `child_process` for `docker`/`tmux` keep behaving as
before. A test that needs a missing tool calls
`setHostToolFinderForTests(() => null)` and resets with
`resetHostToolsForTests()` in its own `afterEach`.

## Frame seams (PAN-5287)

The workflow redesign (PAN-5284) builds its children on shared seams that
PAN-5287 added. Use these instead of adding a second copy of any of them.

### Stage seams

`StageDeckContext` (`components/Stage/StageDeckContext.tsx`) carries two more
functions, implemented in `components/Stage/index.tsx`:

- `openBeside({ rootId, path, line?, preview?, view?, fragment?, besidePaneId? })`
  opens a code pane beside `besidePaneId` (default: the active pane) and
  returns its pane id. An unsplit deck splits into a row, the beside pane left
  and the file right. `view` sets the code pane's Edit/Preview view
  (`WorkspacePane.explorerView`, PAN-6389); `fragment` scrolls a Preview to a
  heading.
- In a split deck, a region that already shows a code pane is reused before any
  other region, so the chat keeps its region. With no explicit `besidePaneId`,
  an active code pane counts as that region.
- The beside pane is never replaced. A second preview open of the same root
  reuses the preview pane (from `openCodePane`) and stays in its region.

`openDock({ tab, reveal?, diff?, changesScope? })` writes `workDockStore` only.
Nothing renders the dock until child B builds it.

**Pane windows (PAN-6387).** A tab opens in its own OS window on
`/popout/pane?deck=<deckKey>&pane=<paneId>` (`App/StandalonePaneRoute.tsx`).
The window copies the tab, verbatim and with the same pane id, from the
dashboard's stored deck into a private popout deck `popout:<paneId>`, so every
pane component works unchanged and the window never writes the dashboard's
`pan-panes:<deckKey>`: the panes store rewrites a whole deck on each change, so
two windows sharing one deck would overwrite each other. The window holds the
Web Lock `overdeck.pane-window:<deckKey>:<paneId>` for its lifetime; the
Stage's `usePaneWindowHost` derives a tab's detached state from that lock
(nothing is stored) and renders `DetachedPanePlaceholder` for it. Messages
travel on the BroadcastChannel `overdeck.pane-windows`
(`components/Stage/paneWindows/messages.ts`): `hello`, `spec`, `closed`, `bye`,
`adopt`, `open-beside` and `open-agent` from the pane window, and `dock` from
the dashboard. A Markdown file link sends no message: the file opens over the
pane window (PAN-7869, `docs/MARKDOWN-EDITOR-PANE.md`). `PaneWindowInbox`, mounted once in App's
dashboard branch, applies them to the panes store even while the deck's Stage
is unmounted (it loads the deck first); it must never mount in a pane window,
where it would load and persist dashboard decks. A new pane type opts in
through `POPPABLE_PANE_TYPES` (`paneWindows/poppable.ts`) and a case in
`components/Stage/renderPane.tsx`. With `plan=` in its address the window shows a
plan that is no tab, and uses no deck, lock or link (see "Plan viewer").

**Pane windows for deck tabs (PAN-6404).** Home, issue and pipeline agent tabs
(`needsDeckData()` in `poppable.ts`) render in the pane window through
`paneWindows/PaneWindowDeckBody.tsx`, loaded lazily so other pane windows do not
download it. It mounts `DeckDataHost` (the live session tree) and computes the
tab's props from the same queries and stores as the Command Deck. The rule (D1):
an action that would change a deck or navigate the dashboard runs in the
dashboard window, which comes to the front, and the pane window keeps showing
its tab. So the body hands its tab a `remoteStageApi` whose calls post
`stage-api` messages (a `StageApiCall`: `openPane`, `openTypedPane`,
`openIssue`, `toggleTerminal`, `openTerminalDrawer`, `openDock`;
`openOrFocusAgentPane` posts the existing `open-agent`), and posts
`created-conversation` (after it creates the conversation itself),
`select-feature`, `issue-drawer`, `xbrief` and `needs-you`. Its path forwarder
(`paneWindows/pathForwarder.ts`) turns a same-origin `pushState` or
`replaceState` to another path, and a click on a same-origin link, into an
`open-path` message. It skips a file link (`data-file-link`), whose address is
a file on disk. Writes that keep `/popout/pane` apply as usual. Every new
message carries `deckKey` and `paneId`. `PaneWindowInbox` carries out
`stage-api` through the deck's mounted `StageApi` (registered by
`usePaneWindowHost` as `DeckOpenHandlers.api`) or, when the deck's Stage is not
mounted, at store level; `toggleTerminal` only ever opens the drawer. Timelapse
follows both rules (PAN-8079): the row on a detached Home calls `api.openPane`,
and `useOpenTimelapse` in a window without deck navigation (the Folder tab of an
issue window) opens the tab in the window's private deck, from which the window
sends it to the dashboard as `adopt`. The
dashboard-action kinds only raise the window: showing the deck after them would
replace the route they just wrote. `open-path` is refused unless the path
starts with one `/` and not with `/popout/`. The window keeps its tab in the
URL as `?spec=` (`paneWindows/paneUrlSpec.ts`): an allowlist of read-only tab
types (`code`, `editor`, `docs`, `plan`, `commits`, `wiki`, `home`, `issue`,
`agent`) and of primitive fields, never a Browser or terminal tab, a
conversation, a view mode or a reveal nonce. When the stored deck does not
hold the tab (a desktop restart moved the window to a new origin), the window
seeds it from `?spec=`. Such a restored tab is in no deck, and it joins one only
through **Return to dashboard**, which posts `return-adopt` and closes the window
only when the dashboard answers `adopted`; with no dashboard open it stays and
says so. A restored Home posts nothing, because the deck always has its Home. A code tab's cursor and scroll
travel through `localStorage` key `overdeck.pane-view-state:<paneId>`, written
when the tab opens in a window and on the window's `pagehide`, and read once
by the `CodePane` that mounts next.

### Dock store

`components/dock/workDockStore.ts` holds per-deck dock state: `open`, `tab`
(`files`, `changes`, `search` or `live`), `width`, and the transient `reveal`,
`diff` (with `diffList`, the list it was opened from), `changesScope`,
`searchPath` (Find in folder), `openSeq` (counts `openDock` calls, so the
Search tab refocuses on a repeat open), `quickOpen` (Go to file, shared by the
Stage + menu and the dock) and `rootOverride` with its `rootOverrideAnchor`
pane. `toggleTab(deck, tab)` closes the dock when it is open on that tab and
opens it there otherwise. The Files tab reveals both the active code pane's
file (`scope.revealPath`) and the store's `reveal` (Reveal in files). A reveal
is a one-shot request: it applies only when its root is the Files tab's root,
then `clearReveal` drops it, so it never writes a root override or re-applies
after a tab change (B-D17). A caller revealing on another root (Go to file or
`activeDock.revealFile` on the deck root) sets the override itself, anchored to
the active pane, before `openDock`. The dock drops `diff`, `diffList`,
`searchPath` and an unhandled `reveal` when its scope changes
(`clearScopedState`). Only `open`, `tab` and `width` persist, as JSON under
`localStorage` key `overdeck.dock.<deckKey>`. Width is clamped to 260–720 px
(default 340). A corrupt stored field falls back to its default.

### Explorer root of a conversation

`rootIdForConversation(conv, ctx)` (`components/explorer/rootForConversation.ts`)
maps a conversation to an explorer root id. The first matching rule wins:

1. `origin === 'linked'` → `null` (the conversation runs on another machine).
2. `issueId` → `issue:<ID>`, upper-cased.
3. A `workspaceId` that names a workspace-registry row: scratch →
   `workspace:<id>`, main → `project:<projectId>`, issue → `issue:<ID>`.
4. A cwd at or under `<project path>/workspaces/feature-<slug>` → `issue:<SLUG>`.
   Any other path under `<project path>/workspaces/` → `null`.
5. A cwd at or under a project path → `project:<key>`; the longest path wins.
6. Otherwise `null`.

`useRootLabel(rootId)` returns the project name (never a key such as `od-registry` when a
name exists), `<ID> · <title cut to 40 chars>` for an issue, the workspace row
name or `Edit workspace`, and `null` for a `null` root.

### Answer keys (PAN-8037)

Home and the issue drawer take the same keys: `1`–`9`, Enter, `A`, `R` and `S`, and on Home also the arrows, `J`,
`K` and Escape. A key holds no logic of its own. It presses the real button of the row or card, so a mouse and
a key do the same, and a button that is off is off for both. The keys came from the page Loop, which ended with
this change.

| File (under `src/dashboard/frontend/src/`) | Role |
| --- | --- |
| `components/answerKeys/keyTargets.ts` | Finds the control: `data-key` on it says which key presses it (`approve`, `reply`, `send`, `pick`, `choice`, `start`, `open`). It looks in the `data-key-block` that has the focus, else in the first block without `data-answered`, and skips what is disabled or busy. |
| `components/answerKeys/answerShortcuts.ts` | `answerShortcutDefs(place, handlers)`: the entries `home.*` and `drawer.*` of the shortcut registry. A held key does nothing again, except moving. |
| `components/home/useHomeKeys.ts` | The selected row of Home: `data-selected` and the focus, set on the element itself. |
| `components/drawer/useDrawerKeys.ts` | The keys of the drawer. While it is open, the keys of Home, the Board and the List are off. |

Two rules are easy to break. `data-answered` has to be on a block from the start of its send, and has to go when
the send fails; otherwise Enter answers twice, or a refused answer cannot be sent again. And the next row is found
from the key of the selected row, in a `MutationObserver`, never from a lost focus: a letter typed in between would
land in the message box. How the next row is chosen: [ISSUE-VIEW.md](ISSUE-VIEW.md#the-keys-of-home-and-the-drawer-pan-8037).

A card that shows a permission reads the request from the store and shows its tool and its whole input, because it
holds the window closed that would show them.

### Needs-you and agents-working selectors

Every count surface must use these two selectors, so the numbers agree.

`useNeedsYouItems({ projectKey? })` (`lib/selectors/needsYou.ts`) merges, in
order: (a) pending input on agents and conversations, with the Needs-you
answered/dismissed rule; (b) issues whose derived state has
`attention: 'needs-you'`; (c) Flywheel needs-you rows, one item per row keyed
`flywheel:<key>`; a row whose label names an issue id carries that `issueId`,
files under its project, and replaces only that issue's placeholder
`Waiting on your input` item; its `ask` is the label without the
`<https://…>` target (kept as `target`, which surfaces show as a secondary
link), and `open()` opens the Flywheel page's Status tab at that row's card
(`requestRevealNeedsYou(row.key)`, matched on the card's
`data-needs-you-key`); (d) every other
decision (fleet rows, unreachable machines, disk alert, harness updates,
restart recovery, MCP sign-ins, connector notices, agent requests). Items
dedupe by key (`issue:<ID>`, `conversation:<name>`, `agent:<id>`,
`flywheel:<key>`, `decision:<id>`) and sort oldest first. Consumers read
`item.issueId`, never the key prefix. An agent-request item carries a project
key (PAN-5541 D4) and its `open()` calls `openAgentRequestDialog`
(`lib/agentRequestDialogStore.ts`, rendered by
`components/AgentRequestDialogHost.tsx`) instead of navigating.

**Where `open()` leads (PAN-8220).** `openDecision` sends a conversation to its
page, an agent with a broken connection to its issue, and five kinds to a place
of their own. Every other decision, and an agent without an issue, opens the
dialog: `openNeedsYouDialog({ key, decision })` (`lib/needsYouDialogStore.ts`,
rendered by `components/needsYou/NeedsYouDialogHost.tsx`). It shows the item's
`QuestionCard` or `DecisionCard`; a decision without a card shows what it waits
for and, for a linked machine, where to answer it. The dialog closes when its
item leaves the list, except for a `chatPlace`, and when a button in it leads to
another page. Nothing in it may call `open()` of its own item. A new kind in
`NEEDS_YOU_ACTION` needs a row in
`lib/selectors/__tests__/needsYouTargets.test.ts`, which names each kind without
one.

**Agent questions (PAN-7201).** `pan ask --title` and the `ask_operator` tool
store a question in `overdeck.db` (`agent_questions`,
`src/lib/overdeck/agent-question-records.ts`) and nowhere else; no pipeline,
review or merge code reads it. The rules are in
`src/dashboard/server/services/agent-questions.ts`:

- An answer first claims the row (`open` → `sending`), so of two tabs only the
  first counts. It is then delivered as a normal message. A failed delivery
  opens the question again with the reason.
- Answers to one asker go in one after the other, as they arrived (PAN-8376).
  A waiting answer is already `sending`.
- A delivered answer is `sent` until the asker's transcript shows it, and then
  the card goes. When the conversation moved to a new session, that transcript
  is read too. The operator can dismiss a `sent` card. A harness without a transcript receipt closes at delivery.
- Whether the asker has ended is read when questions are listed, never stored.
- A question outlives its asker (PAN-8361). `agent-question-route.ts` finds the
  place for the answer, and a listed question carries it as `answerRoute`. The
  asker is woken when its state, its workspace and an open issue are still
  there, or when its conversation is not archived; the Flywheel is never woken.
  Else the answer becomes a comment on the issue that the question names, and
  the Flywheel gets it too when it runs. When no issue can take a comment, the
  Flywheel gets it alone. An answer that no place took opens the question again
  with the reason.
- A comment can be public. The request names the issue that the card showed
  (`commentOn`); without it, or for another issue, the server refuses with
  `comment-not-confirmed`. The comment never has the question's background, and
  secrets in it are replaced. `commentOnIssue`
  (`src/lib/tracker/issue-comment.ts`) is the one door for it, on every tracker
  but GitLab.
- A `sent` answer whose asker ended before its transcript showed it opens the
  question again and names that answer. It is not sent on by itself, because the
  operator chose it for the asker.
- The question of a managed bot's conversation has no such place: only an item
  can take its answer.

A question can also come from Codex's own tool `request_user_input_async`
(PAN-8359). Its row has the source `codex`:

- The Codex host stores it (`src/lib/codex/async-questions.ts`), not the
  dashboard server, so a question asked while the server is down is kept. Its id
  comes from the asker, the call id and the index, so a repeated notification
  adds nothing. The same question asked again replaces the open one.
- It has no context, and its choices have no effect line. `AcceptRecommendations`
  leaves it out, because Codex cannot mark a question as careful.
- When the conversation has ended, the feed says `answerResumes` instead of
  `askerEnded`; the list reads the stored status only. An answer resumes such a
  conversation first, and also one whose status is active but whose process is
  gone, and is then delivered as the normal message. A failed resume
  opens the question again with the reason; the answer never becomes a comment.
  For an ended pipeline agent, the Flywheel and a managed bot's conversation the
  rules of PAN-8361 above apply instead.
- **Edit from here** ends the questions that were asked after that message.
- The questions of an archived conversation are not listed until it is back.
- `PendingAgentRequestCards` pins the open card in the conversation itself. It can
  be dismissed while it is open, because Codex cannot tell that a message in the
  chat was the answer.

On the page a question is a non-blocking `Decision` with its own field
`agentQuestion`; its id is the question's, so it never folds into another item
of the same conversation. `AgentQuestionCard` (`components/needsYou/`) is the
only card for it on every surface; lists without room for a card open
`AgentQuestionDialogHost`. It is filed under the asker's issue, else the first
issue its title names (`questionIssueIds`), else the asker's project. A
Flywheel needs-you item that names a known question id is left out, because the
question's card stands for it (`namedQuestionIds`). `AcceptRecommendations`
sends exactly the answers it listed and never includes a `careful` question.
Questions of linked machines are not listed here. The shared Needs-you read
carries them as its `questions` feed (PAN-7177), but not to a token: an agent may
read only its own, on `GET /api/questions`. The text list of `GET /api/needs-you`
names every open question also for a token, with its title and asker and nothing
else (PAN-8361).

`useAgentsWorking({ projectKey? })` (`lib/selectors/agentsWorking.ts`) counts
agents with a running status and conversations with `isWorking`. An agent id
`conv-<name>` is the same session as the conversation whose `tmuxSession` is
that id, so it counts once, as a conversation. Roles map to planning, building,
review, test, conversation and other; system agents count under other. Both
selectors file items under a project with `lib/selectors/projectOf.ts`.

### Keyboard registry

App-level shortcuts are declared in one place, `lib/shortcuts/registry.ts`;
key specs are parsed, matched and formatted in `lib/shortcuts/keys.ts`.
`installShortcutListener()` (App calls it once) adds two `keydown` listeners
to `window`:

- A capture listener for `global` shortcuts. It runs before the focused
  element's own handlers, so app keys win inside Monaco. It skips a focus
  element inside `.xterm`.
- A bubble listener for `not-editing` shortcuts (focus not in an input,
  textarea, select, contenteditable, `.xterm` or `.monaco-editor`), plus
  `global` shortcuts whose focus is inside `.xterm`. xterm cancels every key it
  turns into terminal input, so a global key reaches this listener only when the
  terminal let it pass. Bubbling also lets `useTypeToFocus` take printable keys
  on the Home page first. It skips events already `defaultPrevented`.

Within a phase the newest registration wins. The first registration whose spec
for the current platform matches and whose `when(event)` is not false runs,
after the registry calls `preventDefault()` and `stopPropagation()`. A chord
such as `G P` arms on the first key and waits 1500 ms; the next key completes
it or is consumed by the cancel.

To add a shortcut, register a memoized definition while the owner is mounted:

```tsx
useShortcut(useMemo((): ShortcutDef => ({
  id: 'area.action', keys: { mac: 'Meta+K', other: 'Ctrl+K' },
  scope: 'global', label: 'Do the thing', group: 'General',
  run: () => doTheThing(),
}), [doTheThing]))
```

**Ctrl+K before the app listens (PAN-7374).** Until `installShortcutListener()`
runs, a script in `index.html` catches Ctrl+K and Ctrl+J (`⌘` on a Mac) and
opens the *early box*, `#pan-early-search`: a small search field outside `#root`,
so React's mount neither replaces it nor takes its focus. It lives in the first
inline `<script>` of `<head>`: a script after the built stylesheets waits for
them to load, and keys pressed meanwhile would be lost. It shares that script,
because `pan-5759-desktop-csp.spec.ts` expects exactly three script hashes.
Escape or a second Ctrl+K removes it, and Enter does nothing.
`lib/earlySearch.ts` hands it to the app in this order:

1. `useAppShortcuts`, in an effect after the one that registers the shortcuts,
   calls `claimEarlySearch()`: with a box open the palette opens in the box's
   scope, and the box keeps the focus and the text. Without a box the script
   stops listening here. With one it listens until step 2, so a second Ctrl+K
   in between still removes the box the palette no longer opens for.
2. `CommandPaletteHost` calls `adoptEarlySearchText()` from the ref callback of
   its input, which has the focus by then. It stops the script, takes the text,
   sets it as the query and removes the box. Reading the text while rendering
   would lose a key pressed in between.
3. `App` calls `discardUnclaimedEarlySearch()` in its mount effect. Effects of
   children run first, so the desktop dashboard has claimed its box by then; a
   route without a palette (the phone, a popout, a shared view) has not, and the
   box is removed. `main.tsx` calls it for `/team`, which does not render `App`.

The `?` sheet (`lib/shortcuts/ShortcutsSheet.tsx`) lists every registration
that is not `hidden` and is bound on the current platform.

| id | macOS | Linux / Windows | scope | registered in |
|---|---|---|---|---|
| `app.palette` | `⌘K` | `Ctrl+K` | global | `App/hooks/useAppShortcuts.ts` |
| `app.palette-conversations` | `⌘J` | `Ctrl+J` | global | `App/hooks/useAppShortcuts.ts` |
| `app.search` | `/` | `/` | not-editing | `App/hooks/useAppShortcuts.ts` |
| `app.lens-*` | `G L`, `G P`, `G B`, `G A`, `G C` | same | not-editing | `App/hooks/useAppShortcuts.ts` |
| `home.*` | `↓ ↑ J K`, Enter, `S`, `A`, `R`, `1`–`9` | same | not-editing, Home only; all but `↓ ↑` need a selected row | `components/answerKeys/answerShortcuts.ts` |
| `drawer.*` | Enter, `S`, `A`, `R`, `1`–`9` | same | not-editing, while the issue drawer is open | `components/answerKeys/answerShortcuts.ts` |
| `app.shortcuts-sheet` | `?` | `?` | not-editing (not on God View) | `App/hooks/useAppShortcuts.ts` |
| `stage.focus-tab-1`…`-9` | `⌘1`…`⌘9` | `Ctrl+Alt+1`…`9` | not-editing | `Stage/useStageShortcuts.ts` |
| `stage.close-tab` | `⌘W` | `Ctrl+Alt+W` | not-editing | `Stage/useStageShortcuts.ts` |
| `stage.toggle-terminal` | `⌘T` | unbound | not-editing | `Stage/useStageShortcuts.ts` |
| `frame.collapse` | `[` | `[` | not-editing | `components/frame/LeftColumn.tsx` |
| `safety.emergency-stop` | `⌘⇧.` | `Ctrl+Shift+.` | global | `components/EmergencyStopOverlay.tsx` |
| `deck.new-conversation` | `N` | `N` | not-editing, no open modal | `components/frame/NewConversationButton.tsx` |
| `explorer.quick-open` | `⌘P` | `Ctrl+P` | global, focus in that explorer | `explorer/search/useExplorerShortcuts.ts` |
| `explorer.content-search` | `⌘⇧F` | `Ctrl+Shift+F` | global, focus in that explorer | `explorer/search/useExplorerShortcuts.ts` |

### Workflow fixture

`node --import tsx scripts/dev/seed-workflow-fixture.ts --root <dir> [--home <dir>]`
creates the shared UAT fixture that the UI children use for their screenshots:
a bare origin and a `workflow-fixture` repo with two pushed commits, one local
commit with an `Overdeck-Conversation: conv-fixture-1` trailer, uncommitted
edits to `docs/shared.md` from two conversations, and a git-ignored
`build/output.txt`. It registers project `workflow-fixture` (prefix `WFX`),
records conversations `fixture-1` and `fixture-2`, and writes their Claude Code
transcripts under `<home>/.claude/projects/`. It refuses to run when
`OVERDECK_HOME` is unset or is the operator's `~/.overdeck`, so point it at an
isolated test home.

## Conversation header (PAN-5291)

The conversation header lives in `src/dashboard/frontend/src/components/chat/header/`;
`ConversationPanel` renders it as `<ConversationHeader>` when it is not embedded.

| File | Owns |
|---|---|
| `ConversationHeader.tsx` | both header rows, the rename state, the ⋯ open state, the `useEditorOpenFavoriteShortcut` call, the Stage gate; `useConversationHeaderActions` has the project and the rename, retitle and Pi abort mutations that the phone's header uses too |
| `ConversationHeaderMenu.tsx` | the ⋯ `MenuSurface` body: view toggles, open folder, copy ids, copy link, open in new window, favorite/retitle/PR, hand-off and export, Advanced → delivery method, archive, stop |
| `ConversationStatusLine.tsx` | row 2 in words, plus `abbreviateHome` and the commit/file label helpers |
| `headerChanges.tsx` | `useHeaderChanges`, `StageHeaderChanges` and `HeaderDockButtons` (Changes + Files) |
| `OpenFolderMenuItems.tsx` | one "Open folder in …" item per editor, sharing `PanOpenInPicker`'s launch helpers |

**The phone's header (PAN-8340).** `ConversationPanel` takes `renderHeader(header, about)`; with it, the panel
draws neither `ConversationHeader` nor the About drawer, and the caller's header reads the panel's questions
and bookmarks. Only `MobileConversations` passes it, so a narrow desktop window keeps the desktop's header.
`mobile/PhoneConversationHeader.tsx` is one bar, portaled above the panel, and one `PhoneSheet` behind "⋯".
`ConversationHeaderMenu` draws its entries into that sheet through `renderSurface`, so a new menu entry
reaches the phone without a second list. A new control of the desktop's header needs a row in the sheet.

**The model in the phone app (PAN-8567).** The desktop's pickers and `ForkModal` read settings that a phone may
not read. So `ComposerToolbar` draws `mobile/PhoneModelButton.tsx` when `isNativeShell()`, and the "⋯" sheet has
a row "Model", because a stopped, starting or linked chat has no message box. Both show
`mobile/PhoneModelView.tsx`. `modelChoiceOf` (`mobile/phoneModels.ts`) decides what it offers; the first case
that fits wins:

| Case | When | What happens |
| --- | --- | --- |
| `agent` | `agentId` is set | Nothing can be changed |
| `elsewhere` | `origin` is `linked` or `vault` | Nothing can be changed here |
| `starting` | `startWait`, or a `forkStatus` other than `failed` | Nothing can be changed yet |
| `switch` | No `claudeSessionId` and no live session | `switch-model` |
| `switch-live` | A live `pi` or `ohmypi` | `switch-model`, and the program stays |
| `fresh` | Nothing is written yet | `summary-fork` with `fresh: true`, because the server locks the model as soon as a session id exists |
| `handoff` | All others | `summary-fork` with `forkMode: 'handoff'` after one more question (`mobile/PhoneContinueWith.tsx`) |

Both `switch` cases list only models that the harness policy allows, because `switch-model` does not check the
pair when the program stays. The lists (`mobile/PhoneModelList.tsx`) load when they open, never with the chat.
The mutations set `retry: false`: the default sends a request again after a network error, which would start two
conversations. `/m` in a browser keeps the desktop's picker and dialog.

**Stage gate.** Change data appears only inside a Stage. `ConversationHeader`
reads `useStageDeck()`; only when it offers `openDock` does it mount
`StageHeaderChanges`, which renders the Changes and Files buttons and gives the
status line its totals and `openDock`. The other mount sites (popout, phone app,
issue drawer, Flywheel pane, Agents directory) make no `/changes`,
`/api/registered-projects` or `/api/workspace-registry` request from the header.

**One shared query.** `useHeaderChanges` calls the dock's own
`useConversationChanges(conversation, 'conversation', { rootId, enabled })`, so
the header, the Files tab dots and the Changes tab share the cache entry
`['conversation-changes', name, 'conversation', null]` and one request. It is
disabled for synthetic rows (`id < 0`) and for linked and vault conversations.
It refetches every 5 s only while the conversation works.

**Pushed without an upstream (PAN-5334, PAN-6483).** `listLocalShas` first
reads the branch's upstream and the remotes from `.git/config` with no git
process (`readGitRemoteState`, `src/lib/git/git-dir-fs.ts`). With no upstream
and no remote, every commit is not pushed and no git process runs. With no
upstream and a remote — a detached checkout or a lane branch that was never
pushed with `-u` — it runs one `git rev-list HEAD --not --remotes`. With an
upstream (including `remote = .`), it uses `git rev-list @{u}..HEAD`, and when
`@{u}` does not resolve it falls back to `git remote` and the `--not
--remotes` read. Config the reader does not model (`include`, `includeIf`,
`worktreeConfig`, dotted section headers, legacy `remotes/` files) takes that
`@{u}` path too. A detached checkout's branch renders as `detached`. Copy session id
reads `claudeSessionId`, falling back to the `sessionFile` basename.

**Chip resync.** `ConversationChangesList` subscribes to the deck's `openSeq`;
when it changes and the store has a `changesScope`, the chip moves to that scope.
So the header's Changes button resets the chip to This conversation and
"N files not committed" selects Not committed even while the list is on screen.

**Subagents.** `SubagentRail` takes `toggleSignal`; the panel bumps it from
⋯ → Subagents, and each change after mount flips the rail as its own buttons do.


## Conversation rewind and fork-from-here (PAN-5852)

**Edit from here** rewinds a conversation to just before one of the operator's messages;
**Fork from this response** starts a new conversation that ends with one finished reply.

- **Routes.** `GET /api/conversations/:name/rewind/options?messageId=` (`read:conversations`) and
  `POST /api/conversations/:name/rewind` (`operate`), in `routes/conversation-rewind.ts`. Fork from
  here reuses `POST /api/conversations/:name/summary-fork` with `throughMessageId` (see
  `docs/FORKS.md`).
- **Service.** `services/conversation-rewind.ts`: `getRewindOptions` returns eligibility, whether
  files can be reverted and why not, the message split back into prompt and attachment URLs
  (`decomposeSentMessage`), and `lastRowId`; `performRewind` re-checks staleness, busy and
  eligibility (`src/lib/conversations/rewind-eligibility.ts`), optionally restores files
  (`src/lib/checkpoint/checkpoint-restore.ts`), then rewinds the transcript through the harness tier
  (`src/lib/conversations/rewind-transcript.ts`). Rows come from one reader,
  `src/lib/conversations/conversation-rows.ts`, the same cached parse the messages route serves.
- **Lock.** `src/lib/conversations/rewind-lock.ts` holds one in-memory lock per conversation. While
  it is held, a second rewind and a fork-from-here answer 409 `rewinding`, and the message route
  refuses sends with 409 `rewinding` (`retryable: true`).
- **Snapshot refs.** `deliverConversationMessage` captures the conversation's cwd before each
  dashboard send as `refs/pan/turn/<tmuxSession>/rw-<ms>-<head12>-<rand4>`
  (`src/lib/conversations/rewind-snapshots.ts`, 5 s budget, never blocks delivery, skipped for a
  primary checkout or a non-git folder). A restore first saves `refs/pan/turn/<tmuxSession>/rw-pre-*`.
  Prune keeps the newest 200 `rw-*` refs per conversation; deleting the conversation removes all of
  them. Turn attribution also captures `tb-<ms>-<rand4>` when a turn begins and
  `te-<ms>-<rand4>` when it becomes idle (`src/lib/conversations/turn-snapshots.ts`). It keeps the
  newest 400 `tb-*`/`te-*` refs per conversation. Rewind parses only `rw-*`, so it ignores these
  attribution refs and never offers them as restore points.
- **Transcripts.** No tier modifies an existing transcript: Claude Code and Pi copy up to the cut and
  resume the copy (the locator moves to it), the ACP family renames its fixed transcript aside and
  starts fresh with a kept-history seed (`deliverRewindSeed`, which never writes `forkStatus`).
- **Client.** `lib/conversationRewind.ts` (options, attachment fetch, the 120 s POST, composer
  restore, the in-memory `rewinding` flag), `EditFromHereDialog`, the row buttons in
  `messageRows.tsx`, and `forkAnchors.ts` for which rows can be forked.

## Conversation turn card and file chips (PAN-5295)

`ConversationPanel` wraps its content in `ConversationChangesScope`
(`components/chat/conversationChanges/ConversationChangesScope.tsx`). The scope calls
`useConversationChanges(conversation, 'conversation', …)` once, so the header, the turn cards,
the file chips and the dock share one query, `['conversation-changes', name, 'conversation', null]`,
and one request. Its cadence is the dock's: every 5 s only while the conversation is working,
plus explorer watch batches inside a Stage. Synthetic rows (`id < 0`), linked conversations and
vault copies make no request. Children read `useConversationChangesContext()`:
`{ conversation, changes, rootId, stage, openDiffWindow }`.

- **Inside a Stage** (the deck offers `openDock` and `openBeside`), `StageChangesScope` resolves the
  explorer root with `rootIdForConversation` and exposes `stage`: `rootPathOf`, `repoPathOfAbs`,
  `openDiff`, `openBeside`, `reveal` and `showInFiles` (an `openDock` with `filesFilter: 'mine'`,
  which the Files tab applies once and then clears).
- **Outside a Stage**, `PlainChangesScope` queries with `rootId: null` and never calls
  `useRootContext()`, so a popout, drawer or directory mount makes no `/api/registered-projects` or
  `/api/workspace-registry` request. `stage` is `null`.

**Turn grouping.** `turnChangesByAnchor` (`messagesTimeline/turnChanges.ts`) splits the server
messages (never optimistic echoes) into user turns: a `user` message starts one, a `system`
message does not end one. A turn's card aggregates every commit whose `turnId` and every
uncommitted file whose `turnIds` name one of the turn's assistant ids, one row per repo path
(uncommitted first), and renders under the turn's last assistant message
(`TurnChangesCard`). The server keys an edit to the next assistant *text* message, so a turn whose
edits have no assistant text after them shows no card until text arrives.

**Why Review does not use `scope=turn`.** The server's `turn` scope filters by one assistant id
and can miss part of a user turn. Review instead opens the dock's Changes diff view on the turn's
first file with `diffList` set to exactly this turn's files.

**The diff window.** Outside a Stage, Review and the card's rows open the diff window
(`components/chat/diffWindow.ts`: `/popout/diff?diff=1&prefix=/api/conversations/<name>/diffs…`),
and ⋯ → **Full diff in a new window** opens it from every mount. The inline `DiffPanel` beside the
chat, the panel's `/diffs` poll, `turnDiffSummaryByAssistantMessageId` and the `?diff=1` URL state
are removed; the `/diffs` routes, `DiffPanel` and the `/popout/diff` route remain for the window.

**File chips.** Inside a Stage, `MarkdownFileLink` maps a chip's absolute path to a repo path and
a root path. A changed file opens its dock diff (the uncommitted entry, else the newest commit),
with every conversation target as the list; another non-Markdown file opens beside the chat; an
unchanged Markdown file keeps its persisted open target. Both context menus lead with Open diff,
Open beside and Reveal in files. Outside a Stage chips behave as before.

## Top bar (PAN-5292)

The top bar is the 48 px row that `App/AppChrome.tsx` renders across the full
window width, above the left column and the routed page (PAN-5293). The
system-notices row and the banners above it are for what stopped or waits for the
operator (an expired sign-in, a key that stopped working, a restart to approve): each
pushes the page down once, when it comes, and stays until the operator has acted. What
comes and goes by itself goes into the health dot instead (PAN-7212).

A strip is never for something that nobody asked for (PAN-8159). An optional feature
that is not set up is an offer in Settings or at its own place, so the first screen of
a new user has no warning. Only `FirstStartLine` may stand there: it says what the
dashboard is installing by itself, asks for nothing and goes when that is done
(PAN-8103). Two strips follow from the rule:

- `ConversationSearchBanner` shows only for an OpenAI key that worked before and is now
  expired, rejected or without credit (`stoppedKey` in `lib/conversationSearchTrouble.ts`).
  A missing key is the fact `unavailableKind: 'no-key'` in the status, and every other
  fault stands in the Conversation Search card.
- `CliproxyDownBanner` shows only while CLIProxy does not run and the status says `needed`:
  an account of any provider is in its `auth` folder, and it is installed or its last
  download failed.

Add each new strip to `App/AppChromeStrips.test.tsx`, which shows that a fresh home has
none and that each strip appears for its reason. `tests/pan-8159-first-screen.spec.ts`
checks the same first screen on a real server with an empty home.

The bar
starts with the brand cell (PAN-5293 F-D14): `OverdeckMark`, which orbits while
`useOverdeckBusy()` is true, and the "Overdeck" wordmark, as one button that
opens Home (`/`).

**Version** (`App/topbar/VersionLink.tsx`, PAN-7787). `v<version>` stands directly
after the brand button, as a sibling and never inside it, and links to that
version's entry on the changelog page (a canary has none and opens the top). Its
tooltip says `source checkout` when the server runs from one, and the build
commit when it is known. `useOverdeckVersion()` (`lib/overdeckVersion.ts`) reads
the answer `BackendHealthPoller` already holds and never fetches; until the first
answer it shows the root `package.json` version compiled into the bundle. The
version shows from 900 px up, also beside the network notice (PAN-8327); below
900 px it is not in the bar. A canary's long version is cut at 72 px below
1360 px, and below 1760 px beside the network notice; its tooltip has all of it.
The Help menu has the version at every width, and the entry **Changelog**.

The crumb and the search box share one size container (`@container/middle` in
`AppChrome.tsx`), which decides which gives way from 900 px up, without a list
of window widths: first a long pane label, down to a crumb of 168 px, then the
search box, down to its icon (42 px), then the rest of the crumb. So the order
also holds when **To approve** or **Resume N** takes room. A size container has
no width of its own, so its minimum widths must stay, or the search box slides
under the signs on the right.

When a newer version is known, a button takes the link's place and opens the
updater: `v<newer> available` from 1440 px, `Update` below and beside the network
notice. Nothing looks for a
version on its account. In the desktop app the answer comes from the app's own
updater (`getUpdateStatus`, `onUpdateStatus`). Elsewhere it is `newerVersion` on
`GET /api/version`, which only reads what an existing `UpdateManager` has found
(the open updater, an update started from Machines), so it is null before the
first check and after a restart. Closing the updater reads the route again at
once.

After the version, left to right, the bar holds:

1. **Crumb** (`App/topbar/Breadcrumb.tsx`). On the Command Deck it reads
   `<project name> / <active Stage pane label>`. The name is the registered
   project's `name` from `useRootLabel('project:<key>')`, never the key, and the
   pane label is `selectActivePane(key)?.label ?? 'Home'`. With no project it
   reads "All projects"; on the No-project deck it reads "No project / <pane>".
   In the All projects deck it reads "All projects / <pane label>", "All
   projects / N conversations side by side" with two or more leaves, and just
   "All projects" with no active pane. Every other route shows
   `TAB_TITLES[activeTab]` alone. PAN-6385: on a project deck or the No-project
   deck, when the active pane is an agent pane whose conversation is in
   `['conversations']`, the first segment is that conversation's effective
   project name (`resolveEffectiveProjectKey`, from `projectsData.ts`) or "No
   project" instead of the deck label, so the crumb agrees with the header's
   project chip and changes when the conversation is moved. It falls back to
   the deck label when the conversation or the registered projects are not
   resolvable yet. The All projects crumb is unchanged.
2. **Search box.** It opens the command palette (scope `all`), the same as
   `Ctrl K` / `⌘K`; `/` still opens the search modal. What it shows follows its
   own width, not the window's: the icon only, then the text, then the text and
   the keycap (PAN-8327). Its text is
   `PALETTE_SEARCH_PLACEHOLDER` and its keycap is `paletteKeycap()`, both in
   `App/appChromeLabels.ts`. When the palette gains a Files scope (child B of
   the workflow redesign, which owns `CommandPalette.tsx`), that change also
   sets `PALETTE_SEARCH_PLACEHOLDER` to "Go to file, conversation, issue or
   command".
3. **Agents menu** (`App/topbar/AgentsMenu.tsx`): "N agents working ▾", counted
   by `useAgentsWorking()` (`lib/selectors/agentsWorking.ts`). The dot is
   `bg-state-live` (blue) when N > 0. The menu lists every working session
   (title, project · role · model, age), then **Open the Agents page**,
   **Stop all agents…** (sub-line "Kills every agent now. Work in progress is
   cut off."), which opens the emergency-stop confirm (`triggerEmergencyStop`)
   and is disabled at 0, and **Shut down Overdeck…** (sub-line "Lets each
   agent finish its current step, then stops everything. Safe to reboot
   after."), which opens `ShutdownDialog` (`triggerShutdownDialog`) and is never
   disabled (PAN-5342). Unless the browser preference `tokenRate` is off, the
   button also shows the token graph and the rate (graph hidden below 1280 px,
   number below 1100 px), a `TokenRateCard` on hover and focus, and a rate for
   each menu row; see "Token rate stream (PAN-7208)".
4. **Needs you · N** (`components/flywheel/NeedsYouIndicator.tsx`), counted by
   `useNeedsYouItems()` (`lib/selectors/needsYou.ts`). It is always visible and
   amber only when N > 0. Until every source has answered once (PAN-7795) it is
   neutral and shows this browser's last complete number in grey
   (`lastNeedsYouCount()`, `overdeck.needs-you-count` in `localStorage`), or no
   number when there is none or it was 0. The digits are tabular and their span
   is at least one digit wide, so the button keeps its width when the complete
   number has as many digits. The menu groups items by project (items without one
   under "Other"); a row calls its item's `open()`, and a row with an external
   target also shows an external-link icon. **Open Activity** goes
   to `/activity`. Home (`pages/HomePage.tsx`) uses the
   same selector for its status line and its Needs-you rows (`lib/simple/needsYouCards.ts`
   picks each card); the reasons the selector does not count (`start-work`,
   `stuck`, `problems`) render in **Ready when you are** and at the top of **Working
   now**, outside the count (PAN-5371). The Kanban board's Needs-you strip
   (`components/KanbanBoard/NeedsYouStrip.tsx`) uses the same selector and the
   same `needsYouCards.ts` helpers: its number is `useNeedsYouItems().length`,
   and the displaced reasons render in its **Planned, not started** and **Having
   trouble** groups, outside the number (PAN-5413).
5. **Resume N** (`App/topbar/ResumeOfferButton.tsx`, PAN-6011), rendered only while the
   restart-recovery offer holds interrupted work or a run is in progress
   (`lib/resumeOfferSummary.ts`). N counts interrupted work only; idle conversations
   alone render nothing and are reached through the command palette (PAN-7512). It shows
   `Resume N` with an amber dot, or `Resuming k/N` with a blue dot during a run, also a
   run of idle conversations only; the tooltip names the cause and the loss time. Click opens `RestartRecoveryDialog` through
   `useRestartRecoveryDialogStore.openDialog()`. It shares the offer query
   (`BACKEND_RESTART_RECOVERY_QUERY_KEY`), so it adds no polling.
6. **Exception chips** (in a full bar they are in the health menu, see "What gives way"), each rendered only while its condition is true:
   **Auto-resume frozen** (`DeaconFrozenChip`, while Deacon is paused; click to
   resume), **N stopped** (`StoppedAgentsBanner variant="pill"`), **Low-cost
   mode** (`LowCostModePill`, while cheap mode is on, which is the default; below
   1280 px, and below 1760 px beside the network notice, it shows only its icons,
   so the crumb and the version keep their room, PAN-6977, PAN-8327), **Build behind main**
   (`StaleBuildChip`, while the server build misses build-input commits on
   origin/main; its title names `pan reload`), **Old account · N**
   (`ClaudeAccountBanner variant="pill"`, PAN-6362, while sessions are blocked
   on the old Claude account; click for a popover that lists each session as
   a link with **Move now**), and **Indexing N/M**
   (`ConversationSearchIndexingIndicator`, while conversation search is
   indexing; hover for a summary, click for details and a link to Settings).
7. **Health dot** (`components/SystemHealthPill.tsx`): a 9 px dot whose color
   follows `useSystemHealth()` only (success, warning, destructive with a
   motion-safe pulse, info while measuring, muted when unavailable). While the
   connection is not live, its sign takes the dot's place, and a slot to its left holds
   its words from 1500 px (`topbar-signal-slot`, always kept; see "Degraded mode"). It is a
   button in every state, loading and fetch errors included. Its popover holds first
   the notices (connection, new build, network: `NetworkMenuNotice`), then
   **More from the top bar** (`App/topbar/MovedControls.tsx`, only while the bar
   does not show something), then the System-health section, then the sections AppChrome passes as children:
   GitHub quota (`GitHubQuotaSection`), Auto-resume (`DeaconPauseToggle`),
   Stopped agents (`StoppedAgentsBanner variant="section"`, only when some
   exist), Old Claude account (`ClaudeAccountBanner variant="section"`, only
   while sessions are listed; the same list as the chip's popover) and System
   controls (`CloisterStatusBar`).
8. **Sound, theme and Activity feed**: the text-to-speech control
   (`components/tts/TtsControl.tsx`, PAN-6650), the theme toggle and the
   Activity feed button (both in `App/topbar/BarButtons.tsx`). The bar shows
   them while it has room.

**What gives way (PAN-8332).** The signs at the right of the bar do not shrink,
and whether the bar has room depends on which signs show, their counts, the
theme's font and a touch screen, so width rules cannot decide it. The bar
measures itself (`useBarFit` in `App/topbar/barFit.ts`). It has room when the
signs end inside its 12 px padding and the crumb's texts fit the crumb. While it
has no room, it takes the next step of `BAR_STEPS`; on each change it starts
from none. A bar with room takes no step and looks as it always did. The steps,
each added to those before it, are the words in the bar's `data-out`:

1. `chip-words`: the word "Overdeck" beside the logo goes (the logo stays), the
   network notice is cut at 140 px, and **Low-cost mode** shows only its icons.
   The word shows from 1024 px, so without this a wider window could show fewer
   buttons than a narrower one.
2. `rate`: the token graph and rate leave the agents button; its menu has both.
3. `padding`: the agents button, the three signs (**Needs you**, **To approve**,
   **Resume N**) and the gaps between them get tighter. It removes nothing, so it
   comes before anything leaves.
4. `quiet`: sound and theme move into the health menu.
5. `feed`: the Activity feed button moves there.
6. `chips`: the exception chips move there, and the cloud at the health dot
   stands for the network notice.
7. `agents-words`: the agents button shows its dot and number, as on a phone.
8. `sign-words`: the three signs show dot and number, as on a phone.

A bar that took a step also makes real room in the middle: the search box keeps
26 px (42 px from 900 px), and from 768 px the crumb keeps 80 px.

The steps are applied by CSS (`group-data-[out~=<step>]/topbar:`). `useBarFit`
writes what left the bar to the store `useBarOut` (`quiet`, `feed`, `chips`),
which `MovedControls` reads; `AppChrome` never subscribes to it. It measures
when the bar or its signs change size and when the bar's content changes, not
for a change inside an open menu or dialog, and always before the paint.

To add a control to the bar: put it where it belongs, then decide the step that
takes it out or makes it smaller, and add that step's class. A new step goes
into `BAR_STEPS`. A control that leaves the bar needs a row in `MovedControls`
and a field in `useBarOut`. The health menu is inside the bar, so put a hiding
class on a wrapper in the bar, or pass it as `className`, never on the control
itself: it would hide the menu's copy too. `tests/pan-8332-full-bar.spec.ts`
measures the full bar in a browser.

**Phone width (PAN-5585).** Below 640 px (`max-sm:`) the wordmark, the crumb,
the search box's placeholder text and keycap, and the exception chips
are hidden. The old-account notice stays reachable there: its section in the
health popover shows at every width. The other chips that the phone hides (**Low-cost
mode**, **Build behind main**, **Indexing**) are in the health menu's **More from
the top bar** (PAN-8332). So does the network state; its
chip already goes below 900 px, and a small sign on the health dot stands for it
(`NetworkSign`, PAN-7408). The Agents, Needs-you and Resume triggers keep their accessible
name/text content (the Agents trigger's accessible name stays
`"N agents working"`) but show only a dot and a number. The System-health
popover anchors to the bar instead of overflowing the viewport: its wrapper
goes `max-sm:static` so the popover's `absolute` positioning resolves to the
bar, with `left-2 right-2` insets replacing a fixed width. The Agents and
Needs-you menus are unchanged here: `MenuSurface`'s own viewport constraint
(D-7) already keeps them inside the viewport.

Home's status line reads the same two selectors for its "need you" and
"agents working" counts, so the top bar and Home always show the same numbers
(`App/__tests__/countAgreement.test.tsx` pins it). `AppChrome` itself calls no
store selector: each count lives in its own leaf component.

**Health-dot close rule.** The popover closes on Escape, a second click on the
dot, a click inside it that changes the URL (a stopped-agent row, an
old-account session row, Cloister's Settings), a click inside `[data-closes-menu]`
(the Activity feed row, without moving the focus), and a pointer-down outside the
dot's wrapper. An Escape that a popover over the menu already used (its event is
prevented, as by the sound popover) closes only that popover. A pointer-down is
ignored while any `[role="alertdialog"]` is mounted, and when its target is
inside a `[role="dialog"]` or `[role="alertdialog"]` outside the wrapper, which
covers Cloister's portaled restart popover and its restart-config modal.

## Safe shutdown (PAN-5342)

`pan shutdown` drains every session at a tool boundary, then stops the services.
User docs: `features/safe-shutdown.mdx`. PRD: `.pan/drafts/pan-5342.md`.

- **The shutdown record** (`src/lib/shutdown/drain-record.ts`) is
  `<OVERDECK_HOME>/shutdown.json`, the only stored shutdown state. While it
  exists, `launchAgentPane`, `pan spawn`, the conversation create, resume and
  message doors (409 `shutdown-draining`, `src/lib/shutdown/refusal.ts`),
  `isDeaconGloballyPaused()`, the auto-merge tick, the merge-train reconcile,
  the backlog sequencer and `pan reload` all refuse. The pre-tool hook denies
  every new tool call of a managed Claude Code session.
- **The drain service** (`src/dashboard/server/services/shutdown/`) runs in the
  dashboard, because the runtime mirror lives there. `drain-service.ts` owns the
  phases (`draining`, `waiting-for-writers`, `verifying`, `complete`) and stops
  a session on the first tick that sees it at a turn boundary
  (`isAtTurnBoundary` in `src/lib/agents/liveness.ts`). `writers.ts` lists
  in-flight auto-merges, post-merge runs and verification workers; `verify.ts`
  reports leftover panes, `index.lock` files and half-done rebases;
  `end.ts` is the one end path (cancel and boot) that deletes the record and
  seeds the resume offer with every stopped session. `sortStoppedSessions`
  (`services/restart-recovery/shutdown-stopped.ts`) splits them into interrupted
  work (every agent, the mid-turn conversations, and `conv-flywheel` idle or
  not: `isInterruptedByShutdown`, PAN-5671), open idle conversations, and
  settled ones, which are only counted (PAN-6884); `boot.ts` consumes a leftover record at boot and
  starts the reboot guard (`reboot-guard.ts`, a `systemd-inhibit` block lock
  held while a session is mid-turn).
- **The snapshot** is derived each tick and emitted with
  `getEventStore().emitOnly({ type: 'system.shutdown_changed', … })`, like
  `project.deploy_changed`: never stored, never replayed. The frontend reads it
  with `selectShutdown`, and `ShutdownBanner` renders it above the system
  notices row.
- **The final stage** (`final-stage.ts`) is a detached `systemd-run --user`
  unit (a detached spawn elsewhere) running `pan shutdown --finish`. It stops
  the supervisor before the dashboard, reuses the `pan down` body
  (`src/cli/commands/down.ts`), and reboots with `--reboot`.
- **No close code (D-12).** The frontend keeps the last snapshot. In phase
  `complete` the banner shows the safe-to-reboot screen and `TopBarHealth` drops
  the connection status, so the reconnect loop never shows.

## Conversation-search indexing indicator (PAN-5609)

The top bar's **Indexing N/M** chip shows conversation-search indexing activity
live, instead of only the manual reindex's own progress bar. PRD: `.pan/drafts/PAN-5609.md`.

- **The tracker** (`src/dashboard/server/services/conversation-search-activity.ts`,
  `createConversationSearchActivityTracker`, singleton `conversationSearchActivity`)
  is the single source of truth: at most one batch (`beginBatch`,
  `ConversationSearchBatchKind` = `startup`, `catch-up` or `full-reindex`) plus one
  incremental burst derived from the watcher queue (`setQueue`,
  `recordIncrementalFile`, `recordIncrementalError`, `resetQueue`). The dashboard's
  startup sweep and a post-outage catch-up sweep each begin a batch in
  `ConversationSearchWatcher.runFullIndex`; the Settings reindex route
  (`routes/conversation-search-reindex.ts`) begins a `full-reindex` batch; a file
  watcher event never begins a batch — it only moves the queue counts the tracker
  turns into an `incremental` burst. `getSnapshot()` derives a complete
  `ConversationSearchActivitySnapshot` (`packages/contracts/src/conversation-search-activity.ts`).
- **The event.** `conversation_search.activity_changed` is emitted only
  (`emitOnly`, never stored, never replayed) with a 500 ms leading + trailing
  throttle that skips an unchanged snapshot, like `github_quota.changed`. The
  read model and `DashboardSnapshot` carry it as `conversationSearchActivity`;
  `syncSnapshot` uses `snapshot.conversationSearchActivity ?? null` so a server
  restart mid-index never leaves a stuck indicator.
- **The legacy route.** `GET /api/settings/conversation-search/reindex-progress`
  now maps the tracker's snapshot through `toLegacyReindexProgress` instead of
  reading a private module variable.
- **The current directory (PAN-5930).** The snapshot carries `currentDirectory`
  beside `currentFile`. `src/lib/conversation-search/transcript-directory.ts`
  reads the transcript head (at most 256 KiB; the parent transcript for a
  subagent) for the first `cwd` that re-encodes to the encoded folder name, and
  memoizes it per folder; otherwise the value is the folder that holds the
  transcript. The tracker runs at most one read at a time and shows `null`
  until it lands; batches get the full path through
  `ConversationIndexProgress.currentPath`.
- **The frontend** (`components/conversation-search-indexing/`):
  `indicatorVisibility.ts` is a plain-TS state machine (no React) — a `startup`
  or `full-reindex` run shows the chip at once; an `incremental` or `catch-up`
  run shows it only after 3 s of staying active; once a run ends the chip
  lingers 2 s before hiding, and a kind change while visible never hides it.
  `ConversationSearchIndexingIndicator.tsx` renders the chip, a hover tooltip
  and a click popover, and its Settings link calls
  `requestSettingsSection('conversation-search')`, which the
  `ConversationSearchSection` card answers via its `id="conversation-search"`
  anchor. The popover's Current directory row (PAN-5930) is truncated from the
  left (`dir="rtl"` with a `bdi` isolate) and shows the full path on hover.
- **One DB handle per watcher (PAN-5812).** `ConversationSearchWatcher` opens
  `embeddings.db` and the embedding provider once, on its first file event, and
  passes both to every incremental `indexConversationFile` and prune, instead
  of each changed transcript opening and migrating the DB. `stop()` closes the
  handle after in-flight tasks settle. An unavailable handle or provider is not
  kept, so the next event tries again. Full reindexes and the index upgrade
  keep their own handles.

## Conversation-search sources, identity and order (PAN-2649)

Conversation search covers every harness in `KNOWN_HARNESSES`. PRD: `.pan/drafts/PAN-2649.md`.
`src/dashboard/server/routes/__tests__/palette-harness-matrix.test.ts` takes a
made-up transcript of each harness through every step below and fails with the
harness and the step when a part is missing.

- **One source table (D-1).** `TRANSCRIPT_SOURCES` in
  `src/lib/conversation-search/transcript-sources.ts` is a `Record` over all
  harnesses, so a new one fails the type-check until it has a row. The sweep,
  the full reindex, the cost estimate, the watcher and the settings card take
  their folders from this file. The collectors are in
  `src/lib/conversations/harness-discovery.ts`; Kimi Code and Prime Agent are
  offered only through `discoverSearchTranscripts()`, because the Sessions
  scanner has no metadata reader for them.

  | Harness | Folders |
  | --- | --- |
  | `claude-code` | `~/.claude/projects` |
  | `codex` | `~/.codex/sessions`, `<agent dir>/codex-home/sessions` |
  | `pi` | `~/.pi/agent/sessions`, `<agent dir>/sessions` |
  | `ohmypi` | `~/.omp/agent/sessions`, `<agent dir>/sessions` |
  | `prime-agent` | `<agent dir>/prime-sessions` |
  | `kimi-code` | `~/.kimi-code/sessions` |
  | `muse` | `<agent dir>/muse-data/muse/sessions` |
  | `acp`, `opencode`, `grok`, `antigravity` | `<agent dir>/acp-session.jsonl` |

- **The session id comes from the path alone (D-2).** `sessionIdFromPath`
  (`transcript-paths.ts`) reads no file and no table, so index, prune, remove
  and the live filter always agree.

  | File | Session id |
  | --- | --- |
  | `<agent dir>/acp-session.jsonl` | `acp-<agent dir name>` |
  | `.../<session id>/agents/main/wire.jsonl` (Kimi) | `<session id>` |
  | `.../<session id>/session.jsonl` (Muse) | `museSessionId(path)` |
  | A Pi-family run file nested below a session folder | the path from the session folder down, because the file names repeat |
  | everything else | the file name without `.jsonl` |

- **One comparator (D-6).** `src/lib/conversation-search/group-hits.ts` orders
  the hits for both sorts, and the palette shows them by `rank` without a
  second sort. The first difference decides: exact title; kind of match (text
  of a person or agent or a title word, then only paths or code, then only
  injected text); active, archived, no conversation row; started by a person,
  then by an agent or the pipeline; then the newest match (`sort=recent`) or
  `(score + title bonus) × 0.5^(age in days / 30)` (`sort=relevance`); then hit
  count and id. Every search also takes the newest match of each of 300
  sessions, so a long conversation cannot crowd out the others.
- **Watching (D-8).** `ConversationDirectoryWatcher` polls every 15 s and treats
  three kinds of folder differently:

  | Folder | Walked |
  | --- | --- |
  | Claude project folders | every 15 s when written to in the last 24 h or when the folder's own time changed; all of them every 20th scan (5 min) |
  | `~/.pi`, `~/.omp`, `~/.codex`, `~/.kimi-code` | every 15 s, fully |
  | Agent folders | every third scan (45 s) a check for a new folder, a changed `sessions.json` or a changed known transcript; a folder with a change is walked at once and then every 15 s until 24 h after its last write; all that hold a transcript every 20th scan (5 min) |

  A changed `sessions.json` also makes the Claude project folder it names
  active, so a managed conversation resumed in a quiet project does not wait
  for the 5-minute scan. A folder that cannot be listed for a while keeps its
  transcripts: `unlink` is sent only for a file that is really gone, because it
  deletes the file's index.
- **Coverage (FR-8).** `harness-coverage.ts` keeps, in memory, the files of each
  harness that wait, failed, or lie in a folder that cannot be read. The sweep
  and the watcher feed it. `/api/palette/search` answers `conversationCoverage`
  only when something is missing; `/api/settings/conversation-search/status`
  lists all harnesses. In low-data mode the startup sweep waits, but what is
  not indexed yet is still counted.
- **ACP answers.** `turn_completed` does not end an answer, as in the chat view,
  so the last answer of a transcript holds the cursor at its first line. Each
  later run reads it again and embeds only the windows whose text changed.
- **Opening a hit.** `GET /api/conversations/:name/message-locator` takes the
  hit's `session` beside `byteOffset`. For harnesses other than Claude Code,
  `services/harness-message-locator.ts` maps the offset to the id of a shown
  message, and answers `messageId: null` with a `reason` when the conversation
  now shows another transcript or does not show that message. A hit that no
  conversation row owns puts `unregisteredSession` (with its harness) on the
  pane. The Stage then shows it read-only instead of waiting for a row, and the
  deck does not look its id up.

## GitHub state store (PAN-6698)

The primary dashboard holds pull request state in memory, written by webhooks and
one reader (`services/github-state-service.ts`), and serves it to every other reader
in the process and to the deacon. [GITHUB-STATE.md](GITHUB-STATE.md) has the cadence,
what an unknown answer means, and how to switch it off.

- **Routes:** `GET /api/github/pull-requests/:owner/:repo/:number[/wait]`,
  `GET /api/github/pull-requests/by-issue/:issueId` and
  `GET /api/github/ci/:owner/:repo[/wait]` answer from the store and the
  commit ring, and with `github_reader.mode: off` from the existing listing.
- **Events:** `github.pr_state_changed` carries one pull request's complete view and
  `github.ci_state_changed` one branch's CI. Both are in-memory only (`emitOnly`,
  never stored, never replayed).
- **Lists of tickets that are still read (PAN-7690):** `issues.read_progress` carries all of them, and
  `ticketsBeingRead` holds them in the read model and the snapshot. In-memory only as well. A place that
  shows tickets says it with `components/tickets-being-read/`; see
  [GITHUB-STATE.md](GITHUB-STATE.md#the-budget).
- **Read model:** `githubPrs` holds the open pull requests by `<host>/<repo>#<number>`,
  at most 200, newest first. A finished one leaves it.

## Plan usage (PAN-6054)

The lower-left plan-usage widget shows Claude and Codex subscription limits.
User docs: `features/usage.mdx`.

- **The service.** `src/dashboard/server/services/plan-usage-service.ts` keeps
  one `PlanUsageSnapshot` (`packages/contracts/src/plan-usage.ts`) for
  `claude:native`, `codex:native` and every enabled `claude`/`codex` CLIProxy
  pool account. A 15 s `setTimeout` chain polls three source units (Claude
  OAuth usage, ChatGPT wham usage, `readPool()`), each with its own 10 s timeout,
  backoff (30 s × 2ⁿ⁻¹ up to 15 min, never shorter than `Retry-After`) and
  `usage.refresh_minutes` schedule, and pauses upstream polls while idle (no
  client interest for 30 min, no running agent, no active conversation). A 429
  holds the unit's `retryNotBefore` (`plan-usage-records.ts`) for its whole
  backoff — `UnitOutcome.throttled`, set only on an actual HTTP 429 — so
  `markPlanUsageDue` and a manual refresh cannot read it sooner than that
  (PAN-6606); every other failure keeps only `Retry-After` as the hard floor,
  so a saved key, source edit or access change still reads at once. Manual
  refresh (`refreshPlanUsage({ manual: true })`) enforces this failure backoff
  on every unit, native `claude`/`codex`/`pool` included, not only the S2
  `collector:`/`hub:`/`http:` units below. Each unit's readings
  and schedule survive a dashboard restart (PAN-7440,
  `services/plan-usage-kept.ts`): they are kept in `kept-starts.json` under a
  hash of the unit, its usage access and its login (Claude's email, Codex's
  account, a source's URL). A start publishes them first and then reads only
  what is due; a `Retry-After` and the 6-hour wait of a refused login hold.
  Another login or a withdrawn access restores nothing. The file is 0600 and
  holds account emails, never a token, key or URL. Parsers
  live in `src/lib/plan-usage/` (`claude.ts`, `codex.ts`); the pool reader uses
  the same parsers. After each pool read the service applies reset-first routing
  to that same reading (`applyPoolRouting`) and stores it (`setPoolSnapshot`),
  so the old routing controller is no longer started. With no client
  interest for 30 min it reads the pool upstream only when routing needs it (a
  provider with 2+ enabled accounts); pool accounts that duplicate a native
  login (`codex-primary.json`, or the native login's email) are never read
  upstream and take the native reading instead. The active-work answer used by
  the idle check is reused for 60 s. It starts from
  `startCliproxyWatchdogForDashboard` in `routes/cliproxy.ts` on host
  dashboards (`main.ts` is untouched).
- **No emails in the snapshot (D-16).** `pan.getSnapshot` needs only
  `read:state` and the event stream `read:events`, so phones, bots, connectors
  and agent tokens see the read model. The service therefore publishes only a
  redacted snapshot: `email` is null on every account and email-shaped text in
  pool-account keys and labels (CLIProxy names its logins
  `<provider>-<id>-<email>.json`) is masked, `activeAccountKey` with the same
  rule. Emails stay in the dashboard process and only the admin-only
  `GET /api/plan-usage/emails` (deliberately not in `ROUTE_SCOPES`) returns
  them, for the drill-in's reveal-on-click.
- **The event.** `plan_usage.changed` carries the (email-free) snapshot and is emitted
  only (`emitOnly`, never stored, never replayed), like `github_quota.changed`,
  whenever the snapshot changes apart from `generatedAt`; each source emits as
  it settles, so a slow pool read never delays the native chips. The read model
  and `DashboardSnapshot` carry it as `planUsage`; the frontend reads it with
  `selectPlanUsage` and never polls (it posts `/api/plan-usage/refresh` on
  mount and from the refresh button).
- **Routes.** `GET /api/plan-usage` (`read:state`) and
  `POST /api/plan-usage/refresh` (`operate`, at most one read per source per
  60 s, never inside a `Retry-After` wait) return that email-free snapshot.
  A page that opens posts it with `?opened=1`: then a source read in the last
  5 minutes is not read again, so several tabs opened together do not each ask
  the providers (PAN-7177).
  `pan usage` and the `get_plan_usage` MCP tool read the GET route.
- **Live drops.** Other processes write small JSON files to
  `~/.overdeck/cache/plan-usage/live/` (`src/lib/plan-usage/live-drop.ts`):
  `statusline.cjs` writes Claude Code's stdin `rate_limits` to
  `claude-statusline.json` (direct logins only, at most every 15 s) and the Codex
  app-server host writes each `account/rateLimits/updated` to
  `codex-<agentId>.json`. The service ingests fresh drops (under 15 min old) on
  every tick and also merges live Codex rollout `token_count.rate_limits`
  (scanned at most once a minute). A live window older than the stored one is
  ignored (PAN-8081, `isOlderWindow`): its reset time is more than 60 s earlier,
  or within 60 s of the stored one with a lower percentage, because a status
  line that redraws without a request repeats its session's last response. A
  later reset time is taken, also when the value is lower. Two direct paths
  skip the rule, because they carry the provider's answer of that moment: the
  usage poll, and `codex-reset-credit.json` from the Codex account read. After
  each successful Claude OAuth read
  only — a failed read never overwrites it — the service writes the raw body
  to `~/.overdeck/cache/plan-usage/claude-native.json`, and to
  `claude-native.ttl` its refresh interval plus 60 s. `statusline.cjs` (PAN-6606)
  reads only `claude-native.json`, at any age, labeling it `(stale)` past 15
  minutes; `claude-native.ttl` is compatibility data the server still writes
  for an older installed script and the current one no longer consumes. The
  script makes no usage request of any kind — stdin windows (zero included)
  take precedence over the cache, with an independently absent window left
  absent — so it is never a source of upstream request volume. Per-agent Codex
  drops older than 15 min are deleted.
- **Pool-account cooldowns (PAN-6606).** `src/lib/cliproxy-pool.ts` keeps two
  process-local, in-memory maps, never persisted or shared across processes:
  one per account (keyed by normalized management base URL, provider, name
  and `authIndex`), one per management-listing target (base URL only). A 429
  on an account's usage read, or on that target's `GET auth-files`, records a
  30 s-doubling-to-900-s deadline honoring a longer `Retry-After`; every
  `readPool`/`listPoolAccounts` caller skips the request until it clears and
  gets back the account's stored fixed error, never a fabricated fresh
  reading. This is a different scope from the unit floors above: one account
  going into cooldown never holds back another account or the whole pool, and
  neither cooldown map survives a dashboard or process restart.
- **Fixture mode.** With `OVERDECK_PLAN_USAGE_FIXTURE=<absolute path>` the
  service publishes that snapshot file (decoded with the contracts schema,
  source `fixture`) and makes no upstream call, also in a peer dashboard
  (`OVERDECK_DISABLE_DEACON=1`). UAT screenshots use
  `tests/fixtures/plan-usage/*.json`, written by `generate.mjs` there. Every
  PAN-6058 action answers from the fixture and touches nothing real: a switch
  or redeem is published with `publishPlanUsageOverride` (which the mount
  refresh keeps), restart answers empty lists, and sign-in and native swap
  answer 409. `.pan/uat/pan-6058/uat.mjs` drives such a dashboard.

- **S2 providers (PAN-6055).** Every snapshot lists the twelve providers in
  `src/lib/plan-usage/providers.ts` (Claude, Codex, Kimi Code, Grok, z.ai,
  OpenCode Go, Cursor, Copilot, MiniMax, DeepSeek, Antigravity, Muse), routed
  providers first (`provider-order.ts`), then one provider per HTTP source
  whose accounts name no known provider. Each non-S1 provider has a collector
  (`src/lib/plan-usage/<provider>.ts`, interface in `collector.ts`) run as unit
  `collector:<id>` by `services/plan-usage-collectors.ts`, with the S1 backoff
  and keep-good rules (`services/plan-usage-records.ts`). Hubs and HTTP
  sources are units `hub:<id>` / `http:<id>`: a hub read
  (`readPool({ baseUrl, managementKey, readGrok })`) never touches routing,
  and an HTTP source reads the bounded `HttpQuotaResponse` v1 body
  (`src/lib/plan-usage/http-source.ts`). Each source's own status is
  `getPlanUsageSourceStatus`.
- **Consent gate (PAN-6055 D-4).** `src/lib/plan-usage/access.ts`
  `accessGate` runs before a collector: `denied` gives `not_configured`
  "Usage access is off" and `ask` on a local reader gives `needs_consent`;
  neither reads anything. For Claude and Codex, `denied` skips the token read,
  poll, live drops, rollouts and the pool duplicate check, and the service
  writes `~/.overdeck/cache/plan-usage/claude-access-off`, which
  `statusline.cjs` honours.
- **Credential store (PAN-6055 D-1).** `src/lib/plan-usage/credentials.ts`
  keeps each key or source secret in its own 0600 file under
  `~/.overdeck/secrets/plan-usage/` (folder 0700), written to a `.partial`
  file and renamed. No route returns a value.
- **Admin routes (PAN-6055).** `routes/plan-usage-setup.ts`:
  `GET /api/plan-usage/setup`, `PUT /api/plan-usage/access/:provider`,
  `PUT|DELETE /api/plan-usage/credentials/:id`, `POST /api/plan-usage/sources`
  and `DELETE /api/plan-usage/sources/:id`. None is in `ROUTE_SCOPES` (admin
  default); every mutation needs the internal token or a trusted Origin and
  refuses bodies over 8 KiB. After a change the route calls
  `markPlanUsageDue` and waits (at most 20 s) for that unit's read.

### Accounts, switching and reset credits (PAN-6058)

The snapshot gains `resetCredits` and `needsSignIn` per account and
`preferredAccountKey` per provider (masked like `activeAccountKey`).
`tightestLimit()` in `packages/contracts/src/plan-usage-tightest.ts` is the one
"closest to running out" rule for `/m`, `/tightest` and the desktop tray.

- **Pinning.** `usage.preferred_accounts` (`src/lib/plan-usage/preferred-accounts.ts`
  writes it through the settings write queue) is read by `applyPoolRouting`
  (`pinnedPoolNames` → `planPriorities`). Codex's `activeAccountKey` follows the
  pin; Claude's never does, because Overdeck starts Anthropic models with the
  native login, never through CLIProxy. `refreshPoolNow()` re-reads the pool at
  once after a switch (it first waits for a pool read already running).
- **Affected conversations.** `services/plan-usage-affected.ts` maps each live
  conversation to the route its traffic takes (codex harness → codex-native;
  claude-code with an OpenAI model → codex-cliproxy; claude-code with no or an
  Anthropic model → claude-native) and lists those a Codex switch or swap
  leaves on the old account. A Claude change lists none, because those sessions
  take the new sign-in at their next request (PAN-8182). busy = not at a turn boundary. Only idle conversations are
  restarted (`restartConversationSession`, extracted from restart-all).
- **Codex reset credits.** `src/lib/plan-usage/codex-account-rpc.ts` starts a
  short-lived `codex app-server` (initialize plus one account request, 20 s,
  always stopped; no thread or turn) against the native `CODEX_HOME`. Its
  default manager refuses to spawn under Vitest. `services/plan-usage-reset-credits.ts`
  keeps the credits overlay (leaf state in `plan-usage-reset-credits-state.ts`),
  bound to the login identity it was read for, read at most every 5 minutes
  when `POST /api/plan-usage/refresh` runs and again after a redeem (never on
  the background timer); the rate limits from the same read become live drop
  `codex-reset-credit.json`. `redeemCodexResetCredit` runs one redeem at a time,
  at most one `consume` per idempotency key, refuses a changed login before
  consuming, stores nothing after a transport failure (so the retry reuses the
  key), and re-reads at +1/+3/+7 s after `reset` or `alreadyRedeemed`.
- **Claude reset credits.** `CLAUDE_OAUTH_USAGE_URL` carries `?cedar_ember=1`;
  `parseClaudeResetCredits` reads the grants, always `redeemable: false`.
- **Routes.** Every mutation is admin-only: deliberately absent from
  `ROUTE_SCOPES`, so agent (`operate`), conversation (`approve`), phone and
  connector tokens are refused. Each also needs a trusted Origin (or the
  internal token) and answers 409 on a peer dashboard (service not running
  here and no fixture).

  | Route | Scope | What |
  | --- | --- | --- |
  | `POST /api/plan-usage/accounts/switch` | admin | Pin an account (`accountKey: null` clears it), re-read the pool, list `stillOnOld`. |
  | `POST /api/plan-usage/accounts/restart-sessions` | admin | Restart the named idle conversations; report busy, gone, failed. |
  | `POST /api/plan-usage/accounts/sign-in` | admin | Open a `reauth-` terminal running a fixed login command (`startAuthTerminal` in `codex-auth.ts`); sets the one-time terminal cookie. |
  | `POST /api/plan-usage/accounts/native-swap` | admin | `begin` remembers the CLI login identity in memory; `finish` answers `changed` and `stillOnOld`. |
  | `POST /api/plan-usage/reset-credits/redeem` | admin | Redeem one Codex credit for `codex:native` with an idempotency key; 409 changed login, 504 `retryable`. |
  | `GET /api/plan-usage/machines` | admin | This machine's snapshot and each linked machine's, read on demand with `GET /api/plan-usage?passive=1` (2.5 s); no timer, no cache. |
  | `GET /api/plan-usage/tightest` | `read:state` | `{ generatedAt, tightest }`; records no client interest (the desktop tray polls it once a minute). |

  `GET /api/plan-usage?passive=1` answers the snapshot without recording client
  interest, so another machine's read never keeps this poller awake.

### Claude account switch (PAN-6352)

After a `/login` to another Claude account, a running Claude Code pane sends
its next request on the new sign-in, because Overdeck launches Claude Code
with `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` (`claudeLaunchEnv` in
`src/lib/terminal-backends/launch.ts`, spread last into `launchAgentPane`'s
`startAgent` env). Such a pane is healthy, and nothing restarts it. Measured
with Claude Code 2.1.358 and 2.1.337 (PAN-8182, `.pan/drafts/PAN-8182.md`).
The exceptions:

- a pane without the variable: its turn is refused ("This session belongs to
  another account", `apiError: "stored_login_refused"` in the transcript), or,
  when idle, the next message opens Claude Code's own menu;
- a pane with `CLAUDE_CODE_OAUTH_TOKEN` or its own `CLAUDE_CONFIG_DIR` keeps
  the account of that token or folder and is never refused.

Only a refused pane is "stranded" (PAN-8182):

- **Launch account stamp.** `launchAgentPane`'s `place()` calls
  `stampClaudeLaunchAccount` right before `startAgent`, for every
  `claude-code` pane: `writeClaudeLaunchAccount(agentId, readClaudeSignInIdentity())`
  writes `~/.overdeck/claude-launch-accounts/<pane>.json` =
  `{ accountUuid, organizationUuid, launchedAt }`, mode `0600`; a null
  identity removes the file instead. Failures are logged and never fail the
  launch (`src/lib/claude-account.ts`, `src/lib/terminal-backends/launch.ts`).
- **Detection.** `listStrandedSessions`
  (`src/dashboard/server/services/claude-account-sessions.ts`) unions the
  live agent and conversation inventories and lists a pane as `refused` when
  `isRefusedSinceLaunch` (`src/lib/claude-account.ts`) says so: the
  transcript's newest user or assistant record is a `stored_login_refused`
  refusal at or after the launch stamp, or at any time without a stamp. A
  stamp that names another account means nothing by itself. A module-level
  failure map adds `move-failed` rows (and a `lastError`) for a key the
  live inventory no longer lists.
- **Move.** `moveStrandedSession(key)` moves one row, and one move runs at a
  time: a conversation goes through `restartConversationSession` (a 10 s alive
  check after `'restarted'`); the sequencer runner and any other agent kind
  go through `stopAgent`/`resumeAgent` (the runner is never resumed). No timer
  moves a session: there is no queue and no refusal watcher. The failure map
  persists to `~/.overdeck/claude-account-moves.json` as `{ failed }`, mode
  `0600`, no uuid or email; a `queued` map in an older file is ignored.
- **Use triggers (PAN-6360).** A stranded session moves when it is next
  used. Every trigger calls `ensureOnCurrentClaudeAccount`
  (`src/lib/claude-account-use.ts`). In the primary dashboard,
  `startClaudeAccountUseTriggers` (started from `main.ts`) registers
  `moveStrandedSessionForUse` as the mover. It looks the key up in the 5 s
  cached list (on a miss it re-reads that one session's transcript, and scans
  again only if that ends in a refusal), waits at most 30 s for a running move, then calls
  `moveStrandedSession(key)`. A moved conversation must
  show its composer (`waitForClaudeResumeSurface`) before anything is typed.
  Other processes ask the dashboard over HTTP, but only when the agent's own
  transcript ends in a refusal (the same `isRefusedSinceLaunch`); a key
  without agent state counts as not refused. A move runs inside `runInsideAccountMove`
  (an `AsyncLocalStorage` flag), so a delivery made by the move itself never
  starts another. The three triggers:
  1. composer send: `deliverConversationMessage`
     (`src/lib/overdeck/conversation-message.ts`), before any pane work; a
     failed move answers 502 `not-delivered`, so the composer offers Resend;
  2. agent messages: `messageAgent` (`src/lib/agents/messaging.ts`), before
     the live-pane delivery, covering `pan tell` and pipeline feedback; a
     failed move queues the text to mail. `deliverAgentMessage` is not hooked,
     because its fan-out callers would move several sessions at once;
  3. pipeline resume: `resumeAgent` (`src/lib/agents/resume.ts`) moves a live
     stranded pane instead of refusing it as healthy. Review dispatch and the
     warm-idle reap already relaunch on the current sign-in.
- **Routes.** `GET /api/plan-usage/accounts/stranded`,
  `POST /api/plan-usage/accounts/move-stranded` (`{ keys: [string] }`,
  exactly one key; anything else answers 400, PAN-8182) and
  `POST /api/plan-usage/accounts/move-for-use` (`{ key, trigger }` →
  `{ outcome, error? }`, PAN-6360) are all admin-only — deliberately
  absent from `ROUTE_SCOPES` — and need a trusted Origin or the internal
  token; a concurrent move-stranded answers 409. None depends on the
  plan-usage service above.
- **Chip (PAN-6362).** `ClaudeAccountBanner.tsx` polls the GET every 15 s and,
  while any session is listed, renders the app bar's **Old account · N**
  exception chip; its popover holds the sentence "N sessions are blocked on the old
  account. Each moves the next time it is used." and one row per session (the PAN-6359 link, the error
  note, and a per-row **Move now** posting `{ keys: [key] }`, PAN-6360). The
  same list renders as the **Old Claude account** section of the health
  popover, so phones (where the chips are hidden) still see it. There is no
  full-width banner. Each listed row is a link (PAN-6359): a conversation
  opens `/conv/<conversationId>`, an agent opens its issue view
  `/issues/<issueId>`, an agent with no issue (the sequencer runner) opens
  its own conversation, and a row with no target opens `/agents`. The
  server fills `conversationId` and `agentId` on every row, including
  move-failed rows, which resolve them from the key at read time; the
  persisted move file is unchanged. Links go through
  `decisionSubjectPath`/`navigateToDecisionSubject`, because `AppChrome`
  renders outside `DeckNavigationProvider`.

## Usage page (PAN-6056)

`/usage` (`components/usage/UsagePage.tsx`) shows plan Limits, Cost and Tokens.
User docs: `features/usage.mdx` ("The Usage page") and `features/costs.mdx`.
`/costs` is a legacy path: `LEGACY_REDIRECTS` in `App/routes.ts` rewrites it to
`/usage?metric=cost`, and `main.tsx` runs `normalizeCurrentRoute()` before the
root renders so App's first tab is already `usage`.

- **Limits** reads the read-model `PlanUsageSnapshot` (no fetch of its own) and
  asks for a refresh at most every 5 minutes on open. Pooled bars weight each
  account by `capacityWeight` (`packages/contracts/src/plan-capacity.ts`,
  re-exported by `src/lib/plan-usage/plan-capacity.ts`); the math is
  `components/usage/limits/poolMath.ts`.
- **The usage ledger** (`src/dashboard/server/services/usage-ledger.ts`,
  `getUsageLedger()`) is the only source of Cost and Tokens. It also serves
  `GET /api/costs/summary` through `services/cost-summary.ts` (PAN-6894). It reads
  `~/.overdeck/costs/events.jsonl` once, then only the bytes appended since the
  last `catchUp()`, in async 1 MiB chunks; an inode change or a file shorter
  than the offset drops every row and rescans. Rows are per UTC hour ×
  provider × model × issue × agent × session × `accountKey` × `storedPriced`
  (stored cost above 0) × `advisor` (calls to an advisor model, PAN-7459), kept 91 days; an hour that contains a local midnight
  (half-hour time zones) is split into two rows, one per local day, so
  "today" is exact there too; a line without a parseable `ts` lands in
  hour -1, which every period counts. It does not
  de-duplicate request ids. Building `usageRouteLayer` starts the first scan.
  The rows are kept over a restart in `usage-ledger.json` beside the archive (PAN-7176), written after a full read
  and every six hours. A start takes them over and reads only what was added since: 0.1 s instead of 5 s of CPU for
  1 GB. They count only for the same file (inode), when it is not shorter than the kept offset, the 4 KB before
  that offset are the same, and the time zone and the days to keep are. Otherwise, or with more than 16 MB unread,
  the database worker reads every line (`rebuildUsageLedger`), never the main thread, unless the worker fails.
  `KeptLedger.version` is 2 since PAN-7459: raise it when `fold` changes what a row holds.
- **Cache-write durations** (PAN-7459). A row's `cacheWrite1h` is the part of `cacheWrite` written for 1 hour, and
  `cacheWriteUnknown` the part of priced Claude lines that have no `cacheWrite1h` field. Above 0, after summing, the
  page says "At least this much" and marks the day with `≥`; `getCostForIssueAggregate` applies the same rule in SQL
  (`cost_events.cache_write_1h IS NULL`). A line with `correction: 'cache-ttl'` adds its `cost` and `cacheWrite1h`,
  takes `cacheWriteKnown` off `cacheWriteUnknown`, and counts as no request. A line with `correction: 'late-usage'`
  (PAN-7898) adds tokens and cost to an earlier request, or takes them out again, and counts as no request either.
- **Correction of past Claude cost** (`src/lib/costs/claude-cost-correction.ts`, PAN-7459). `costReconcileSweep` with
  `source: 'claude-correction'` runs after the transcript sweeps of a cost-reconcile tick, before the `claude-makeup` and
  `claude-double-count` steps, with every full sweep and while transcripts remain,
  for at most 30 s. Unlike the other sources the worker writes to both stores itself. It never rewrites an event: it
  adds the advisor calls, the requests of a recorded session that have no row, and one correction event per file, hour
  and identity, then fills `cache_write_1h` and `context_tokens` of the old rows, then saves the file state (path
  `claude-correction:<file>` in `cost_reconcile_file_state`, `claude-correction:last-line:<file>` for a subagent). A correction event's id depends only on the file, its
  start offset and the identity, so repeating a file adds nothing. But forks and some subagent transcripts repeat
  request ids of another file, and only the filled columns keep that file from correcting them again. So before its
  correction events are stored, a file gets a marker (`claude-correction-started:<file>`, with the bytes it read). A
  file that fails there ends the run, and the next run repeats it over the same bytes before it reads any other. A
  marked file that was deleted or rewritten cannot be repeated: the marker is dropped and an error is logged.
- **Usage that stands only on a later line** (`src/lib/costs/late-usage.ts`, PAN-7898). The same sweep takes the last line of
  a reply. When it has more tokens than the row, it adds the difference as the event `<request id>#late`; the unique id
  refuses a second one, whichever transcript repeats the reply. These events are no calls: the ledger
  goes by `correction`, and the breakdowns of one issue in `cost-sync.ts` by the id (`CALLS_SQL`, `correction-ids.ts`).
  Only the `calls` of the trigger-kept sums counts every row, because a sum is deleted when it reaches 0. The state key of subagent transcripts changed with it, so each was read once more. The ids of
  these events, and of advisor calls of subagents whose request was already stored, go into `costs/late-usage.jsonl` (mode 600) before they are
  recorded. `pan cost remove-late-usage --write` adds an opposite event `<id>#removed` for each. In `CALLS_SQL` the opposite of an
  advisor call counts -1, so a call that was taken out is none, and that of a late event counts 0. `app_settings` keeps three keys:
  `late_usage` (sum and days for the notice), `late_usage_removed` (a person took it out, so the sweep adds nothing again) and
  `late_usage_unsettled` (events were recorded since the sum was made; the end of the next run makes it again from the events, or
  takes out what a running sweep still recorded after the removal). `GET /api/costs/summary` gives `lateUsage` to the notice of the Usage page.
- **Costs that no recorder wrote** (`src/lib/costs/claude-cost-makeup.ts`, PAN-7830). `costReconcileSweep` with
  `source: 'claude-makeup'` runs after the correction, with every full sweep and while sessions remain, for at most 30 s,
  until it answers `done`. It chooses sessions that an agent's `sessions.json` or `conversation_files` registered between
  2026-12-19 (0.97.0) and its first run on the machine and that have no row in `cost_events`, the oldest first. The
  `app_settings` row `claude_cost_makeup` keeps the first run, the sessions that were started and not finished, what was
  added, and `done`. It writes with `recordCostEventsOnce` (`cost-batch.ts`): the archive lines and the rows under one
  database lock. The recorder stores its row before its archive line, so both can work on the same transcript.
  `GET /api/costs/summary` gives the earliest day as `madeUpSince` to the notice of the Usage page.
- **Replies that were counted twice** (`src/lib/costs/double-count-correction.ts`, PAN-7841). `costReconcileSweep` with
  `source: 'claude-double-count'` is the last step of a tick, with every full sweep and while sessions remain, for at most
  30 s after it has read the archive, until it answers `done`. It looks at entries without request id and source, in groups
  with the same session, model and four token counts within one second. A group is one reply when the transcripts of the
  session have exactly one message with these counts and at least as many lines (`double-count-proof.ts`); all entries but
  the first then go. An entry of `pan cost backfill` (source `reconciler:…`), which stored the first reply of such a session
  once more until PAN-7848, goes when the recorder has an entry with the same counts, exactly one message has them, and the
  transcripts are whole: not changed for an hour, not cut off, every line readable, and with the counts of every entry of the
  session. The time does not matter there: the recorder stored that of its hook, up to a minute later. For each session: copy to `costs/double-counted.jsonl` (mode 600) and `fsync`; delete the rows in small
  paced transactions; overwrite the archive lines and the line break before them
  **in place with spaces**; add a finished line. After a stop or an error, which ends the run, the next one
  repeats an unfinished session from its copy. `app_settings` keeps `double_count_correction`.
- **Archive lines can end with many spaces** (PAN-7841). A new file with a rename would lose lines that a recorder appends
  meanwhile, because recorders take no lock. In place the inode, the size and all offsets stay, and no blank line appears.
  A reader that keeps sums of what it has read must compare `doubleCountedMark()` (`double-counted-file.ts`), taken
  before it reads: the usage ledger and `timelapse/spend-index.ts` do.
- **Routes** (`routes/usage.ts`, scope `read:costs`): `GET /api/usage/spend
  ?period=today|24h|7d|30d|90d&providers=&machines=` folds priced ledger rows with
  `src/lib/costs/usage-rollup-totals.ts` and `usage-rollup-breakdowns.ts`
  (answer built in `services/usage-spend.ts`); the today, 7d and 30d totals equal the
  summary route's today, week and month. An older linked machine answers `today` with 400 and is left out of the totals by name. `machines` naming linked machines merges
  their answers (`services/usage-fleet.ts`, 5 s per peer, `coverage` per
  machine; a 404 is `unsupported`), and needs an `admin` credential (PAN-6288,
  checked in the handler): the route's own scope, `read:costs`, covers this
  machine only. `GET /api/usage/window-issues
  ?accountKeys=&since=&limit=` ranks the issues plan accounts served since a
  window began (Limits cards' "Used by").
- **Read-time pricing** (`src/lib/costs/read-pricing.ts`, `effectiveCost`):
  a `usage.model_prices.<id>.map_to` mapping, then an `input`/`output`
  override, then a stored cost above 0, then a price-table row (stored cost
  kept), then LiteLLM (`src/lib/costs/litellm-prices.ts`, 24 h cache in
  `~/.overdeck/cache/litellm-prices.json`, fetched only after an unpriced read),
  else unpriced. The model id has `oai@|cx@|go@` stripped. Computed cost is
  linear and unrounded so an aggregate row prices like its events. The summary
  route and `readLocalUsage` use the same function. Overrides are saved through
  `PUT /api/settings` (`usage.model_prices`, validated in
  `src/lib/settings-api-usage.ts`).
- **Account attribution.** Every cost event carries `accountKey`
  (`src/lib/costs/account-key.ts`): `claude:native`, `claude:pool`,
  `codex:native`, `codex:pool`, `api` or `unknown`; legacy events have none.
  The Claude Code hook and background-AI calls decide it from the env
  (`accountKeyFromEnv`); collectors use fixed rules (Claude reconciler
  `unknown`, Codex `codex:native` (`api` with an API key in the agent's Codex home), Pi `openai-codex` `codex:native`). It is
  stored as `cost_events.account_key` and kept by every copy
  (`toCostArchiveEvent`, both `toOverdeckCostEvent`, `insertCostEvent`,
  `CostWriter.record`). The four plan keys drive the PLAN badge.

## Composer resize divider (PAN-6670)

`chat/ComposerResizeFrame.tsx` wraps `ComposerFooter` in `ConversationView` and renders
the shared `ColumnDivider` (`frame/columnDividers.tsx`) on its top edge when
`acceptsInput(conversation)` is true. The height lives in `chat/composerHeight.ts`, a
`useSyncExternalStore` store over `localStorage['overdeck.ui.composerEditorHeight']`
(integer px; no key = auto-size; double-click removes it). The frame applies it through
`--composer-editor-height` and `data-composer-height`. The CSS in `command-deck.module.css`
applies it only at `min-width: 640px`, and only inside the frame, so the Home and subagent
composers keep auto-size. Limits: at least 60 px (the `.composerEditor` min-height); the
frame at most 70% of the conversation view. The clamp runs at render from a
`ResizeObserver` measurement and never rewrites the stored value. The divider's
`aria-valuenow`, `aria-valuemin` and `aria-valuemax` are absent until that first
measurement. The frame sets `data-composer-height-restored` from the first render
after it, so the applied height is final for the current layout. E2e specs wait on
that attribute before reading the limit (PAN-7014). The divider is above
the editor, so its drag and arrow signs are the inverse of the left column's.
`MessagesTimeline`'s pin observer also watches the scroll container, so a pinned
transcript stays at the bottom when the composer grows.

## Pages lay out for their own width (PAN-7060)

A routed page never uses a window breakpoint (`sm:`, `md:`, `lg:`, `xl:`,
`min-[Npx]:`). PAN-6977 keeps the page at least 480 px wide in windows 900 px
and wider, but a wide window with a narrow page is still the worst case for a
window breakpoint: every such breakpoint still matches the wide window, so a
layout chosen from the window — not from the page's own width — draws wrong
beside the side panels. The fix reads the page's own width instead, through
`@tailwindcss/container-queries` (0.1.1, min-width variants only — there is no
`@max-[…]`).

To add one: give the page's own root a size container, `@container/<name>` in
its class list (one container per page, not one shared container on `<main>`);
name every variant that reads it, `@[Npx]/<name>:…`, since an unnamed variant
reads the nearest container and these components nest
(`components/Agents/directory/DirectoryDetail.tsx` is the pattern). Write the
base class as the narrowest layout and add the wider one with the variant: the
plugin has no max-width form to invert that order. A size container's own
automatic minimum size still follows its content unless something along the
way sets `min-w-0` or a plain (non-percentage) `min-width`; a percentage-based
`min()` inside a flex item's `min-width` is treated like `auto` for that
automatic sizing in this Chromium build and leaks the content's full width
upward, so prefer a plain pixel floor (PAN-7060, BookHeader's book-name
column).

A container cannot query itself: a variant on the element that carries
`@container/<name>` reads the next container up, or nothing. Put the container on
an element outside the one whose classes change. `UsagePage` has a wrapper `div`
for this alone.

| Container | Breakpoints |
| --- | --- |
| `home` (Home) | 640, 760 px |
| `home-composer` (the Home composer card; `command-deck.module.css` and `@[570px]/home-composer:`) | 570, 740 px of card width |
| `orders` (Order books, a part of Backlog) | 600, 900, 1280 px |
| `book-issues` (an order book's issue list, also in the Flywheel rail) | 640, 760 px |
| `flywheel` (Flywheel page) | 840 px |
| `strip` (the issue pipeline strip) | 480 px |
| `health` (Health page) | 400, 600, 720, 1000, 1360 px |
| `sessions` (Conversations page) | 640, 960 px |
| `usage` (Usage page) | 640, 768, 900, 1024 px |
| unnamed (Settings column) | 448, 512, 576, 672, 896 px |

**Settings** (PAN-7606) is one column of many sections, so its container is the
column itself, unnamed, and `primitives/settingsColumn.module.css` styles it.
The stylesheet selects Tailwind class names on purpose, so that a row added
later is right too:

- A settings row (`flex justify-between`: a text beside a control) wraps when
  its text would get less than 9rem. That needs no breakpoint.
- Below 896 px of column width a table is a list: each row is a wrapping line,
  and a `<td>` with `data-label` shows that label. Give a new column whose value
  does not explain itself a `data-label` with the text of its header. Hide a
  header's text with `<span className="sr-only">` inside the `<th>`, not with
  `sr-only` on the `<th>`.
- The size cap `max-width: 100%` stands in `:where()`, so it has no specificity
  and `max-w-[200px]` on a control still wins. Without that, selects grow from
  200 to 367 px on a wide page.
- A name that shares a line with controls keeps its longest word: do not give
  it `min-w-0`, or the column's `overflow-wrap: break-word` splits the word.

One place measures in JavaScript instead, with `useHostWidth()` from
`components/frame/sidePanelFit.ts`, because CSS cannot decide there (PAN-7112).
The session list on Conversations gives its virtualizer a row height:
one line of 36 px from 900 px of list width, two lines of 54 px below it. The
virtualizer caches heights, so `SessionTable` calls `measure()` when the list
crosses that width; without it the rows overlap. The hook returns 0 until it has
measured, and 0 counts as wide.

Prove a page at every width with `tests/fixtures/page-sweep.ts`: `sweepPage`
sets the page's own `<main>` to each of `PAGE_WIDTHS` (1656, 976, 736, 480,
375, 360) inside a much wider `SWEEP_VIEWPORT` (2256 px) — the side panels'
own narrowest case — and `pageProblems` lists what overflows inside a root
(`main` by default; pass another selector to check the issue drawer's
`<aside>` instead). Every spec that uses it passes `viewport: SWEEP_VIEWPORT`
and `launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] }`, because
headless Chromium hides scrollbars otherwise, which would shift every
breakpoint. See `tests/pan-7060-orders-width.spec.ts`,
`tests/pan-7060-flywheel-width.spec.ts`, `tests/pan-7060-issue-tab-width.spec.ts`,
`tests/pan-7060-health-width.spec.ts`,
`tests/pan-7112-conversations-width.spec.ts`, `tests/pan-7112-usage-width.spec.ts`,
`tests/pan-7112-backlog-width.spec.ts`,
`tests/pan-7606-settings-width.spec.ts` and
`tests/pan-7607-home-width.spec.ts`. An empty or loading page sweeps clean,
so assert the seeded rows before the sweep. The sweep also cannot see rows that
overlap or a name cut to a few letters: check those in the spec itself.

## Which project is open (PAN-7679)

The server knows which projects the visible dashboard pages name, and when a person last used each
project. `src/dashboard/server/services/open-projects.ts` holds the open projects in memory
(`listOpenProjects(nowMs)` answers `{ key, sinceMs }[]`); `project_personal` in `overdeck.db` holds the
stars, the last use and the sleep, `project_tags` the tags and `project_filters` the saved filters
(`src/lib/overdeck/project-personal.ts`, the only door to the three tables). Everything is keyed by registry
key. Nothing here asks another host for anything, with one exception: a note that opens a resting project
(see "The page Projects, and projects that sleep" below).

| Route | Scope | Body |
| --- | --- | --- |
| `GET /api/registered-projects/personal` | `read:state` | none |
| `POST /api/registered-projects/personal/star` | `approve` | `{ key, starred }` |
| `POST /api/registered-projects/personal/open` | `approve` | `{ page, seq, projects, used }` |
| `POST /api/registered-projects/personal/change` | `approve` | `{ keys, change }`, 1 to 1000 keys |
| `POST /api/registered-projects/personal/filters` | `approve` | `{ save: { name, condition, tags, text } }` or `{ remove: id }` |

All answer `{ stars, lastUsed, open, asleep, tags, filters }` for registered projects; `change` adds `changed`,
the keys that it changed. A conversation agent's token holds
`approve` too, so all writes also ask for a person's credential (`isPersonCredential`): a dashboard
session, a paired device or a paired phone. Every other credential gets 403.

**What a page names.** A surface adds a claim while it is mounted (`useOpenClaim`,
`src/dashboard/frontend/src/lib/openProjects.ts`). The page names the union of its claims, at most 20
projects, while the document is visible. It does not need focus: a page on a second monitor is open.

| Surface | Claim |
| --- | --- |
| The deck (`CommandDeck/index.tsx`) and a tab in its own window (`StandalonePaneRoute.tsx`) | The deck's project |
| The workspace view (`WorkspaceView.tsx`), only for a folder without an issue (PAN-8030) | Its project |
| An issue (`IssueDrawer.tsx`, `MobileIssueSheet.tsx`) | The issue's project |
| A conversation panel on screen (`conversationReadReports.ts`), in the deck, a pop-out or on the phone | The conversation's project |

All projects, No project, Home, Settings, a project filter on a Work page, a hover and the project name in
the left column of another page claim nothing. A new surface that shows one project adds its own claim.

**What counts as used.** Only input on the page: a pointer press, a key or the wheel, at most 5 s before
the project opened or at any time while it is open. It counts for every project the page then names.
Selecting, restoring and loading alone do not count, so a direct link counts at the first input.
`useUiCommands` forgets earlier input before it acts, so `pan open` from an agent never counts by itself.

**Rhythm.** `ProjectOpenSync` reports at once when the set or the visibility changes and at the first use
of an open project, then every 40 s while the page names something. A page that hides or closes sends one
note with no projects. The server drops a page after 90 s of silence, so a restarted server knows all open
projects again after at most 40 s. `seq` counts up for each page, and a note that arrives after a later one
is ignored. After a 401, 403 or 404 the page stops reporting until it loads again.

The notes are plain HTTP and not a `pan.*` stream. A new page status stream counts as a page opening
(`page-open.ts`), which wakes the GitHub reader, and an older server ends every stream of a newer phone app
that calls a method it does not know.

## The page Projects, and projects that sleep (PAN-7684)

`/projects` (`pages/ProjectsPage.tsx`, `components/projects/`) lists every project of the deck. It joins what
the dashboard knows anyway: the read model, the personal body, `GET /api/registered-projects/freshness` and
`GET /api/registered-projects/news`. Each is one request for all projects, asks no other host, and is not sent
again for a filter. The page makes no open claim, so 500 projects on it cause no check. `lib/projectFilter.ts` holds the filters, their
order and their form in the address (`?show=needs-me&tag=payments&q=…`). The table mounts only the rows near
the window, and keeps its order while the pointer or the focus is in it.

**Several at once.** `useChangeProjects` (`lib/projectPersonal.ts`) sends one `change` for all selected keys, in
one transaction on the server. Undo sends the opposite for `changed` only. No action there merges, closes or
deletes.

**Sleep.** `asleep` in the personal body is what the person said. Whether the project **rests**, that is, is left
out of all periodic checks, is worked out by `src/dashboard/server/services/project-sleep.ts` and asked through
`src/lib/projects/resting.ts`. `sleep` in the freshness body says both: null for an awake project, else since when,
and in `stillRuns` what keeps it checked. The rule, every loop that uses it, and how the Deacon gets the list are in
[GITHUB-STATE.md](GITHUB-STATE.md), "Sleeping projects (PAN-7684)".

**Opening a resting project checks it once.** The note that names it looks at the sleep again and then starts the
same refresh as **Refresh now**, without waiting for it, unless its facts are younger than 60 seconds. This is the
one case in which an open note asks another host. Later notes find the project awake (`on-screen`) and ask
nothing. The project rests again after the page is gone.

## What changed since you were there (PAN-7685)

The project page, the switcher and both Homes say how many pull requests merged since the person was last
there, that the default branch is failing, and how many pull requests wait for a review. Everything is
counted from what this machine already knows: reading or storing it asks no other host, does not count as a
page opening and does not wake the GitHub reader. It is for display only; no decision, merge or review reads it.

| Route | Scope | What it does |
| --- | --- | --- |
| `GET /api/registered-projects/news` | `read:state` | All registered projects, counted from the last look. Writes nothing |
| `GET /api/registered-projects/news?project=<key>` | `read:state` | One project, counted from the look before this visit, with at most 20 merges and 20 reviews. 404 for an unknown key |
| `POST /api/registered-projects/news/seen` | `approve` | Stores a look, body `{ key, seenToMs }`. Only a person's credential, as for the stars |

`src/dashboard/server/services/project-news.ts` answers both reads and reads each source once, also for 500
projects. The shape is `ProjectNews` in `packages/contracts/src/project-news.ts`.

**Projects of others (PAN-8099).** `ofOthers` is true when GitHub said for every repository of the project that
the `gh` user cannot push ([GITHUB-STATE.md](GITHUB-STATE.md), "The pulse"). The server sends only that, and
absent means own. The browser judges the star (`useQuietNews` in `frontend/src/lib/projectNews.ts`), from the
stars it already has, so a click works at once; until they are loaded no project has one. Of others and without a
star, a list says only the reviews, the project page starts with the owner and says a failing branch in the
neutral colour, the CI word in the header is neutral, the facts line hides a failed CI, and the page Projects
counts neither a failing main nor new merges. With a star everything is as for an own project. The entries of the
red-main patrol are ignored for a project of others, because the patrol only shows it.

**Two clocks.** `project_seen` in `overdeck.db` (`src/lib/overdeck/project-seen.ts`, the only door to the
table) holds one row for each person and registry key. `looked_at` is the server time of the look and decides
what one visit is. `seen_to` says up to when the answer on the screen was complete, and merges are counted
from it: a merge at 10:00 that GitHub confirms at 10:05 is still new for a person who looked at 10:02. It
never moves back and is never after the server time. The person is `operator` today, because a teammate does
not reach these pages.

**A visit** ends 30 minutes after its last look. The first look of the next visit copies both clocks to
`before_at` and `before_to`, and the project page counts from those while the visit lasts. So its news stays
over a reload, a second tab and a server restart. The lists count from `seen_to`, so a project goes quiet
there as soon as the person has looked.

| Fact | Source | What it cannot see |
| --- | --- | --- |
| Merges | The finished pull requests of the local GitHub state (`gitHubLocalStateForDisplay()`) | Commits without a pull request, and what lies further back than the list |
| More merges | `delivery_timelines`, only when that list does not reach back to the look | Merges that Overdeck did not make |
| Reviews | The open pull requests of the same state: no draft, not approved, a review requested or required, and no branch that Overdeck's own pipeline reviews | From whom the review is wanted |
| Default branch | The browser: `ciByProjectKey` and the red-main rows. `quietMain` mutes a red branch that Overdeck leaves alone | A repository without CI |

**How far back the merges are complete.** GitHub is asked for the 30 finished pull requests changed last, and
a row is kept for 7 days. So a list is complete for 7 days, and with 30 rows or more only back to the
`updatedAt` of its 30th newest row. It proves nothing when the repository is unread, when GitHub confirmed it
more than an hour ago, or when all lists together hold `MAX_PR_RECORDS` rows. Then `merges.atLeast` is true and
the count is a lower limit; `knownFromMs` says from when on it is right, if anything is. Accepted: more than
30 merges while the machine was offline can be counted short.

## Browsing an organization (PAN-7686)

`/projects/browse` asks three routes, in `src/dashboard/server/routes/github-organizations.ts`:

| Route | Scope | Input |
| --- | --- | --- |
| `GET /api/github/organizations` | `read:state` | none |
| `GET /api/github/organizations/repositories` | `read:state` | `?org=&after=&archived=1&forks=1` |
| `POST /api/github/organizations/star` | `approve` | `{ id, owner, starred }` |

Agents, linked machines and team members hold these scopes too, and the lists show what the operator's own
GitHub account sees. So all three also ask for a person's credential (`isPersonCredential`), and every other
one gets 403. The star route asks GitHub nothing. When the page asks GitHub, as whom, and why nothing is kept:
"Browsing an organization" in [GITHUB-STATE.md](GITHUB-STATE.md).

## Left column (PAN-5293, PAN-7480)

One left column, `components/frame/LeftColumn.tsx`, stands beside every desktop
route, not only the Command Deck. It is a flex row of two parts: the **menu**
(`LeftMenu.tsx`) and the **list column** (`left-column-lists`), which holds the
project line and two lists, Conversations and Issues. The approved mockup is in
`docs/design/pan-7480/`.

### Layout

`App.tsx` renders the top bar (`AppChrome`) across the full window width. Below
it, one row holds the left column and then the routed page. `CommandDeck`
renders only its content area, full width: it has no column of its own and no
feed column. The app root, `#root` and the phone shells (`.app-viewport-shell`,
`MobileApp`, `ShellApp`) size to `--app-height`/`--app-offset-top`, written from
`window.visualViewport` by `useVisualViewportVars()` (`lib/visualViewport.ts`,
PAN-5585), so the iOS keyboard does not push the header off-screen; the app
root pads `env(safe-area-inset-top)`.

- **Widths.** The menu is 52 px of icons, or 204 px with names. The list column
  is 350 px by default and drags between 200 and 480 px on its right edge. The
  column never takes the page below 480 px (PAN-6977): its `max-width` is
  `calc(100vw - 480px)`, and as a drawer `calc(100vw - 48px)`, so a strip of
  scrim stays to tap; the list column gives way, the menu does not. The
  constants and readers live in `components/frame/sidePanelFit.ts`;
  `savedLeftColumnWidth()` returns both parts together, because the Activity
  feed decides from it whether it fits.
- **Folded lists.** `[` (shortcut `frame.collapse`) folds the list column away.
  The menu stays, and then starts with the project mark (the switcher) and New
  conversation, which `LeftColumn` hands to it as `head`.
- **Drawer.** Below 900 px (`matchMedia('(max-width: 899px)')`) the column is a
  drawer and is hidden by default. The **Open navigation** button sits at the
  left of `AppChrome`'s app bar (shown only below 900 px) and dispatches
  `OPEN_LEFT_COLUMN_EVENT` (`overdeck:open-left-column`), which `LeftColumn`
  listens for. The column hides with a `hidden` class, not the `hidden`
  attribute, because Tailwind's `flex` would override it. The overlay closes the
  drawer, and so does any navigation: a change of route, project, selected
  conversation or selected issue. The drawer ignores the folded preference and
  has no resize handle. The menu's names lie over the list there, are not
  remembered, and close on a choice or on Escape before the drawer does
  (`useOverlayPanel` at level 2). See "Focus and Escape (PAN-7073)" under Work
  dock below.
- **Popups.** The menu clips and scrolls, and the project line and the tab bar
  are size containers, so every popup that belongs to them is portaled or
  `position: fixed`. `BesideMenu.tsx` places a card or a hint right of the menu:
  the "New: Bots" hint, the usage notices and "Configure usage tracking".

### What is saved

All keys are `localStorage`, per viewer, except the scroll positions.

| Key | Holds | For |
|---|---|---|
| `overdeck.ui.leftColumnWidth` | The list column's width | everything |
| `overdeck.ui.leftColumnCollapsed` | The lists are folded away | everything |
| `overdeck.ui.leftMenuOpen` | The menu shows names | everything |
| `overdeck.ui.leftColumnListsSplit` | Conversations' share while both lists show, 15 to 85 % | everything |
| `overdeck.ui.leftLists` | Tabs or both at once, folded parts, the open Merged and Workspaces groups | everything |
| the same key, `projects[<deck key>]` | The tab; Favorites, sections and Started by; the issue filter and the agents filter | one project |
| `overdeck.ui.leftListScroll` (`sessionStorage`) | Scroll position of each list | one project |

`lib/leftLists.ts` owns `overdeck.ui.leftLists`. A deck without an entry starts on
Conversations and takes its filters from the keys used before it
(`mc-conv-tab`, `overdeck.ui.leftColumnConversationScope`,
`overdeck.ui.leftColumnConversationOrigin`), which nothing in the left column
writes any more. A value that does not parse means defaults.

### Tabs, both at once, and links

`ListTabs.tsx` renders the tabs, or a heading per list while both are on screen,
and the button that changes between the two. Both lists are always mounted and
laid out. The one that is not chosen lies `visibility: hidden` and `inert` behind
the other at the same size. `display: none` would measure its virtual rows as
0 px, lose its place and mount the rows again on each switch.

- **Counts and dots** (`useListTabFacts.ts`). Conversations counts the threads in
  Needs you and Inbox under the Started-by filter; Issues counts all issue rows,
  and shows `–` while the project is not read yet. Each tab has one dot: amber
  when a person is needed, else blue when something works. The accessible name
  says both. The hook reads the lists' own queries with
  `useProjectScope(deck, undefined, { poll: false })`, so it adds no request.
- **`lib/issueListFacts.ts`** is the one source of an issue's group (`open` or
  `merged`), `needsYou` and `working`. The tab, the filters, the Merged line and
  the row's dot (`IssueRowDot.tsx`) all read it. `working` means that
  `sessionActivityWords` (PAN-7454) gives one of the issue's agents the tone
  `live`, so the dot and the agent rows agree. A merged issue that a person has
  to act on stays `open`.
- **A link opens a tab; a selection does not.** `revealLeftList(deckKey, list)` is
  called where the app follows a link: in `openInDeck` (a conversation opens
  Conversations, an issue opens Issues, a project alone opens neither), on the
  first load and in `restoreDeckRoute` when the address is `/conv/<id>` or
  `/command-deck/<project>/<issue>` and there is no saved locator, and in
  `CommandDeck`'s deep-link effects once they know the project. The history entry of
  an issue link gets no locator, so `followIssueLink` marks it (`overdeckLinkFollowed`
  with its path, in `lib/deckHistory.ts`): a reload or Back does not follow the link
  again. `/conv/<id>` names no project, so it waits as `pendingReveal`, which `LeftColumn` applies to the
  first project that is selected. A reveal also unfolds the part, opens the Merged
  line that holds the issue and scrolls its row into view. Do not derive the tab
  from `selectedConversation` or `selectedFeature`: a Stage tab, Back, a reload and
  a project change alter those too.
- **Scroll position** (`useListScroll.ts`). After a project change or a reload the
  rows arrive later and the browser clamps the position to the short list. So for
  5 seconds, or until the first wheel, key or pointer press in the list, nothing is
  saved and each change of the content's height sets the saved place again.

### Parts

1. **Project switcher** (`ProjectSwitcher.tsx`), at the left of the project line.
   The button shows the project's colored initials mark (`ProjectMark.tsx`) and
   its name; the tooltip has the path with the home directory as `~`. Its rows, sections, stars, search and status word come
   from the shared `ProjectPickerList` (`components/frame/ProjectPickerList.tsx`,
   PAN-6126, PAN-7679), as in the Home composer's project chip and the Order books
   page: `useProjectStatusWords` is the one count source, `<n> working`, else
   `<n> in review`, else `idle`. `arrangeProjects` (`lib/projectOrder.ts`) gives
   the order and `useSteadyOrder` holds it while the menu is open. The search
   (`lib/projectSearch.ts`) appears above 8 projects; Enter picks the first
   match. A caller also calls `useProjectPersonal(hasProjects)` itself, so that
   the stars are there before its menu opens. Then come **No
   project**, projects on other machines (`OtherMachineProjects`, which get no
   mark) and **Add a project** (opens the Add-project dialog). Under the selected
   project's name come its CI, deploy and GitHub identity (`ProjectFactsLine.tsx`),
   `New workspace in <project>…`, `Review branches in <project>…`, **Rename
   project** (`ProjectRename.tsx`, edited in the project line) and **Copy project
   name**. Picking a project calls `selectProject`, which opens its
   deck on the Home pane.
   - **`ProjectMark.tsx` (PAN-5335 D-8).** `PROJECT_MARK_COLORS` is an
     8-entry hex palette (operator-sanctioned; `shared/branding` already holds
     brand hex values, so no lint enforces a no-hex rule here).
     `projectMarkColor(key)` hashes the key's char codes
     (`(sum * 31) % 8`) to a stable palette index. `projectInitials` moved
     here verbatim; `ProjectSwitcher.tsx` re-exports it. `ProjectMark` renders
     `md` (switcher button, `h-7 w-7`) or `sm` (menu rows, `h-[18px] w-[18px]`)
     — colored with white initials when not muted, a muted `–` square
     otherwise.
   - **Last project (PAN-5335 D-5).** `lib/lastProject.ts` persists the
     selected project key under `localStorage` key
     `overdeck.ui.lastProjectKey` via `writeLastProjectKey`/
     `readLastProjectKey`/`clearLastProjectKey`. `App.tsx`'s
     `selectedProjectKey` initializer calls `initialProjectKey({ routeProject,
     pathname, stored })`: an explicit route project always wins; a bare
     `/command-deck` or a `/conv/:id` route never inherits from storage;
     anything else (e.g. `/activity`) falls back to the stored key. A
     storage-derived selection is validated once the `registered-projects`
     query resolves (`isKnownProjectKey`, true for `NO_PROJECT_KEY` or a
     key/name match) — an unknown key is cleared and the selection drops to
     `null`.
2. **New** (`NewConversationButton.tsx`), at the right of the project line, with its
   key `N`. The main part quick-creates a conversation in the selected project, or
   an unscoped one for No project or no project, and opens it in the deck. The
   arrow's menu starts with the default model's short name, the harness when it is
   not Claude Code, and the effort word (`newConversationSummary.ts`, PAN-5335 D-7)
   — the same inputs quick create sends — then holds their pickers, the
   Retrospective button and **New conversation with options…**.
   `newConversationDefaults.ts` asks for the settings' default conversation model
   once at load, so the line names the real default on routes without a model
   picker; a stored manual pick still wins (PAN-5370). When New starts somewhere
   else than the project shown (All projects, or no project), a line under the
   project line says where (`NewConversationTarget`); the tooltip says it as well
   (PAN-6825).
   `NewConversationControl` (PAN-6736) has three variants. `compact` is this button,
   and only it creates a conversation at once. `primary` (PAN-6898) is Project
   home's filled button: a press opens Home's message box (PAN-6899), and the right
   half names the default model. `options` (PAN-6899) is the model and effort button
   inside that box, with no main button. All portal the menu to `document.body`. The
   control registers no shortcut and uses no deck navigation, because Home also runs
   in a detached window. The Retrospective button navigates with `openPath`, which a
   detached window forwards to the dashboard.
3. **Menu, top** (`LeftNav.tsx`). Every entry is a `MenuButton`: an icon, its name when
   the menu is open, and a dot for a state, which the accessible name says in words
   ("Work, 2 need you"). **Project home** (hidden with no project; current
   — `aria-current="page"` — only on a Command Deck tab whose active pane is
   the Home pane, PAN-5335), **Files** (PAN-5448; shown with Project home;
   off the deck it calls `openDock(deck, { tab: 'files' })` then
   `onOpenProjectDeck` → `openInDeck({ projectKey })`, on the deck it calls
   `toggleTab(deck, 'files')`; current only on the Command Deck while the
   stored dock state is open on Files), **Work** (PAN-6510; an amber dot and the
   Needs-you count), **Flywheel** (a blue dot, "running"), **Backlog** (current in all three of its
   parts, Order books among them; PAN-8038), **Usage**
   (the headline of the tightest provider; an orange dot from 90 %) and **More**,
   which holds the groups in `navGroups.ts` (`MORE_GROUPS`): a popup from the icon,
   unfolded in place when the names show. No setting hides an entry (PAN-8474).
   Home (`/`) is the top-bar brand.
4. **Menu, bottom.** Plan usage (`PlanUsageWidget`: one ring per provider when narrow,
   chips when open), then `LeftColumnFooter.tsx`: **Machines** with the online count
   (`MachinesNavItem.tsx`), **Bots**, **Settings** and **Help** (`HelpMenu.tsx`:
   **Appearance**, **What the colors mean** (a dialog with `StatusColorTable`), keyboard
   shortcuts, the version, which opens the updater, **Rebuild** in a source
   checkout only, and the age of the data). `HelpMenu` owns the dialog and the rebuild
   outside its popup: the entry has a blue dot while it builds and a red one when it failed. The
   top part scrolls in a short window; the bottom part never leaves the view, down to a window
   320 px high. For that, plan usage takes at most 35 % of the menu, open or narrow, and scrolls.
5. **Conversations** (`ConversationsSection.tsx`). `ConversationList` fills the pane:
   one control row (All, Favorites, sort, and `ConversationsFilterMenu.tsx`) stays in
   place and the rows below it scroll in `left-column-conversations`. The filter menu
   chooses **Needs you and Inbox** (default) or **Everything (N)**, which adds Snoozed
   and Settled; **Started by** Mine (default), Agents or All (PAN-6825); and **This
   project** or **All projects**. The Started-by filter itself is `splitTreeByOrigin`
   in `components/CommandDeck/conversation-origin.ts`: it runs on the tree
   `buildConversationTree` already produced, so a nested conversation is never
   promoted to a top-level row; a group is kept when any conversation in it (root or
   descendant) matches the filter, needs you, or is the conversation you have open.
   `countConversations` counts a kept group's root and every descendant, which is
   what **Everything (N)** and the hidden-count control both report.
   `ConversationList`'s `favorites`, `controlsEnd`, `rowsRef` and `originFilter` props
   are optional: `WorkspaceView` passes none, so it keeps its own controls, its
   stored Favorites choice and every row.
6. **Issues** (`IssuesSection.tsx`). One control row stays in place: the filters
   **Open**, **Needs you** and **Working**, the `+` that starts or creates an issue
   (PAN-6887), and `IssuesFilterMenu.tsx` (agents All, Alive or Failed, plus a
   **Planned** checkbox). Under it `ProjectFactsLine` shows one quiet line only when
   there is news: CI that runs or failed, a deploy, a project that is not signed in,
   or the time of a list kept from before a restart. Below, in `left-column-lower`,
   scroll the membership notices and `ProjectNode`'s rows inside
   `ProjectMembershipBoundary`: the open issues, then one line **Merged, nothing to
   do** (`FoldedLine.tsx`). The selected issue's row is always listed.
7. **Workspaces** (`WorkspacesSection.tsx`), the last line of the Issues pane. It opens
   to the tickets, epics, `+` and **Archived (N)**, and has an amber dot when a ticket
   in it needs a person. It is always open with no single project, and while the page
   of one of its workspaces or epics is on screen. With nothing to list there is no
   line. The row helpers live in `workspaceRows.ts`. See
   `docs/WORKSPACES-AND-PROJECTS.md`.

With no project selected, each list shows one sentence instead of rows.

### Deck controller modules

`CommandDeck` mounts only on the `command-deck` route, but the left column is
mounted everywhere. So the lists' state and handlers live in route-independent
modules under `components/frame/deck/`, not in `CommandDeck`. The deck and the
left column both read them.

The selection (`selectedConversation`, `selectedFeature` and their setters) is
in the `useCommandDeckSelection` store, `lib/commandDeckSelection.ts`. A store
outlives the route, so `CommandDeck` clears both fields on unmount and resets
its deep-link guard refs (`appliedConvId`, `appliedCockpit`,
`hasAutoSelected`). The next mount's URL sync then sees no leftover value, and
StrictMode's second effect pass re-applies a deep link. A left-column click
made off the deck writes the selection after that cleanup, so the next mount
still sees it.

| Module | Role |
|---|---|
| `deckNavigation.tsx` | `DeckTarget`, `DeckNavigationProvider` and `useDeckNavigation()` (`openInDeck`, `selectProject`), the pure `deckNavigationActions` rules, and `TestDeckNavigationProvider` for tests. |
| `useDeckProjects.ts` | The `['command-deck-projects']` query (one key for every reader, 30 s) merged with the session-tree bulk query (`sessionTreesQueryKey`). It reuses the previous merge per project, so untouched projects and features keep object identity. |
| `useSessionTreeSubscription.ts` | Subscribes to `subscribeProjectSessionTree` for each project and patches the bulk session-tree cache entry with `applySessionTreeDelta`; a `session_added` delta refetches it instead. |
| `issueCostRows.ts` | `fetchCostsByIssue`, the one reader of `GET /api/costs/by-issue`, and `useAgentCost(issueId, agentId)`, which a session row uses and which never fetches. It is a leaf, so a row can import it. |
| `useIssueCosts.ts` | The `['costs-by-issue']` query (60 s) mapped to `issueCosts` and `issueCostDetails`, keyed as given and lowercased. With `enabled: false` (the Issues list without a project) it asks nothing and gives what another reader loaded. |
| `useProjectScope.ts` | `useProjectScope(deckKey, conversations?, { poll? })` (`poll: false` reads beside another reader): the `conversations` list it scoped (the `['conversations']` query unless the caller passes one), `projectConvs`, `projectConvIdSet`, `projectIssueIds`, the project data and registry entry, `resolveConversationProjectName`, and the `membership` flags (`pending`, `registryError`, `unknown`). |
| `useIssueSessionActions.ts` | `useIssueSessionActions(deckKey)`: one memoized object of the issue and session handlers (select, terminal, transcript, stop, pause, resume, unpause, restart, deep wipe, state dir, Plan dialog). Also the `useDeckDialogs` store that holds the open Plan dialog's issue. |
| `newConversationDefaults.ts` | The `useNewConversationDefaults` store: `model`, `harness` and `effort` for quick create, loaded from storage and re-derived when the model catalog syncs, and re-derived once the settings' default conversation model loads. |
| `useCreateConversation.ts` | `useCreateConversation(deckKey, onCreated?)` returns `{ create, createForAgent }`: POST `/api/conversations` with the stored defaults, select it, open its pane and call `openInDeck`. |
| `useOpenConversation.ts` | `useOpenConversation(deckKey, options?)` returns `(name) => void`: select the conversation, open its pane in its project (the No-project bucket when unscoped) and call `openInDeck`. `null` clears the selection. |
| `DeckDataHost.tsx` | Renders `null`. Calls `useSessionTreeSubscription(useDeckProjects().projects)` and nothing else. |
| `DeckDialogsHost.tsx` | The deck's fork modal (its own `useConversationMutations` instance), the `overdeck:open-fork-modal` listener for `/handoff`, and the Plan dialog. |

The conversation row's parts sit beside the deck in `components/CommandDeck/`
(PAN-6564). `modelLabels.ts` holds `shortModel` and `conversationModelLabel`,
which turns a model id into a display name such as `Opus 5.5`.
`conversationStatus.ts` holds `resolveConversationStatus`, the one pure,
priority-ordered resolver for a row's status. `ConversationStatusSlot.tsx` draws
that status as the leading glyph in a fixed-width box, in the `--state-*`
colours. `ConversationProviderTag.tsx` puts the harness glyph and model name at
the right end of the title line on every row. `conversationMeta.ts` holds
`conversationMetaSlots`, which fills the ACTIVITY, DIFF and COST slots, and
`ConversationMetaLine.tsx` renders them with the tail as a four-track grid. The
design brief with the measured slot widths is
`docs/design/pan-6564-conversation-row.md`.

### openInDeck

`App/useDeckHistory.ts` owns `openInDeck(target)`, exposed through
`DeckNavigationProvider`. Callers choose a pane through `panesStore`, then
open its deck. `lib/deckHistory.ts` writes the final destination once;
`CommandDeck` mirrors selection without a competing URL-sync effect.

- **push:** explicit conversation, project, issue or pane visits add an entry.
  Re-selecting the same deck, pane and view mode adds none.
- **replace:** hydration, alias normalization, automatic selection and pane
  closure repair the current entry without adding a visit.
- **restore:** popstate and deep-link application suppress navigation writes.
  The synchronous mode scope restores its previous value in `finally`.

The local `history.state.overdeckDeck` locator stores version 1, deck key,
pane ID, optional view mode and path, preserving unrelated state keys.
Different panes can share a project URL and still have separate visits. On Back,
Forward or reload, a valid locator wins over asynchronous route lookup. `revealDeckPane` makes the saved pane visible in the current split;
history does not restore old split geometry. A missing pane falls back to Home,
then an existing pane or an empty deck, replacing the entry without reopening
browser resources. Entries without a locator use URL restoration.

Conversation creation caches its returned ID/name mapping before opening its pane.
Creation and palette opens suppress intermediate pane changes, then commit the
final destination once. Split close controls skip pointer and keyboard activation,
so closing an unfocused region cannot insert a visit. Only initial pane hydration
annotates an existing entry; a new pane never overwrites the outgoing empty deck.
Cockpit project aliases are replaced after resolution, and stale reveal targets
leave the current split untouched.

### One owner per subscription, poll and shortcut

Each of these has exactly one owner in the frame (F-D4). `CommandDeck` does
none of them.

- `DeckDataHost`, mounted by `LeftColumn`, owns the session-tree subscription.
  It is always mounted, so the tree stays live on every desktop route.
- `ConversationsSection` and `IssuesSection` own the fallback polls of the
  conversation list, the project list and the session trees. The tab counts read
  the same queries with `poll: false`.
- `NewConversationButton` owns the `N` shortcut (`deck.new-conversation`). It is
  mounted once: in the project line, or in the menu while the lists are folded
  away.
- `LeftColumn` owns `[` (`frame.collapse`), and `PlanUsageWidget` owns the one
  usage refresh on load.

`LeftColumn` also mounts `DeckDialogsHost` once, so the fork modal and the Plan
dialog open from any route.

## All projects deck (PAN-5343)

The All projects deck lists every project's conversations and shows one to
four of them side by side. It is an ordinary deck with its own key; the
Stage, the panes store and the URL code treat it like any other deck, with
the differences below.

### Deck key and the real-project rule

- `lib/deckKeys.ts` is a leaf module (no imports) holding
  `ALL_PROJECTS_KEY = '__all-projects__'` and `ALL_PROJECTS_LABEL`.
  `projectsData.ts` re-exports both. `panesStore.ts` imports the leaf, not
  `projectsData.ts`, so no import cycle forms.
- The URL is `/command-deck/__all-projects__`, built by the existing route code.
  `isKnownProject` and `isKnownProjectKey` accept the key, so it never renders
  `UnknownProjectState`.
- `isRealProjectKey(key)` (in `projectsData.ts`) is true only for a non-empty
  key that is neither `NO_PROJECT_KEY` nor `ALL_PROJECTS_KEY`. Every "is this a
  project?" check uses it (`ActivityFeedTab`, `newConversationProjectKey`), so
  no request ever carries `projectKey: '__all-projects__'`.
- The doors are the project switcher's first item and the Conversations
  section's This project / All projects switch. Both call `selectProject`.
- The way out is a grouped Inbox project header (PAN-5883). `ProjectGroupHeader`
  (`conversationProjectGroups.tsx`) renders a button for a real project when
  `ConversationList` gets `onOpenProject`; `ConversationsSection` supplies it and
  calls `selectProject(projectDeckKey(project))`, because the header carries the
  registry key (`od-registry`) while the deck key is the project's name
  (`overdeck`). The **No project** header has no button.
- PAN-6990: `conversationProjectRef` (`projectsData.ts`) is the one resolver
  for the list group, `describeConversationProject` (header) and
  `isUnscopedConversation` (pane chip). In the All projects list
  `ConversationList` and `ConversationsSection`'s count build the tree with
  `sameGroupLinks`, so a parent link across projects is cut and the child
  lists in its own group with `orphanOf` set; `findGroupMismatches`
  (`conversation-tree.ts`) states the invariant. The No project header's mark
  is `ProjectMark noProject` (dashed outline) and every group header has a
  top border.

### Home-less decks in `panesStore`

`isHomeless(id)` is true for `ALL_PROJECTS_KEY`. For that deck `readPanes`
drops any `home` pane and returns `[]` when storage is empty; `ensureHome`
hydrates without synthesizing Home; `addPane` on a deck not yet in memory
hydrates first instead of seeding Home; `resolveActiveId` may return `null`,
which deletes the deck's active entry and removes `pan-active-pane:<key>`; and
`closePane` may close the last pane. Project decks behave as before.

### `deckLayoutStore`

The split layout moved from Stage component state into `lib/deckLayoutStore.ts`
(zustand), so the list, the crumb and the openers can read and change it.

- `layoutByDeck` holds each deck's layout. `hydrateLayout(deck)` always re-reads
  `pan-layout:<deck>`; `getLayout(deck)` hydrates only when the deck is not in
  memory; `setLayout(deck, next)` stores a layout with ≤ 1 leaf as `null` and
  removes the key, else writes it through. The storage key and that rule are
  unchanged.
- `focusHistoryByDeck` is session-only: pane ids, most recent first, no
  duplicates, at most 32. The Stage calls `noteFocus` whenever the active pane
  changes.
- The Stage reads `null` until its mount effect has re-read storage, as it did
  with local state, so a stale in-memory layout never heals against a new
  pane set.

### Presets

`paneLayout.ts` adds `presetLayout(ids, n)` and `presetOf(layout)`. The presets
are 1 → one leaf; 2 → a 50/50 row split; 3 → three equal columns (row split
with ratio ⅓ whose second child is a 50/50 row split); 4 → a 2×2 grid (a 50/50
column split of two 50/50 row splits). `presetOf` matches by nesting and
ignores ratios. `Stage/LayoutPresetBar.tsx` renders the four buttons as the
`PaneBar`'s `trailing` slot in the All deck only. Its candidates are agent
panes: the visible agent leaves, then the focus history, then tab order.

### The openers and the click rules

`Stage/openConversationInDeck.ts` works on the stores through `getState()`, so
the left column can call it from any route.

- `showConversation(deck, name, label)` focuses a visible conversation;
  otherwise it finds or adds the agent pane and, in a split, replaces the
  focused leaf (the replaced pane stays a tab).
- `openConversationBeside(deck, name, label)` adds the conversation to the
  visible panes as an equal 2/3/4 preset; with four visible it replaces the
  least recently focused non-active leaf, keeping the 2×2 shape.
- `showConversationInAllDeck` is `showConversation` plus the message target
  and `?view=terminal`, for `/conv/<id>` deep links while the All deck is
  selected (`CommandDeck`'s deep-link effect skips `onSelectProject` then).

| Input in the list | All projects deck | Project deck |
| --- | --- | --- |
| Click | `showConversation` in the All deck (`useOpenConversation`) | `openConversationTab` in the conversation's project (unchanged) |
| Ctrl/Cmd+Click, Beside, Open beside | `openConversationBeside` in the All deck (`useOpenConversationBeside`) | `openConversationBeside` in the conversation's project |
| Open in its project | `useOpenConversation(null)`: switch to the conversation's project | same |
| Shift+Click | range/toggle multi-select | same |

`ConversationList` takes `onOpenBeside`; without it, Ctrl/Cmd+Click keeps the
old multi-select toggle. New per-row props (`markProjectKey`, `markName`,
`paneSlot`, `onOpenBeside`, `onOpenInProject`, `dragDeckKey`) are primitives
or stable callbacks compared in `itemPropsEqual`.

Beside and ⋮ sit in the `.conversationActions` group (zero width at rest,
open on row hover/focus-within, held open by `conversationActionsOpen` while
the menu is open); the flat row's right padding is 8px at rest and 30px on
hover, focus-within, favorited (`conversationItemFavorited`) and menu-open
(`conversationItemMenuOpen`).

### Drag a row onto a pane

`Stage/conversationDragStore.ts` holds `{ name, deckKey }` while a row drags
(`application/x-conversation-name`); `deckKey` is the conversation's own
project deck. A Stage shows the drop overlay when the All deck is selected or
the drag's `deckKey` is its own. A centre drop calls `showConversation`; an
edge drop calls `openConversationBeside`.

### Reload

`lib/lastProject.ts` keeps `overdeck.ui.allProjectsDeck` beside
`overdeck.ui.lastProjectKey`. `rememberDeckSelection` sets the flag for the
All key and never writes that key as the last project; any other deck clears
the flag. `initialProjectKey` returns the All key for a `/conv/` path or a
storage fallback while the flag is set; a route project still wins and a bare
`/command-deck` still returns no project.

## Conversation changes (PAN-5288)

Two read routes say what a conversation changed and who made a project's
recent commits. Children B, D1, D2, F and G of the workflow redesign
(PAN-5284) render them; the types live in
`packages/contracts/src/conversation-changes.ts`.

### Routes

- `GET /api/conversations/:name/changes?scope=&turnId=` returns a
  `ConversationChanges` (scope `read:conversations`). Scopes:
  - `conversation` (default): every commit and uncommitted file of the
    conversation, each carrying its turn ids.
  - `turn`: the commits whose `turnId` is the requested turn and the
    uncommitted files whose `turnIds` include it. `turnId` may carry the
    `conv-turn-` prefix the diffs API uses. Without one, the last turn that
    has a commit or an uncommitted file is used.
  - `uncommitted`: the uncommitted files only.
  - `main`: first-parent commits on `HEAD` since the server's local midnight,
    each with `by` (who made it) and `by.isThisConversation`.
  An unknown conversation is 404, an unknown scope 400. A cwd outside any git
  repository returns 200 with empty lists and zero totals.
- `GET /api/projects/:projectKey/changes?since=` returns a `ProjectChanges`:
  the commits that landed on `origin/<default branch>` (the local branch when
  there is no remote), newest first, at most 500. The walk is
  `src/lib/git/landed-commits.ts`, shared with the Flywheel's "shipped today":
  a merge of the default branch into another branch does not hide the commits
  behind it, and the inner commits of a merged pull request are left out. `since` is `<n>d`, `<n>h` or any date
  `Date.parse` accepts, at most 90 days back; the default is `7d`. Anything
  else is 400, an unknown project 404. It has no route-scopes row, so it
  stays `admin`.
- `GET /api/conversations/:name/changes/file?file=<repo path>` (PAN-6993) returns a
  `ConversationFileVersions` — `{ path, kind: 'text', head, work }` (`head` is `''` for
  a new file, `work` is `null` for a file deleted on disk) or `{ path, kind: 'unsupported'
  }` for a binary or too-large file — for one file in the conversation's own uncommitted
  list (`conversation-file-versions.ts`). It is served only when `file` is in that list:
  400 for a missing `file`, 404 for a path not in the list or an unknown conversation. It
  has no route-scopes row, so it stays `admin`.

The Changes tab's per-file diffs use `GET /api/diffs/compare`, `GET
/api/agents/:id/diffs/vs-main` and the explorer's `readFile` (`DockDiffView.tsx`); the
diff window's All turns uses `GET /api/conversations/:name/diffs/full` (PAN-5408). A
Markdown file gets the `DiffViewSwitch` from `diff/DiffFileBar.tsx` and renders
`DiffMarkdownPreview`; `dock/changes/dockDiffPreview.ts` maps the target onto PAN-5338's
`markdownPreviewSource` (uncommitted → working tree, `committedVsMain` → `HEAD`, a commit
→ the added file's patch text or the current file with the note) (PAN-5341). When the
dock's explorer root is `null`, or the target is outside it, an uncommitted file's diff and
Markdown Preview instead read both versions through `GET
/api/conversations/:name/changes/file` (`dock/changes/conversationFileDiff.ts`), for a
local conversation; a linked conversation keeps the "Open this conversation's folder on
this machine" sentence and sends no request (PAN-6993).

### Commits

The code is split across `src/lib/overdeck/conversation-change-commits.ts`,
`conversation-change-uncommitted.ts`, `project-changes.ts` and
`conversation-changes.ts`.

- A commit belongs to a conversation exactly when its final-paragraph
  `Overdeck-Conversation` trailer is the conversation's session name
  (`conv-<name>`), never the bare name (PAN-5281).
- Older commits are found from the conversation's own `git commit` shell
  results: the `[<branch> <sha>] <subject>` line git prints. A candidate is
  kept only when it resolves and is reachable from `HEAD`, so an amended
  commit's old sha drops even though the object exists until `git gc`.
  These commits have `attribution: 'tool-output'`.
- `pushed` is "not in `git rev-list @{u}..HEAD`". Without an upstream every
  commit is local.

### Uncommitted files and line attribution

A file in `git status` is listed when it has conversation-owned turn evidence
or the conversation's transcript records an edit of it. The Git-derived path in
`conversation-turn-evidence.ts` strictly pairs a begin snapshot with the next
end snapshot, then diffs those refs through the conversation cwd as a pathspec.
An edit record claims its named file; otherwise a shell tool must name the file,
and the window is discarded when a sibling conversation could own the same
change. This makes heredoc, `sed` and script writes visible without crediting
ambiguous shared-checkout edits.

A file with at least one edit record carrying the written text (Claude Code
Edit, MultiEdit, Write, NotebookEdit) gets `attribution: 'lines'`:
`otherLines` counts the working-tree plus-lines this conversation did not
write, and `otherConversations` names other conversations whose edit text
matches them. Other conversations are named only from parses already in the
messages cache (`peekCachedMessages`); a cold transcript is never parsed for
this. Every other file gets `attribution: 'file'` with no line counts. The
rule is decided from the data, never from the harness name.

This runs on the main thread, so its work follows the size of the transcript and
never edits times messages (PAN-7159). `conversation-turn-index.ts` sorts a parse
result's messages once and finds the turn of an edit or commit by binary search.
`conversation-change-uncommitted.ts` collects a parse result's edits once per
folder mapping. Both are kept with the parse result and dropped with it, so a
refresh reuses them for every conversation whose transcript did not change.

The changes cache carries the turn-snapshot generation counter. A changes
request waits for a pending end capture before reading that counter, so an end
snapshot invalidates a result even when the transcript and `HEAD` are unchanged.
On the client, the working-to-idle transition schedules a refetch after 3 s
(and a second settling refetch after 10 s), which lets the end capture complete
before the turn card, header count and Changes tab settle on the same evidence.

### Cache and list totals

One full result per conversation is cached for 30 s while the transcript's
size and mtime and `HEAD` are unchanged; scopes `turn` and
`uncommitted` filter it. Scope `main` has its own 30 s entry keyed on `HEAD`.

A background refresh of a list row's totals first checks the transcript's size and
mtime, the snapshot generation and `HEAD`. It reads files and runs no git process,
and when none of them changed, the last totals stand and nothing is computed
(PAN-7159). An edit by hand that changes none of them shows when the conversation is
opened. A push does not refresh the row either: `commitsLocal` can be old there, and
no row shows it. In the browser, only an open list or editor that shows the
changes refetches every 5 s and on file changes. The header count and the turn cards
(`live: false` in `useConversationChanges`) refetch every 30 s while the conversation
works and when a turn ends. While it is idle, an edit by hand shows in them after the
window gets focus again, an open list refetches, or the next turn.

Below that cache, the git reads are shared and memoized (PAN-5812), because
the list pump recomputes many conversations in the same few repositories:

- **Repository root.** `repoRootForDir` (`conversation-diffs.ts`) answers from
  a 5 min memo per directory (512 entries) and resolves the root with
  `findGitToplevel` (`src/lib/git/git-dir-fs.ts`), which reads `.git` from
  disk and runs no git process (PAN-6483). It matches `git rev-parse
  --show-toplevel`: symlinks resolve, a parent `.git` directory without a valid
  `HEAD`, `objects/` and `refs/` is skipped, a path inside `.git` and a broken
  `.git` file answer `null`, and `GIT_CEILING_DIRECTORIES` is respected. A
  directory outside any repository caches `null`.
- **Per-repo state.** `readRepoState` (`conversation-change-repo-state.ts`)
  runs one `git status --porcelain=v2 --branch -z` per worktree per 5 s,
  giving the `HEAD` sha, the branch and the status, shared by every
  conversation there. A read is reused only if it started at or after the
  transcript's mtime, so a recompute caused by the conversation's own edit
  never sees a status taken before it. `fullResult` hands that one state to
  the commit and uncommitted-file readers. A warm `fullResult` read (same
  transcript, same snapshot generation, under 30 s) checks `HEAD` with
  `readRepoHeadFast`, a disk read through `src/lib/git/git-dir-fs.ts`, and
  runs no git process (PAN-6185).
- **Immutable commit facts.** A full sha's changed files, its subject and
  date (`git show -s`) and its reachability from a given head sha never
  change, so they are cached without expiry (bounded, oldest evicted). They
  are keyed by the git common dir, so every worktree of a repository shares
  them. Missed commit files are read for many shas in one
  `git diff-tree --stdin --always … --raw --numstat` (`listCommitFilesBatch`).
- **Trailer log.** `listAttributedCommits` takes the caller's head sha and
  runs `git log <head>`, cached by common dir, head, trailer key and value,
  `since` and `maxCount`. An unchanged `HEAD` runs no git process.
- **Local shas.** `listLocalShas` counts against the shared head sha and is
  memoized for 60 s per (worktree, head, `refStamp`), 512 entries (PAN-6483).
  `refStamp` comes from `readGitRemoteState`: the mtimes of the config,
  `packed-refs`, `FETCH_HEAD`, `refs/remotes`, each remote's ref dir, the
  upstream's tracking ref and the remote ref named like the current branch, so
  a push or fetch starts a new entry inside the 60 s. These stay per worktree,
  because `@{u}` is per branch. An upstream-less branch with no remote costs no
  git process; with a remote, one.
- **Turn snapshot listing.** `conversationTurnEvidence` skips it when the
  transcript has no turns. Otherwise it is memoized per conversation until
  the snapshot generation changes (capture, rewind, prune, delete), the
  transcript's last turn changes, or 5 min pass (PAN-6483).
- **List totals.** `stampChangeTotals` keeps up to 256 entries. A row whose
  last activity is at least 5 min old refreshes every 5 min when it has ended
  (`endedAt`), its session is not alive (`sessionAlive: false`), or it is a
  nested lane or child row (`laneKey` or `parentConversationName`) that is
  not working; every other row refreshes every 30 s (PAN-6483). Opening a
  conversation's Changes view computes it at once.
- **Per-root cost.** A worktree root with open conversations costs about 2
  git spawns a minute (the status read on each 30 s expiry; the repository
  root and, with no remote, the local shas run no git process), so the
  under-30 target holds for conversations in many distinct worktrees.

**Turn diff summaries (PAN-6483).** `agent.turn_diff_completed`
(`startCheckpointCaptureOnActivity`, `services/domain-services.ts`) carries at
most 50 files (`TURN_DIFF_EVENT_MAX_FILES`), in git's order; a capped event adds
`totalFiles` and `filesTruncated: true`, which the reducer copies onto the
`TurnDiffSummary`. For a selected turn whose summary is capped, `DiffPanel`
fetches the full list from `GET /api/agents/:agentId/diffs/:turnId?filesOnly=1`,
which returns `files` and computes no patch. The capture skips an agent whose
previous capture is still running and a workspace `findGitToplevel` finds no
repository for, with no git process and no error log.

Tests that change a repository between two reads call
`__resetRepoStateForTests()` (and `__resetCommitLookupCachesForTests()` for
local shas).

Conversation and agent branch chips (`services/git-info.ts`) read `HEAD`
from disk with no git process for healthy checkouts, linked worktrees and a
detached `HEAD`, and fall back to one
`git rev-parse --abbrev-ref HEAD --git-common-dir --git-dir` otherwise.
Concurrent cold reads of one path share one read.

Every full computation writes a totals map. `GET /api/conversations` stamps
`changeTotals` on rows active in the last 24 h from that map only. The list
never awaits a computation: missing or stale entries are computed in the
background, at most 2 at once and 20 per list call.

### Project commit attribution

For each project commit, the first match wins: the final-paragraph
`Overdeck-Conversation` trailer, the final-paragraph `Overdeck-Agent` trailer,
then an `Overdeck-Conversation:` or `Overdeck-Agent:` line anywhere in the
body. The body scan exists because GitHub squash merges move each
sub-commit's trailers into the body and leave only `Co-authored-by:` lines in
the final paragraph. Without a match the commit is `unattributed`.

## Main-thread load (PAN-5812)

The dashboard runs every request, stream and patrol on one Node.js thread. On
2026-12-03, at load average ~25, `GET /api/metrics/summary` reported an
event-loop delay p99 of 717 ms, and the process spawned 916 to 1,603 children
a minute. PAN-5812 removed several sources of that work. PRD:
`.pan/drafts/PAN-5812.md`.

- **Conversation-changes git reads** are shared and memoized; see "Cache and
  list totals" under Conversation changes (`readRepoState`, the commit caches,
  the `repoRootForDir` memo).
- **tmux session snapshot.** `tmuxSessionNameSnapshot()`
  (`src/lib/tmux-session-snapshot.ts`, over the read in `src/lib/tmux-sessions.ts`) runs one `tmux list-sessions` per 5 s
  window for every caller. On a Herdr host, `conversation-liveness.ts` answers
  the legacy tmux fallback (an `absent` Herdr probe) and the tmux part of
  `listLiveConversationSessions` from it, so it spawns no `has-session`.
  Cached pane detection (`detectAwaitingInputForAgent` without
  `cache: false`) returns `null` without a `capture-pane` for an agent the
  snapshot does not name. Message delivery and the destructive-recovery guard
  (`detectPendingOperatorDecision`) pass `cache: false`, so they always read
  the pane. "No server running" is stored as an empty list; any other tmux
  failure is not stored.
- **Context usage** reads only the transcript bytes appended since the last
  call; see the conversation-read notes above. A cold `findLastCompactBoundary`
  searches back from the end of the file and decodes only lines that hold the
  marker (PAN-7155), so it reads the whole file only when there is no boundary.
- **Session index.** `readSessionIndexFile(path)` (`src/lib/session-history.ts`)
  returns what `parseSessionIndex` and `latestSessionResetTime` give for the
  whole `sessions.json`, but parses only the bytes appended since its last
  call. The transcript resolver uses it, and the sync `readSessionIndex`
  shares the same fold. Any read failure reads as a missing index, so the
  resolver keeps its `session.id` fallback. A legacy JSON-array index is
  parsed in full.
- **Conversation search** keeps one `embeddings.db` handle per watcher; see
  Conversation-search indexing indicator.
- **Project roots.** `findContainingProject` (`path-containment.ts`, behind
  `findProjectByPath`) resolves each projects.yaml root through a 30 s memo,
  so a lookup resolves only its target path.

Every cache is in-process and bounded; nothing new is persisted.

### Live check

The target (event-loop p99 under 200 ms and the main thread idle at least 30%
at load average 30+) depends on host load, so it is measured after deploy,
never in CI. Wait until the dashboard has run at least 5 minutes on the new
`buildCommit` and the load average is 30 or more, then:

1. **Loop delay.** Run `curl -s http://localhost:3011/api/metrics/summary | jq .eventLoop`
   three times, 60 s apart, with `uptime` beside each. Record p50, p99 and the load.
2. **Main-thread idle.** Read fields 14 (`utime`) and 15 (`stime`) of
   `/proc/<pid>/task/<pid>/stat` (the main thread's tid equals the pid) at the
   start and end of a 60 s window. Busy % = (Δutime + Δstime) /
   (`getconf CLK_TCK` × 60) × 100; idle % = 100 − busy %.
3. **Spawn census.** Poll `/proc/<pid>/task/*/children` for 60 s and count
   children by command. Expected: `git diff-tree` at most 20, no `sh … rev-parse
   --show-toplevel`, no tmux `capture-pane` or `has-session` on a Herdr host
   (legacy tmux agents excepted), and at most one
   `git status --porcelain=v2 --branch` per worktree per 5 s, and none for a
   warm Changes read (PAN-6185).
4. Post the three results on PAN-5812.

Decision rule: p99 under 200 ms with idle at least 30% completes PAN-5812. If
the target is missed but the census rows above are at their expected counts,
the remaining load is outside this issue (PAN-5972 holds the other spawn
sources): reopen PAN-5812 with the numbers and block it on PAN-5972. If a
census row is above its expected count, that fix did not work: reopen with the
new census. Only the operator may revise the target.

## Main-thread load, part 2 (PAN-6151)

On 2026-12-05 a 20 s profile put half of the dashboard's main-thread time in
`child_process.spawn`, most of it three `git` processes per issue from the
single-issue derived-state door, run by timers (health, metrics) and about 18
routes. Event-loop p99 sat at 600-900 ms, and health collections that awaited
those reads kept the spawn gate in `measuring` for many minutes after a
restart. PRD: `.pan/drafts/PAN-6151.md`.

- **Branch map.** `src/lib/overdeck/feature-branch-cache.ts` lists every local
  `feature/*` branch with one `git for-each-ref` carrying
  `%(ahead-behind:origin/main)`, so `aheadOfMain` is exact (git 2.41+; older
  git, or a read whose exact listing fails, uses the two-call membership
  listing for that read only). The map is cached per project for 5 s,
  single-flight. Both the batch door and the server's single-issue door read
  it, so no route spawns `git` per issue on each read. A fetched branch that has
  no local copy, or differs from it, is also listed as `origin/feature/<issue>`,
  so its plan and its commits are found (PAN-8011; git 2.41+). Whether the commits ahead of main are
  work costs one `git log` per new branch tip (`branch-work.ts`).
- **Health specialist lifecycles in the background.** `specialistLifecycles`
  (`services/system-health-specialists.ts`) answers synchronously from the last
  completed read and starts at most one background refresh through the batch
  door with git disabled, for live review/test/uat panes only. The read gets
  the collection's panes, so it never re-reads the inventory. Specialist
  panes count as warm until the first read completes. A read still running
  after 60 s is abandoned and the next collection starts a new one; a
  generation counter drops the abandoned read's late result. A collection
  still running after 5 s logs `[system-health] collection still running
  after 5000ms: …` with each phase's duration or `pending`.
- **Inotify scan off the shared pool (PAN-6482).** `sampleInotify()`
  (`src/lib/system-health/inotify.ts`) walks `/proc/<pid>/fd` synchronously in
  a `worker_threads` worker, so it takes no libuv threadpool slot and no
  main-thread time. The async walk it replaced queued tens of thousands of
  readlinks on the 4-thread pool and took up to 270 s. The worker gives up at
  5 s and the host terminates it at 6 s; either way the scan reports `null`,
  never a partial count. The Linux collector (`linux.ts`) dates its 60 s
  inotify cache from when a scan finishes, keeps one scan in flight, waits at
  most 5 s (`INOTIFY_WAIT_MS`) for a scan it started and not at all for one
  already running, and reads the cheap `/proc` files at the same time.
- **Raise the file-watcher limit (PAN-8471).** The button of the inotify banner
  calls `POST /api/prereqs/file-watchers` (`src/lib/system-health/watch-limit.ts`).
  A root session in a browser on this computer gets the desktop's password dialog
  (`pkexec`); every other caller, and a computer without a desktop, gets
  `terminal`, and the page opens the setup terminal `file-watchers`, which runs the
  same script with `sudo`. The new limit is 2,097,152 or twice the current one. The
  script writes `/etc/sysctl.d/99-zz-overdeck-inotify.conf` and the live value, and
  the answer is `done` only after the live value was read again. A trial refuses it.
- **Bounded health phases (PAN-6177).** `boundCollectionPhase`
  (`services/system-health-phases.ts`) settles a phase that has not finished
  in 10 s with a fallback: every host signal unavailable (host sampling is
  single-flight), the last completed agent inventory at most 2 minutes old
  or an unknown work-agent count, the last runtime census or no memory
  attribution, and `[]`/`null` for docker and deploy. The sample stays
  valid, so a hung phase cannot hold the gate in `measuring`. The sampler
  cuts a whole collection off at 20 s (`collectTimeoutMs`) as an invalid
  sample, and publishes transitions without blocking the next collection.
  Signals the newest collection could not measure are `null` in the
  compatibility admission at once, whatever the hysteresis state, so the
  spawn guardrail refuses with 503. On a Mac, unknown available memory goes by
  the kernel's pressure level instead (PAN-7076). The leaf reads under those phases are
  killed after 10 s with SIGKILL (PAN-6476): `tmux list-panes -a`
  (`listAllPaneRecords`), every child of the managed tmux preflight
  (`BOUNDED_TMUX_CHILD` in `src/lib/tmux-managed-server.ts`), the process-tree
  `ps` (`readProcessTreeSnapshot`) and both reads of the inventory's tmux
  fallback probe (`listSessions({ bounded: true })` and `list-panes`). A
  killed read settles its single-flight, so the next collection reads fresh.
  A `list-sessions` that times out means a wedged server, so the preflight
  gives up instead of founding a second one, and the first tmux command runs
  10 s after it started. A killed probe read rejects the inventory, which
  PAN-6177 treats as unanswered, never as zero agents. Under a tmux policy
  that rejection comes at about 20 s (the adapter's read, then the probe's),
  or about 30 s on the first tmux call after a restart, which also waits for
  the preflight. The runtime census's own `ps` is killed with SIGKILL at 10 s
  too. The inotify scan's bound is PAN-6482 (above).
- **Metrics stuck set is single-flight.** `getStuckIssueIdsCached`
  (`routes/metrics.ts`) shares one in-flight computation across concurrent
  requests and dates its 5 s cache from when the reads settle.
- **Batched checkpoint reader.** Boot reconciliation
  (`src/dashboard/server/checkpoint-reconciliation.ts`) rebuilds each live
  agent's turn summaries with `readCheckpointSummaries`: one `for-each-ref`
  and one `diff-tree --stdin` per agent, instead of six spawns per retained
  checkpoint. Agents whose workspace directory no longer exists are skipped.
- **Prerequisite catalog.** `GET /api/prerequisites` reuses the host-tool
  catalog for 5 minutes, single-flight; `?refresh=1` (the setup banner's and
  the Get set up card's Re-check) bypasses and replaces it.
- **Setup installs.** The dashboard startup check and Home share one in-memory
  installer (`services/setup-installs.ts`). `GET /api/prereqs/installs` reports
  each target's block reason, if any, and job state (`idle`, `running`,
  `succeeded` or `failed`). The admin-only `POST /api/prereqs/installs/:target`
  starts a job for `herdr`, `tmux`, `gh` or `socat` or returns its running job
  (202). A blocked target returns 409 and an unknown one returns 400.
  Home checks status every two seconds while a job runs. On success or failure,
  the server clears the host tools cache (`refreshHostTools`), first-run check
  memo (`resetFirstRunCheckMemo`) and prerequisite catalog
  (`invalidatePrerequisiteCatalog`). Home then fetches `GET /api/prerequisites`
  again so the rows reflect the tools the server can use.
- **Transcript index (PAN-7161).** What needs the whole history of a Claude conversation
  is read from its transcript once and stored in `transcript_index` and
  `transcript_outline` (`services/conversation/transcript-index.ts`). Later updates read
  only the added bytes, also after a restart; a replaced, shortened or rewritten file is
  indexed again. One step reads at most 64 MiB (more only for one longer line), in the
  `parse` worker lane. `GET /api/conversations/:name/outline?after=<position>` runs one
  step and returns the user side's messages and the compactions after that position; ask
  again while `complete` is false. `transcript` changes when the file is indexed again:
  then drop the rows and ask without `after`. The index holds only what the transcript
  says; the route adds the recorded sender (`withOutlineSenders`, PAN-7204). The same pass
  fills `transcript_facts` (PAN-7670): the user side's texts, the finished answers with
  their first sentence, headings and question back with its `about`, and the AskUserQuestion
  calls. Other harnesses answer `supported: false`. Raise `INDEX_VERSION` when the rows
  change; it is 5 since `about` (PAN-7734).
- **Work on one conversation (PAN-7161).** The p99 line says that the server stopped;
  `[conversation-work] <function> blocked the main thread for <n> ms: <transcript>` says
  why, when one synchronous step on one conversation took over 200 ms. It is logged once
  a minute for each function and transcript, and never from a worker. Wrap a new step
  whose cost follows the length of a conversation with `conversationWork`
  (`src/lib/conversation-work.ts`). It covers the Claude, pi, ohmypi, kimi, muse and
  prime-agent parsers, the window selection and every step of a changes refresh. Not
  covered: the ACP and Codex readers, discovered sessions, the activity summary and
  attachments. `tests/unit/lib/overdeck/long-conversation-visits.test.ts` counts how often
  one action reads the rows of a 20,000-message conversation; an action that starts to
  read them more often fails there.
- **Project lookup (PAN-7159).** `findContainingProject` indexes the canonical roots
  once per loaded projects.yaml (and again after 30 s) and walks up from the path,
  so a lookup does not compare the path with every project. The pull request sweep
  looks up each folder once, not each conversation.
- **Spawn counts.** `services/child-spawn-counter.ts` counts every async
  spawn by source (`git`, `gh`, `glab`, `other`) on the `child_process`
  diagnostics channel. Each 60 s event-loop sample carries the window's counts
  as `childSpawns` (`/api/metrics/summary` `.eventLoop.childSpawns`), and the
  p99 warning line appends them.

### Live check

The targets depend on host load, so they are measured after `pan reload` ships
the change (verify `buildCommit` first), never in CI:

1. **Fresh gate after restart.** Note the time, run `pan restart --dashboard`,
   then poll `curl -s --max-time 30 localhost:3011/api/system/health | jq -r .state`
   every 5 s. Target: not `measuring` within 60 s of the restart. If it misses,
   read the `[system-health] collection still running …` / `slow collection …`
   lines in `~/.overdeck/logs/dashboard.log`; they name the slow phase. If it
   misses, a `phase did not finish` line names the phase that fell back.
2. **Loop delay and spawn counts.** After 5 minutes of uptime, run
   `curl -s --max-time 30 localhost:3011/api/metrics/summary | jq .eventLoop`
   three times, 60 s apart. Target: `p99` under 200 ms. Record `childSpawns`;
   expected `git` well under 100 per minute on an idle board.
3. **Spawn share.** Take a 20 s CPU profile of the dashboard (inspector).
   Target: `child_process.spawn` under 10% of main-thread samples.
4. Post the numbers on PAN-6151. If p99 misses but `childSpawns.git` is low,
   the remaining load is outside this issue (PAN-5972 rows for PR listings,
   docker, `du`; PAN-4544 cost scan): say so on PAN-5972 rather than reopening
   this issue.

## Polling, store indexes and list virtualization (PAN-6446)

An idle dashboard tab used to run 20+ HTTP pollers, every Kanban card and
Pipeline row scanned the whole store, and long lists mounted every row. PRD:
`.pan/drafts/pan-6446.md`.

- **Query polling is opt-in.** `lib/queryClientOptions.ts` exports
  `DEFAULT_QUERY_CLIENT_OPTIONS` (`refetchInterval: false`, `staleTime` 30 s,
  no background polling); `main.tsx` passes it to the `QueryClient`. A query
  gets its own `refetchInterval` only when it shows live server state on a
  long-lived surface and has neither another polling observer on its key nor
  an `invalidateQueries` path; static or dialog-scoped data gets none. Seven
  queries met that rule and set an interval: `metrics-summary` 60 s,
  `issueCosts` 60 s, session trees 30 s, `mobile-conversations` 15 s,
  `planning-state` 30 s, `drawer-workspace` 60 s, `project-changes` 60 s.
  `refetchOnWindowFocus` stays on, so a returning tab refreshes stale data.
- **Local conversations have their own key.** `/api/conversations?linked=0`
  is cached under `['conversations', 'local']` (`CloisterStatusBar`,
  `useConfluenceData`), so it never overwrites the all-machines
  `['conversations']` list. `CloisterStatusBar` fetches it only while its
  restart popover is open.
- **The cost stream is one rolling window.** `hooks/useCostStream.ts` caches
  one entry per `limit` (`['cost-stream', limit]`) holding the events, the
  per-issue lists and the `since` cursor (the largest `ts` across `byIssue`,
  because the server caps `events` at 50). `mergeCostStream` drops repeats
  and keeps the newest `limit` entries, so the total no longer collapses to
  the latest batch. The route (`GET /api/costs/stream`, PAN-4544) answers from
  `cost_events` in `overdeck.db` through `CostResolver.recent`, never from
  `events.jsonl`: a synchronous read of that log stopped every other request.
  With `since`, a page holds the rows at or after it, oldest first from there,
  so a client that passes back the largest `ts` it got misses none. Without
  `since`, it holds the newest rows. Every list in the answer is oldest first.
  `limit` defaults to 50 (also for a value that is not a whole number above 0)
  and is at most 1000; a `since` that is not a time gets status 400.
  `memory-extraction` rows are left out.
- **O(1) store lookups.** `lib/store.ts` derives `issuesByIdentifier` and
  `agentsByIssueId` index maps once per slice reference and exports
  `selectIssueByIdentifier` and `selectActiveAgentForIssue` (live agent,
  then `agent-<issue>`, then the first). `useIssueActions` uses them.
- **Action menus mount on demand.** An `overflow-only` `IssueActionMenu` with
  no pins (each Pipeline row) renders a button-only shell, named "Issue
  actions", until it is first opened; only then does it mount
  `useIssueActions`. On a device that can hover, a non-pinned Kanban card
  mounts its action row on first hover, focus or right-click. A Kanban card
  still runs one `useIssueActions`, through its always-visible Start/Resume
  chip (`StartAgentCta`), down from three.
- **`useVirtualList` is the only way to virtualize.** `lib/useVirtualList.ts`
  wraps the `Virtualizer` class from `@tanstack/react-virtual` and compiles
  with no React Compiler skip; calling `useVirtualizer` directly adds one
  skip per file. It ignores 0x0 rect reports and keeps the estimate for a
  0 px row, so happy-dom tests see a bounded window. Rows render absolutely
  positioned inside a `position: relative` box of height `totalSize`, with
  `ref={list.measureElement}` and `data-index`. A list that reaches its end
  stays there while its rows get their real heights (PAN-7537): on the end
  means on the end now, or on the end the list had when the scroll was asked
  for or last moved, because an animated scroll goes to that one. Only a first
  measurement keeps the end; a row that grows later, for example because a
  person opened it, and rows that are added move nothing. The hook sets
  `shouldAdjustScrollPositionOnItemSizeChange` for this and repeats
  virtual-core's own rule in it, so compare the two when you update the
  library. Grouped lists flatten into
  header and item rows; the Pipeline keeps its phase headers sticky with a
  `rangeExtractor` that always includes the header of the phase at
  `rangeStart`, and Kanban columns over 25 cards keep the dragged card in
  range. For `ConversationList`, `findScrollParent(list)` finds the
  Conversations pane. Its header and controls scroll with the rows, so
  `getListElement` returns the list itself to measure offsets from its top.
  Virtualized today: the Kanban all, backlog and canceled lists, flat Kanban
  columns over 25 cards, the Pipeline, the ActivityPanel streams and the
  ConversationList. Since PAN-6485 an expanded group's nested child and lane
  rows are separate virtual rows (`appendNodeRows`), each rendered through the
  memoized `ConversationListItem`, so expanding a 100-lane parent mounts only
  the visible lanes and a poll re-renders only the lanes that changed.
- **Narrow subscriptions.** `ActivityPanel` polls only the active stream's
  REST queries. `AgentsMenu` subscribes only to `useAgentsWorking` and
  the token rate, which changes once a minute (PAN-7208), while closed. `useSharedTick` keeps one timer per interval, so a 30 s
  subscriber no longer slows 5 s clocks. A God View `AgentCard` selects its
  own agent's status and permission flag, and its uptime uses the shared
  1 s tick. `Breadcrumb` and `AgentsMenuPopover` read `['conversations']`
  passively (`staleTime: CONVERSATIONS_SHARED_STALE_MS`, 10 s, no
  `refetchInterval`); `useAgentsWorking` and `ConversationList` own the
  polling. `ConversationList` debounces the `conversation.created`
  invalidation by 750 ms (PAN-6485).
- **Snapshot cache off the connect path.** `lib/snapshotCache.ts` caches a
  stripped copy (issue descriptions over 512 characters truncated and marked
  `descriptionTruncated`, `recentActivity` omitted), and the store writes it
  through `scheduleSnapshotCacheSave`, which coalesces writes into one
  `requestIdleCallback` (50 ms timer fallback). The server sends the same
  512-character prefix: `GET /api/issues` and the read model's `cleanIssues`
  (snapshot and `issues.delta`) project rows through
  `services/issue-list-projection.ts`; `GET /api/issues/:id` and
  `GET /api/issues?includeDescriptions=1` (Issues → Search descriptions) return
  full text, and `useIssueRecord` refetches the full row when the listed
  row's `updatedAt` is newer (PAN-6485).

## Main-thread load, part 3 (PAN-6174)

A 15 s profile on 2026-12-05 (23:40 UTC, build `aaac2893a`) put 59.4% of
main-thread time in `spawn`, after PAN-6151 (#6167) removed the per-issue
`readBranchWithGit` rows. What remained: the workspace detail route spawning
about 10 children per request per viewer every 30 s (git status reads through
a shell, `docker ps`/`inspect`, `gh pr view`, `git stash list`, an unconditional
`tmux capture-pane`), the agents listing running three piped shells per agent,
the agent output service capturing tmux every 3 s for a subscribed agent with
no pane, the tmux-policy inventory running one `list-panes` per session, every
worktree's `du` coming due on the same 15-minute tick, and #6167's spawn
counts naming only the binary. PRD: `.pan/drafts/PAN-6174.md`.

- **Workspace status reader** (`services/workspace-status-reader.ts`): git
  status in two `execFile` calls (porcelain v2), ahead/behind in one, each
  cached 10 s per repo and shared by the workspace detail route and the
  agents listing; container names from the Docker collector's snapshot
  (≤ 15 s old) or one shared `docker ps`; container status cached 10 s and
  the MR URL 30 s per issue.
- **Stash list per repo** (`listStashesCached`, `src/lib/stashes.ts`): keyed
  by the common git dir read from `.git`, cached 15 s, display only; stash
  mutations read `listStashes`, and `dropStash` invalidates.
- **tmux**: the workspace route reads the 2 s session-name snapshot and
  captures only a session that exists; the agent output service skips a
  capture when neither the inventory nor tmux lists the agent; the
  tmux-policy inventory probe runs one `list-panes -a`.
- **`du` slots**: each worktree owns one minute of the 30-minute cycle
  (`nextWorktreeSlot`), so a tick measures about a thirtieth of them; `du`
  runs one at a time, and only while `/api/resources` had a viewer in the
  last 5 minutes (PAN-6438). An idle tick reads only the filesystem totals,
  and the first viewer after idle starts a full tick at once. Never-measured
  or overdue worktrees (a cold boot, or the first tick after an idle spell)
  are measured at most 4 per tick (`DISK_WORKTREE_MAX_PER_TICK`), while
  on-slot and resampled worktrees always run (PAN-6483).
- **Spawn callers**: the counter attributes each spawn to
  `<command> <subcommand> <caller>` from its argv and its stack
  (Effect-wrapped helpers show only `try` above the wrapper, so their
  subcommand names them); each 60 s sample carries the top 60 as
  `childSpawnCallers` (`/api/metrics/summary` `.eventLoop.childSpawnCallers`),
  and the p99 warning appends the top 8 as `; top spawn callers: …`.
- **Worktree settings** (PAN-5972): host git in a worktree is told the harmless
  settings of its `config.worktree` (`worktreeSettings`,
  `src/lib/git/host-git-dir.ts`). Reading them starts a `git config`, so the
  answer is kept until the file changes (inode, size, mtime, ctime). A failed
  read, or a file that changed in the last 2 s, is not kept.
- **Branch questions** (PAN-5972): the feature-branch map, the resource
  discovery branch listing and the pipeline membership refs ask git again only
  after a branch moved. `createRefStoreMemo` (`src/lib/git/ref-store-memo.ts`)
  compares the state of the ref folders, `packed-refs` and `HEAD`, and starts
  no process to do it. The SageOx merge guard and the Flywheel health strip use
  it too. Use it for a new question that depends only on issue branches (at any
  depth, `feature/a/b`), the default branch, tags and commits; an answer lasts
  an hour at most. `gitWorktreeList` (`src/lib/git/worktree-list.ts`) does the
  same for the worktree list, a minute at most.
- **Checkpoints on activity** (PAN-5972): `startCheckpointCaptureOnActivity`
  compares `workingTreeStamp` (`src/lib/checkpoint/working-tree-stamp.ts`, one
  `git status` and the times of the files it lists) with the agent's last
  checkpoint and takes none when they match. A checkpoint, its listing and its
  diff start about 16 processes. A conversation's turn snapshots
  (`captureTurnCheckpoint`) always get a ref, but commit the last tree again
  while the stamp matches: 3 processes. A message to the agent waits for that
  snapshot, so its stamp uses `{ atOnce: true }`: a direct `git status`, outside
  the limit on background children. A capture whose caller gave up writes no ref.
- **A checkpoint reads only changed files** (PAN-7276): its temporary index starts as a
  copy of the worktree's own index (`src/lib/checkpoint/own-index.ts`), reset to HEAD
  with `git read-tree --reset`. It then lists what `git read-tree HEAD` lists, without
  staged changes and conflicts, but keeps the file times, so `git add -A` does not hash
  every file for each message. The copy gets the time of the original, rounded down to a
  second: git finds an edit made in the second the index was written only by that time.
  Git never writes to the worktree's own index. When a file is marked assume-unchanged or
  skip-worktree, or the index cannot be used, the checkpoint starts from a new index and reads
  every file, and the log says so once per folder and reason. An unchanged file keeps
  the content HEAD has for it, also where its `.gitattributes` would now store it
  differently. The runtime files (`checkpointStateExclusions`) then leave the index in one
  `git update-index`, because `git rm` takes them out one at a time.
- **Plain `gh api` reads** (PAN-5972): the server sends these itself
  (`src/lib/github-quota/gh-api-fetch.ts`) with the token `gh` uses, so
  `runGh` meters and pauses them as before. An option it does not know, a
  proxy, or a failed connection goes to `gh`. CLI commands always start `gh`.
- **Timers** (PAN-5972): a poller that needs only tmux session names uses
  `readTmuxSessions`, not the runtime census, which starts `ps` and
  `list-panes`. A census of the last 5 s answers it without a process. Check
  and status webhooks refresh a repository's open PR listing every 15 s, a
  change of the PR itself every 6 s (`pr-webhook-freshness.ts`). The Docker collector polls every 10 s
  (`DOCKER_POLL_INTERVAL_MS`).
- **Branch map failures**: a deterministic failure is cached like a listing;
  a transient one is not and serves the last good map; the git version probe
  is single-flight. A failed prerequisite check keeps the last good report.
- **The spawn helper** (PAN-7253, `src/lib/spawn-helper/`): Node starts a child
  with `fork`, and the kernel copies the page tables of the server's memory
  outside the JavaScript heap while the main thread waits, about 30 ms each on
  a busy host. So `spawn-helper-boot.ts`, the server's second import, starts a
  small Node process, and `execFileRead(file, args, options)` lets it start
  the program: under 1 ms of main-thread time, and the same result and errors
  as a promisified `execFile`.
  - Use `execFileRead` for a program that **only reads**. When the helper
    dies, what it was running is asked again directly.
  - Use `execFileOnce` for a program that writes only what its caller can
    throw away and begin anew (PAN-7387). When the helper dies, it rejects
    with `SpawnHelperLostError` and starts nothing again: the lost program can
    still run. A checkpoint is the one caller. A try that lost the helper
    refuses every later git, because a capture ignores some errors on
    purpose, and the whole checkpoint is taken once more with a new temporary
    index, unless its caller stopped waiting.
  - A merge, push, fetch, commit on a branch, message or any other write uses
    `execFile`.
  - `backgroundExecFile`, `runGh` for known reads (`isGhRead`), the tmux
    queries, `ps`, the Docker polls, the git guard's own reads, the reads
    of a checkpoint and what a conversation stop looks up (PAN-7490) use
    `execFileRead`. An option it does not take starts directly. A
    wrapper that also writes picks by the exact command (`DOCKER_READS`,
    `PR_HEAD_READS`), never by a guess.
  - `input` in its options is text for the program's standard input, for
    example a list of commits for `git diff-tree --stdin`. The input then ends.
  - `isGhRead` takes a GraphQL text for a read only when it begins with the
    query, so put fragments after it (PAN-7380).
  - Each request carries the whole environment as the caller gave it, so a
    pinned git environment (PAN-6895) arrives unchanged. The helper logs
    nothing. It ends its programs and itself when the server goes away.
  - Without a helper (a `pan` command, a test, after it died) both functions
    are `execFile`. It is started again after 1 s, then up to 60 s later.
  - `spawn-helper.mjs` is copied beside the bundle, not bundled, and imports
    only Node, so that it stays small. The desktop staging script copies it too
    and asks it for one program under the packaged Electron.
  - A read that ignores the signal of its `timeout` gets SIGKILL 2 s later. A
    helper that is silent 5 s after that is killed and replaced.
  - `/api/metrics/summary` `.eventLoop.childSpawns` counts all starts, and
    `.eventLoop.helperStarts` how many of them the helper made. In
    `.eventLoop.childSpawnCallers`, `viaHelper` says the same for each caller;
    a frequent caller without it is a candidate to move, if it only reads.
- **The server's malloc setting** (PAN-7253, `src/lib/server-malloc-env.ts`):
  what the server still starts itself costs time for each page of memory
  outside the JavaScript heap. Every command that starts the server (`pan up`,
  `pan restart`, `pan reload`, `pan serve`, `pan dev`, the local dashboard of
  `pan join`, and the supervisor through `pan restart`) sets
  `MALLOC_MMAP_THRESHOLD_=131072`, so that glibc gives the buffers of large
  file reads back once they are freed; by default it keeps them. A value the
  operator set wins. `path-env.ts` removes it from the environment, so nothing
  the server starts inherits it. The desktop app does not set it: Electron has
  its own allocator, and the setting changed nothing there.
- **A new build starts its own server** (PAN-7253, `src/cli/dashboard-launcher.ts`):
  `pan reload` runs in the old version. It keeps the lock, the approval, the
  stop, the health check and the way back, and lets
  `dist/dashboard-launcher.js` of the new build start the server, so that a new
  start setting holds on the first reload. It asks the launcher with `--check`
  before the old server stops, and starts the server itself when the build has
  no launcher that runs. After the start there is no second try, because a
  launcher that failed may have started a server. What the launcher writes to
  stderr, such as the PAN-2804 `systemd-run` warning, `pan reload` writes to
  its own stderr (PAN-7414). Older versions call this file: keep accepting
  `--check` and the fields of `LaunchRequest`.
- **The limit on background children** (PAN-6176, `src/lib/background-exec.ts`):
  `backgroundExecFile` runs at most 8 children together and starts at most 2
  in one turn of the event loop; the rest wait, first come, first served. Every
  child has a timeout (30 s by default). One that ignores the SIGTERM is killed
  5 s later and its slot is given back.
  - First in line: the reads of a project's first scan after a start
    (`runBackgroundFirst`, PAN-7251), because pages show "loading" until it
    ends. They start sooner, not in addition: the limit is the same. The log
    line `first scan of <project>` says how long its children waited and ran.
  - Behind the limit: the feature-branch map, the resource discovery branches,
    the project-wide membership gather, `git worktree list` for the issue
    states, the `origin` and remote checks of the PR listings, workspace git
    status, the Conversation Changes reads, and every `gh` call whose caller is
    in `NON_ESSENTIAL_GITHUB_CALLERS`.
  - Never behind it: merges, verdicts, pushes, the git questions close-out
    asks about one issue, turn snapshots, tmux, and `docker ps` for a pending stack operation. They call
    `execFile` directly.
  - A slot covers one child. Do not call `backgroundExecFile` from code that
    already holds a slot, and prepare the environment before the call.
- The health-collection timeouts are #6177.

### Live check

The targets depend on host load, so they are measured after `pan reload`
ships the change (verify `buildCommit` first), never in CI:

1. **Loop delay and callers.** After 5 minutes of uptime with 14+ live agents
   and workspaces, run
   `curl -s --max-time 30 localhost:3011/api/metrics/summary | jq .eventLoop`
   three times, 60 s apart. Target: `p99` under 200 ms. Record `childSpawns`
   and `childSpawnCallers`.
2. **Spawn share.** Take a 20 s CPU profile of the dashboard (inspector),
   with the drawer open on an issue that has a workspace. Target:
   `child_process.spawn` under 10% of main-thread samples.
3. Post the numbers on PAN-6174.
4. If a target misses, read `childSpawnCallers`: forge listings (`gh pr list`,
   `glab …`) go to PAN-5972; any `tmux …` caller above 60 a minute gets a new
   issue naming that caller; a workspace reader above 60 a minute means a
   cache is not being hit, which reopens this issue.

### Live check: Conversation Changes (PAN-6185)

The Conversation Changes git budget depends on how many conversations are
open and where, so it is measured after `pan reload`, never in CI. The unit
proxy, `tests/unit/lib/overdeck/conversation-changes-spawn-budget.test.ts`,
gates the PR.

1. After `pan reload` (verify `buildCommit`), with 10 conversations open, run
   `curl -s --max-time 30 localhost:3011/api/metrics/summary | jq .eventLoop.childSpawnCallers`
   three times, 60 s apart.
2. Sum the Changes-path callers: `readState`, `listAttributedCommits`,
   `listConversationCommits`, `listCommitFiles*`,
   `resolveConversationGitInfo`/`readGitInfoFresh`, `listTurnSnapshots`,
   `repoRootForDir`, `listLocalShas`/`readLocalShas`,
   `listUncommittedFiles`. Target: under 30 a minute.
3. Post the numbers on PAN-6185.
4. A Changes-path caller still above 10 a minute gets a follow-up issue that
   names it.

## Main-thread load, part 4 (PAN-6440)

The dashboard server still blocked its event loop with synchronous file reads
and child processes on hot paths: `projects.yaml` stat calls inside per-issue
loops, a sync scan of every agent `state.json` every 10 s, 512 KB transcript
tail parses every 5 s, sync backlog reads per request, a full sequencer
transcript re-read per poll, duplicate 2 s pollers per open tab, and
`execFileSync` at conversation stop. `GET /api/agents` also ran one SQL query
per agent. PRD: `.pan/drafts/pan-6440.md`.

- **Projects lookups** (`src/lib/projects-lookup-cache.ts`):
  `loadProjectsConfigSync()` skips its `existsSync` + `statSync` for 2 s after
  a check (`PROJECTS_STAT_TTL_MS`; 0 under Vitest unless a test opts in with
  `_setProjectsStatTtlForTests`), and `invalidateProjectsConfigCache()` resets
  the window. `resolveProjectFromIssueSync()` does one lookup in a prefix index
  built once per parsed `projects` object. For a prefix that several projects
  share it answers with the ticket's home, or null when no home is chosen
  (PAN-7807). It takes an optional config snapshot, which
  `GET /api/issues` passes so the whole issue loop reads one config.
- **Agent states**: `listAgentStatesAsync()` re-lists `~/.overdeck/agents/`
  only when the directory's mtime changes, reuses each parsed `state.json`
  while its `(mtimeMs, size)` holds, reads at most 16 files at a time and
  returns shallow copies (nested objects are shared; never mutate them).
  `listRunningAgents()` now reads through it instead of the sync scan.
- **`GET /api/agents`**: reads states through `listAgentStatesAsync()`, builds
  rows at most 8 at a time, then reads run costs with one `readAgentRunCosts()`
  call over the visible rows only. Concurrent cold-cache requests share one
  build (`agentsCache.inFlight`); a build that `invalidateAgentsCache()`
  superseded never writes the cache. PAN-6480: before any per-agent read, the
  route drops historical agents: an agent stopped over an hour ago whose issue
  the tracker cache reports closed, or one stopped over 7 days ago whose issue
  the cache does not know. An agent whose `remote-state.json` says
  `location: 'remote'` is never dropped, because a remote relaunch can leave
  an old local stop in `state.json`. Every stopped agent is aged by one
  timestamp (`agentStopTimestampMs`: pane state change, runtime activity,
  stamped `lastActivity`, then `stoppedAt`). Only agents stopped over an hour
  ago reach `loadIssueStatesForIssues`, `health.json` is read only for
  returned rows, and the 5 s cache runs from when the build finished.
- **Pending-input scans**: `scanPendingInputs()` stats the transcript
  asynchronously and returns a cached result while its `(size, mtimeMs)` holds
  (`src/lib/pending-inputs-cache.ts`, 512-entry LRU, structured clones). A
  failed read is never cached. A second, separate 512-entry LRU in
  `src/lib/pending-input-window.ts` memoizes the PAN-6682 carry scan by
  `(path, ino, offset)` so a rescan reads only newly appended bytes.
- **Needs-You**: `buildNeedsYou()` and the push service share one
  pending-input conversation read (`readConversationsPendingInputShared()` in
  `services/needs-you-feed.ts`): one read in flight, a success reused 5 s, a
  failure never reused and passed on with its status. `wakeNeedsYouPush()`
  drops the shared read before it scans. The feed also had a bug: it kept a
  read only when `status === 200`, but a successful `ConversationReadResult`
  has no status, so `conversations` was always empty. The Needs-You counts
  (`GET /api/needs-you`, `GET /api/machines/needs-you`, the link heartbeat
  hash and the live-activity count) now include waiting conversations.
- **Backlog**: `buildClassifyLookups()` is async and reads disk up front (the
  main specs dir and `workspaces/`, then together the landings, the agents dir
  and the workspace spec dirs). Each spec dir is listed once, for the planned
  check and for the plan scopes, each at most 64 at a time. The planned check
  covers the `candidateIssues`, or every `feature-*` workspace when none are
  given; the issue-state route passes its one issue. `loadStartSelectionInput()`
  reads the order books beside the lookups, and the sequence route the drafts
  dir beside both, because reads that wait for each other cost one turn of the
  event loop each, and a busy turn takes 120 to 250 ms (PAN-8573). The routes
  read `sequence.md` through a cache keyed by `(mtimeMs, size)` that keeps
  absent and invalid apart; the POST routes parse their own copy and drop the cache entry after
  writing. `GET /api/backlog/sequencer-status` caches the manifest total and
  tails the sequencer transcript: each poll reads only appended bytes, and a
  new path, replaced file (dev/ino) or truncation starts the count over.
- **Conversation pollers**: every stream for one parent transcript shares one
  subagent poller and one background-task poller, keyed by `sessionFile`
  (see `docs/CONVERSATION-SUBAGENTS.md` and
  `docs/CONVERSATION-BACKGROUND-TASKS.md`). The subagent poller's
  task-notification scan runs on the main thread, so it reads only the end of
  the transcript and keeps its position between viewers (PAN-7155). A main
  thread busy past the RPC client's 5 s ping interval used to make every client
  reconnect, and each reconnect scanned the whole transcript again. The browser
  now keeps its socket for 20 s after it last heard from the server
  (`BUSY_SERVER_GRACE_MS` in `src/dashboard/frontend/src/lib/wsTransport.ts`, the
  `pingTimeout` of the RPC client),
  so a busy server drops nobody and a dead socket still closes within 30 s.
- **Conversation stop**: `stopConversationRuntime()` finds the managed tmux
  server PID with `findManagedServerPidAsync()` (`src/lib/tmux-server-pid.ts`):
  an async `systemctl` MainPID on Linux, else the lowest PID in the process
  table whose args contain `tmux -L <socket>`. The sync
  `findManagedServerPid()` stays for CLI callers.

## RPC between versions (PAN-4551)

A page and its server can run different versions of Effect: a page stays open over an update, and a page
or the phone app opens linked machines that were not updated. Versions up to 0.102 run Effect
`4.0.0-beta.73`, newer ones `4.2.2`. On `/ws/rpc` they differ in two things.

- **Request ids.** `4.2.2` sends numbers by default. A `beta.73` server takes only strings, answers a number
  with `Defect: Invalid request id`, and that ends every call and stream of the socket. So `makePanRpcClient`
  in `wsTransport.ts` counts in strings. A `4.2.2` server returns an id as it got it, so an old page works
  without a change. Remove the string ids when no supported version runs `beta.73`.
- **Unknown methods.** A `4.2.2` server fails only the request that names a method it does not know. A
  `beta.73` server ends every stream of the socket (PAN-7208), so a page must still ask
  `GET /api/environment` before it calls a method that an older server may lack.

`ws-rpc-version-skew.test.ts` (old page, new server) and `wsTransport-old-server.test.ts` (new page, old
server) hold both directions.

## Main-thread load, part 5 (PAN-6439)

The server rebuilt a full read-model snapshot on hot internal paths, resent
the whole issue list when one issue moved, validated each event once per
WebSocket subscriber, and wrote derived activity to SQLite twice. PRD:
`.pan/drafts/pan-6439.md`.

- **Read-model accessors** (`read-model.ts`): internal callers read
  `getAgentSnapshots`, `getAgentById`, `getAgentIssueLookup` (the same `Map`
  until `agentsById` changes), `getBriefingSnapshot` and
  `getDetailedActivity`. They read the in-memory state only. Only the
  `getSnapshot` RPC (initial connect, reconnect) builds a full snapshot.
  `readAgentSnapshots()` (Needs-you, Live Activity), the checkpoint handler
  and `subscribeIssueEvents` use the accessors. Pane trust no longer needs a
  snapshot: the inventory listener, the first finished inventory read and
  every accessor read mark it, and while the inventory is degraded an
  accessor read starts a non-awaited, TTL-gated `getBackendPanes()` so a
  dashboard with no browser attached still recovers.
- **Live briefing**: the session-context writer refreshes only on
  `agent.created`, `agent.started`, `agent.stopped`, `agent.status_changed`,
  `agent.heartbeat_dead`, `planning.started`, `backend_pane.changed`,
  `backend_pane.removed` and `memory.status_updated`. It debounces 2 s and
  writes at most 10 s after the first trigger of a burst (`maxWaitMs`).
- **WebSocket validation**: `ws-rpc-event-filter.ts` broadcast-filters and
  schema-validates each emitted `StoredEvent` once for all subscribers (a
  `WeakMap` per event object); a rejected event logs once. `replayEvents`
  applies the same filter. `pipeline.journal` is a `DomainEvent` union member
  but server-only: the dashboard streams never broadcast or replay it.
- **Event store**: `withWorkspaceId` caches `issueId → workspaceId` per store
  (a found id 30 s, "no workspace" 1 s, at most 2,048 entries; `workspace.*`
  lifecycle events drop the entry). `emitOnly` copies payloads with
  `toJsonSafe` (`json-safe.ts`, JSON semantics without a string round trip).
  `appendAsync` batches writes over 25 ms (`ASYNC_FLUSH_WINDOW_MS`); a queue
  of 100 flushes on the next microtask. Inside the window a synchronous
  `append()` is written before an earlier `appendAsync()`.
- **Detailed activity**: `activity.detailed` is in memory only
  (`emitActivityDetailed` uses `emitOnly`, deferred one microtask). The
  Detailed tab is empty after a restart and fills as events arrive; SSE
  replay does not return it, though live SSE subscribers still get it.
  `GET /api/activity/detailed` reads the read model, oldest-first. Boot
  purges older persisted rows (and rows the deacon child, which cannot
  `emitOnly`, wrote).
- **Backend panes**: `BackendPaneCache.apply()` returns the panes it changed,
  and the Herdr stream publishes exactly those, with no map copies and no
  JSON diff. TTL refreshes compare panes with `panesEqual`.
- **Terminal backpressure** (`pty-hub.ts`): a client more than
  `PTY_WS_HIGH_WATER_BYTES` (8 MiB) behind — socket buffer plus the next
  frame, output queued while it loads its snapshot, or both at the ready
  handoff — is closed, and `XTerminal` reconnects with a fresh snapshot. The
  queued output merges at its chunk cap instead of dropping chunks.
  `OVERDECK_PTY_DIAG=1` turns on per-PTY throughput logging.
- **Stale tabs**: a tab running the previous bundle cannot decode the new
  `issues.delta` shape; its live updates stall until the operator clicks
  Reload on the new-build banner.

## Work dock (PAN-5289)

The work dock sits at the right of the Stage: `.stage` is a row of
`.stageMain` (PaneBar, pane area, terminal drawer) and `<WorkDock>`
(`components/dock/WorkDock.tsx`), full Stage height.

**Inline or overlay (PAN-6977).** The dock shares the Stage with the pane by
the side-panel rule in `components/frame/sidePanelFit.ts`:
`room = Stage width − 400 px` (`PANE_MIN_WIDTH`). If `room` is at least the
dock's 260 px minimum, the dock is inline at `min(saved width, room)`, so the
pane never gets less than 400 px. Otherwise, in a Stage under 660 px, the dock
is an overlay at `min(saved width, Stage width)`, drawn over the pane with a
scrim that closes it. The rule reads the Stage's width, measured from both the
closed 0-width element and the open aside, which a mode switch does not
change, so it cannot flicker. Only a drag saves a width; a click on the
handle does not (PAN-7073). A dock nobody asked for never covers the page: a
dock restored open from storage (`openSeq` 0), or one that was inline,
closes when the Stage gets too narrow for it, and widening the window does
not reopen it. The store remembers the `openSeq` last shown inline as
`besideSeq` (PAN-7073), which survives leaving the page, unlike a component
ref: a dock left open on a wide page stays closed on a narrow return. A dock
opened while the Stage is narrow (a new `openDock`) shows as an overlay. In
an overlay, a pick (the active tab or the layout changes without a new
`openDock`) closes it, so the opened file is visible; the store also counts
every file the Stage opens through `openBeside` as `fileOpenSeq` (PAN-7073),
so a reused preview tab, another line of the active file and the file that
is already active all close the overlay too.

**Focus and Escape (PAN-7073).** The dock, the Activity feed and the left
column drawer share one hook, `components/frame/useOverlayPanel.ts`. It
gives no focus trap and no `role="dialog"`/`aria-modal`: these panels are
navigation and tool regions, not dialogs (D-2). The panel itself gets the
focus whenever it starts to cover the page, for any reason, unless something
inside it already has it (D-4); when it closes the focus returns to its
opener, unless the focus has already moved elsewhere (D-9). An open menu or
dialog is detected in the DOM, in the capture phase, before any handler can
remove it, because several popovers close on Escape without
`preventDefault()` (D-5). This sees only a `role="dialog"`/`"alertdialog"`
or `role="menu"` element, so a full-screen overlay with its own Escape
handler needs one of those roles or it closes together with the panel
behind it; `CommandPaletteHost.tsx` and `PlanDialog.tsx` carry `role="dialog"` for
this reason. The panels stack by level — the dock at level 0, the feed and
the left column at level 1 — and only the top one takes Escape (D-6).

It has the tabs Files,
Changes, Search and Live; Live renders only when it has items. Closed, it is a
0-width element, so its shortcuts and Go to file still work. `dock/*` never
imports `Stage/index.tsx`; it reaches the deck through `useStageDeck()`, and
every file it opens goes through `openBeside`.

### Dock scope

`deriveDockScope` (`components/dock/dockScope.ts`, pure) maps the active pane
to the dock root, the Changes source and the scope-line header. First match
wins:

1. A `rootOverride` whose `rootOverrideAnchor` is unset or is the active pane
   id. The override belongs to the tab that was active when it was set; nothing
   clears it on a tab change, and **Follow tab** clears it.
2. An agent pane bound to a known conversation: `rootIdForConversation`; a
   `null` root gives the reason `linked` or `outside`.
3. A pipeline-session agent pane (`agentId` + `issueId`): `issue:<ID>`.
4. An issue pane: `issue:<ID>`.
5. A code pane: its root and file (`revealPath`); Changes follows the first
   conversation leaf of the layout, else the root kind.
6. Anything else: the deck's project root, found by key or name
   (`findRegisteredProject`), or `no-project`.

### Data sources

Conversation paths are repo paths; `toRootPath` maps them to root paths before
any explorer call, dot, filter or reveal.

| Changes source | File list | Diff of a committed file | Diff of an uncommitted file |
|---|---|---|---|
| `conversation` (chips This conversation, Last turn, Not committed) | `GET /api/conversations/:name/changes?scope=conversation\|turn\|uncommitted` | `GET /api/diffs/compare?repo=<repoRoot>&base=<sha>^&head=<sha>&file=<repo path>` | explorer `readFile` of HEAD and the working copy, diffed with `parseDiffFromFile`; or `GET /api/conversations/:name/changes/file` when the root is `null` or the file is outside it (PAN-6993) |
| `conversation` (chip All of main today) | `…/changes?scope=main` | same compare call | — |
| `root` (issue or edit workspace) | explorer `gitStatus`: entries → "Not committed yet", committed → "Committed on <branch>" | issue root: `GET /api/agents/<agentId>/diffs/vs-main?file=` | `readFile` × 2 |
| `project-main` | `GET /api/projects/:projectKey/changes?since=<local midnight>`; a commit's files from compare | compare with `&file=` | `readFile` × 2 |

`useConversationChanges` polls every 5 s only while the conversation is
working and refetches on explorer watch batches; it subscribes only while its
query is enabled. `useScopeChangedPaths` turns the scope=conversation answer
into the changed-here set (tree dots, the "Only what this conversation changed"
filter, Search dots, Go to file ranking).

### activeDock and shortcuts

The mounted dock publishes `{ deckKey, activePaneId, rootId, changedPaths,
openFile, revealFile }` in `components/dock/activeDock.ts` and clears it on
unmount (only while it still holds its deck). The `Ctrl K` palette, mounted
outside every Stage, reads it in `palette/fileProvider.ts` for its Files scope.
The dock registers `dock.files` (⌘⇧E / Ctrl+Shift+E), `dock.changes`
(⌘⇧G / Ctrl+Shift+G), `explorer.content-search` (⌘⇧F / Ctrl+Shift+F) and
`explorer.quick-open` (⌘P / Ctrl+P) as `global` registry shortcuts, which win
over Monaco; the diff view registers `dock.diff-next` (`J`) and
`dock.diff-prev` (`K`) as `not-editing` shortcuts. The Files toggle rule is
`useWorkDockStore.toggleTab(deckKey, tab, shownTab?)`: the dock passes the
tab on screen, the left column's Files item passes none (PAN-5448).

### Go to file ranking

`fileMatchTier` (server `services/explorer/search.ts`, client
`explorer/search/fileMatch.ts`, one JSON case table for both) ranks a path
for a query, first true wins, with `q` the trimmed lowercased query and `base`
the text after the last `/`:

| Tier | Condition |
|---|---|
| 0 | `q` has no `/` and `base === q` |
| 1 | `q` has no `/` and `base` starts with `q` |
| 2 | `q` has no `/` and `base` contains `q` |
| 3 | the path contains `q` |
| 4 | `fuzzyScore` matches |

`searchFiles` sorts by tier, then path length (tiers 0–3) or fuzzy score
(tier 4). The client stable-sorts by tier, then files changed here first.

## Work destination routes (PAN-6510)

Board, List, Merge and Analytics are the tabs of one **Work** page. They keep their `Tab` ids (`kanban`, `pipeline`, `awaiting-merge`, `metrics`), so last-tab storage, `IssueAddressRoute`, the desktop bridge and the `dashboard_tab` telemetry enum need no change. `AppRoutes` renders `WorkView` (`App/factory-work.tsx`) for any of them.

| File (under `src/dashboard/frontend/src/`) | Role |
| --- | --- |
| `lib/work/workRoute.ts` | The route model: view ↔ tab maps, legacy path mapping, the shared parameters, the last-Work URL, `setWorkFilter`, `useWorkRoute` and `matchesWorkQuery`. It must not import `App/routes.ts`, which imports it. |
| `App/factory-work.tsx` | `WorkView`: the header (tab list, **Project** select, **Find work**), the filter indicator and the lazy panels. |
| `components/work/WorkIssues.tsx` | Board and List (PAN-8035): the filter bar and one selection of issues, drawn by the layout. It stays mounted while the layout changes. See [ISSUE-VIEW.md](ISSUE-VIEW.md) "Work: one selection, two layouts". |
| `components/work/merge/WorkMerge.tsx` | Merge (PAN-8036): ready issues, the merge train, blocked issues, the merge policy and the force rows. See [ISSUE-VIEW.md](ISSUE-VIEW.md) "Work, Merge". |
| `lib/work/workFilters.ts` | The filters of Board and List in the address: `readWorkFilters`, `writeWorkFilters` and `WORK_FILTER_PARAMS`. |
| `App/routes.ts` | `TAB_PATHS` sends the tabs to `/work/board`, `/work/list`, `/work/merge` and `/work/analytics`; `getTabFromPath()` still resolves the legacy paths, and `normalizeCurrentRoute()` rewrites them in place. |

**Shared parameters.** `project` (one registered project key), `q` (search text) and the issue drawer's `issue`, `tab` and `agent` (`lib/store.ts` `replaceDrawerUrl`) are `SHARED_WORK_PARAMS`, and so are the filters of Board and List (`WORK_FILTER_PARAMS`: `show`, `phase`, `blocked`, `noPr`, `ready`, `closedOut`, `done`, `sort`, `group`), so every change of the tab carries them (PAN-8035). Merge, Analytics and Feedback read none of the filters. Every other query key belongs to one view, for example `spend` of Analytics. The URL is the only store: `useWorkRoute()` is a `useSyncExternalStore` over `pathname + search`, re-read on `popstate` and on `WORK_ROUTE_EVENT` (`overdeck:work-route`). `setWorkFilter()` changes `project`, `q` or `filters` with `history.replaceState` (no history entry per keystroke), remembers the URL and dispatches `WORK_ROUTE_EVENT`. Each view filters with `useProjectResolver().issue(identifier) === project` (Needs-you items by `projectKey`) and `matchesWorkQuery([identifier, title], q)`, a trimmed, case-insensitive substring match that never parses or renders the text.

**Analytics (PAN-7871).** `spend` (`CONVERSATIONS`, `FLYWHEEL` or `UNATTRIBUTED`) belongs to Analytics and shows the list behind one row of spend without an issue. Links on the page come from `workHrefWith(useWorkSearch(), patch)`, which keeps `project`, `q` and `spend`, so closing the drawer returns to the same view; `AppLink` (`components/analytics/AppLink.tsx`) follows a plain click without a page load. `GET /api/metrics/costs` (`?bucket=` for one list) and the costs of `GET /api/metrics/summary` come from `src/dashboard/server/services/today-spend.ts`: usage-ledger rows since local midnight, so the total is the summary route's today. Issue titles come from the store (`issueTitlesByIdentifier()`), never from a request per issue. A link that names an ended agent of the issue opens its session in the drawer although no list has it (`IssueDetail.tsx`).

**Legacy paths.** `LEGACY_WORK_PATHS` maps `/work` and `/board` to Board, `/pipeline` to List, `/awaiting-merge` to Merge (PAN-8036) and `/metrics` to Analytics. `normalizeLegacyWorkUrl()` keeps the query and hash; a legacy `?projects=` with one value becomes `project=`, and with several it is dropped (All projects), so a redirect never hides work behind a filter.

**Loop ended (PAN-8037).** `/loop` and `/work/loop` lead to Home (`loopRedirect` in `lib/homeRoute.ts`), with their project and an open issue. Home reads the project from `project`, like Work; a stored last tab `loop` opens the Board. `loop` stays in the `dashboard_tab` telemetry enum, because older versions still send it.

**Carry rule.** `App.tsx` `setActiveTab()` pushes `workUrlForTab(tab)` when the tab is a work tab and its path differs from the current one. On a Work URL that carries the current shared parameters; from elsewhere it restores only `project` and `q` of the last Work URL, kept in `sessionStorage` under `overdeck:last-work-url` (written by `WorkView` and `setWorkFilter`), never `issue`, `tab` or `agent`. The left nav's Work entry and `G W` open `lastWorkTab()`; `G B` and `G P` open their view with the same carry. `G L` opens Home (PAN-8037).

**Keys and focus.** The tab list uses a roving tab index; its `onKeyDown` handles `←`, `→`, `Home`, `End`, `Enter` and Space and calls `preventDefault()`, which the shortcut registry and the Board and List handlers skip. The header stops `keydown` propagation from the project `<select>`, because Board and List read `j`, `k` and `Enter` on any non-input target. When the issue drawer closes, `WorkView` focuses `[data-issue-id]` or `[data-issue]` for the closed issue inside `#work-panel`.

Tests: `lib/work/workRoute.test.ts`, `App/__tests__/factory-work.test.tsx` (both run in CI) and the browser check `src/dashboard/frontend/tests/pan-6510-work.spec.ts`.

## Work at narrow widths (PAN-7061)

Board gave its five columns an equal, unbounded share of the page; below a certain width that
shrank card titles to a few pixels and clipped badges and buttons. The fix is CSS-only breakpoints
read off each view's own width, never a `ResizeObserver` in React state:

| Breakpoint | Element it is measured on | What changes below it |
| --- | --- | --- |
| **220px** per column | `DroppableColumn` (`min-w-[min(220px,100%)]`) | A column never shrinks below 220px; once five of them (plus the 16px gaps) stop fitting, the board (`[data-testid="board-columns"]`, `overflow-x-auto`) scrolls sideways instead. |
| **1164px** board width, **1636px** with the seven steps of the Flywheel | the `board-columns` element of `KanbanBoard.tsx` (5 × 220px + 4 × 16px gaps) or the columns of `FlywheelLaneBoard.tsx` (7 × 220px + 6 × 16px gaps) | Below it, `BoardColumnNav` (its own `@container` wrapper) shows a row of buttons, one per column with its title and count, that scroll the board to a column scrolled out of view; from 1164px the row is hidden (`@[1164px]:hidden`, `@[1636px]:hidden`) and takes no height. A Board with one group (the filter `phase`) has no buttons, and its column is at most 480px wide. |
| **1100px** list width | `IssueRow`'s `@container` ancestor, the `pipeline-view` section in `PipelineView.tsx` | Below it, `IssueRow` (List) stacks into a wrapping flex row with the title on its own clamped line, and `MetricStrip`/`MetricTile` shrink into a compact, self-scrolling row with their sub-lines hidden; `IssueRow`'s grid layout and `GRID_TEMPLATES` need this `@container` ancestor or it stays stacked at every width. |

The filter bar above both layouts (`components/work/WorkFilterBar.tsx`) wraps at every width and never scrolls sideways. Below **700px** of its own width the groups, the switches and the selects are behind its **Filters** button, because they would leave no room for the issues on a phone; the line under the header still names what is set.

Card badge rows and action rows wrap (`flex-wrap`) at every width, not only narrow ones: even a
1600px-wide card clipped "Review changes" by 10px before this change, because the action row's
buttons never wrapped onto a second line.

**Why `MouseSensor`, not `PointerSensor`.** `useDragDrop.ts`'s drag sensor used to take touch input
after 8px of movement, so a swipe over a card started a drag instead of letting the now-wider board
scroll. Swapping it for `MouseSensor` leaves touch alone — a swipe scrolls, a tap opens the issue,
and a long press opens the card's menu — while mouse and keyboard dragging are unchanged. Touch
dragging of cards is gone; it only reordered cards in memory within one column. The same change
swaps the drag-over highlight from a `scale-[1.02]` transform to an outline, so dragging over the
last column on a wide board never grows `board-columns`'s `scrollWidth` past its `clientWidth`.

Tests: `KanbanBoard.test.tsx`, `BoardColumnNav.test.tsx`, `IssueRow.test.tsx`, `MetricTile.test.tsx`,
`PipelineView.test.tsx`, `FlywheelLaneBoard.test.tsx` (all run in CI) and the
browser check `src/dashboard/frontend/tests/pan-7061-work-width.spec.ts`, which sweeps Board and List
across their narrow-to-wide breakpoints in a real browser — Vitest applies
no layout, so only a browser can prove a card or row stays inside its own edges.

## Board decisions (PAN-6511)

A Needs-you card for a question, a plan approval or a single permission request answers itself on
the Board instead of opening the app-wide modal.

| File (under `src/dashboard/frontend/src/`) | Role |
| --- | --- |
| `components/needsYou/DecisionAnswer.tsx` | The per-kind answer body (`queueItemKind`, `PlanAnswer`, `PermissionAnswer`, the `DecisionAnswer` component), which `QuestionCard` and the Board render; `keyHints` (default `true`) drops the keyboard hints for a caller without the [answer keys](#answer-keys-pan-8037). |
| `components/KanbanBoard/factory-answers.tsx` | `BoardDecision`: a standalone 340 px card wrapping `DecisionAnswer` with `keyHints={false}`, the kind word, the issue id as a button to `onOpenIssue`, and the title without its `<ID> — ` prefix. Returns `null` for an 'open' item — nothing to answer there. |
| `lib/needsYou/answerDrafts.ts` | `useAnswerDrafts`: an in-memory, never-persisted store of a question's chosen options and typed text, and a plan's feedback text, keyed by `toolUseId`. A refused send un-marks the subject, which remounts its answer form; without this store the remount would lose what the operator had typed. Cleared only once the send resolves. |
| `components/needsYou/QuestionCard.tsx` | The one card that answers a Needs-you item in place (PAN-8026). The issue view, the top bar and Home render it. Its body is `DecisionAnswer`, once for each agent or conversation that asks. |
| `lib/needsYou/answerErrors.ts` | `useAnswerErrors`: why an answer did not arrive, keyed by `toolUseId`. A send takes the question out of the list at once, so its form is gone when the error comes; the form that comes back reads the reason here. |
| `lib/loop/loopPopupHold.ts` | `useLoopPopupHold`: `board` (the Board strip) and `held` (how many mounted cards answer a subject). UI state only. |
| `components/KanbanBoard/NeedsYouStrip.tsx` | Routes a card to `BoardDecision` when `queueItemKind(item) !== 'open'`; otherwise the existing `NeedsYouRow`/`NeedsYouItemRow` path. Owns the board hold (see below) and the Work project/search filter. |

**The board hold.** While `NeedsYouStrip` is mounted and the issue drawer is closed
(`useDashboardStore((s) => s.drawer.issueId) == null`), it sets `useLoopPopupHold.getState().board = true`;
opening the drawer, or unmounting the strip, sets it back to `false`. `usePendingInputDialogs.ts`
(`App/hooks/`) reads `useLoopPopupHold.getState().board` inside its three `visible*` filters —
`visibleChannelPermissionRequests`, `visiblePlanApprovalSubjects`, `visibleAskUserQuestionSubjects`:
while the hold is on, a channel permission request drops only when its agent has exactly one
outstanding request (an agent with several still needs the modal queue), and every plan approval and
every AskUserQuestion drops. A reopen request (a toast or
notification click) still routes to the subject first when the hold is on — the issue drawer for an
agent, the conversation for a conversation — which closes the hold so the dialog can open there instead.

**The subject hold (PAN-8026).** A mounted `QuestionCard` calls `useHoldPopups(ids)` with the agents and
conversations that it answers itself. Their question, plan and permission popups stay closed, and
`usePendingInputAnnouncements` takes their toast away (the desktop notification stays). Every other subject
still opens its popup. A reopen request for a held question scrolls its card into view and focuses the first
choice; a plan opens its window, because a card cannot hold a whole plan.

**An answer that did not arrive is an error.** `POST /api/agents/:id/answer-question` answers 200 with
`deliveryOk: false` and `failure` when the answer did not reach the agent. `postPendingAnswer`
(`lib/pendingInputAnswer.ts`), the one door for answers, turns that into an error, so every card and the
popup keep the choice and the text and show the reason.

**Review changes, and why it needs no client head pin.** A ready-to-merge card's `IssueActionMenu` pins a
`review-changes` button next to the registry's existing `merge` and `viewPr` actions
(`components/KanbanBoard/cards/KanbanCards.tsx`); it only calls `useDashboardStore.getState().openIssue(id,
'files')`, the tab Changes of the drawer. It does not itself check the PR's head
commit, because `merge`'s own endpoint (`POST /api/issues/:id/merge`) already enforces that for a normal
PR: it refuses a stale or unapproved head server-side ("Cannot merge: PR is not approved at PR HEAD …").
A Deft issue is the one exception (`evaluateIssueMergeGate`, `src/lib/cloister/merge-gate.ts`) — a normal
manual merge there sets `requireApprovalAtHead = !deft` and drops `requireApproval` with it, so the
approval check is skipped by design, not missed. Either way, Review changes is a navigation affordance
for looking at the diff before merging, not a second gate to keep in sync with the server's.

Tests: `src/lib/loop/__tests__/loopPopupHold.test.ts`, `src/App/hooks/usePendingInputDialogs.board-hold.test.tsx`,
`src/components/needsYou/__tests__/answerDrafts.test.tsx`, `src/components/needsYou/__tests__/PendingQuestionForm.test.tsx`,
`src/components/needsYou/__tests__/DecisionAnswer.test.tsx`, `src/components/KanbanBoard/__tests__/factory-answers.test.tsx`,
`src/components/KanbanBoard/__tests__/board-review.test.tsx`, `src/components/KanbanBoard/NeedsYouStrip.test.tsx`,
`src/components/KanbanBoard.test.tsx`, `src/__tests__/fr7-conversation-pending-input.test.tsx` and the browser check
`src/dashboard/frontend/tests/pan-6511-board-answers.spec.ts`.

## Acceptance results in Work (PAN-6515)

The Work UI shows the PAN-6513 acceptance receipts of an opted-in project
(`verification.acceptance.enabled: true`) beside the issue and its pull request. One server read
model names each criterion's status; the frontend renders the word and never computes it.

| File | Role |
| --- | --- |
| `src/lib/cloister/factory-results.ts` | The read model: `assessCriterion` (the join rule below), `resolveAcceptanceHead`, `buildIssueAcceptanceView`, `buildProjectAcceptanceView` (at most 25 issues per read, 4 at a time; a disabled project is answered without reading the plan, git or the receipt store). Every dependency is injectable. It does not import PAN-6514's `factory-proof.ts`. |
| `src/lib/cloister/acceptance-follow-up.ts` | The owner of a failed result, the message to it, the send and the answer (PAN-7865). It imports the read model, which reads only its store, `acceptance-follow-up-store.ts`. |
| `src/dashboard/server/routes/factory-results.ts` | The five routes, the in-memory replay job registry and the evidence file reader. |
| `src/dashboard/frontend/src/components/factory-results.tsx` | `fetchAcceptance`, `useAcceptanceProject`, `useAcceptanceIssues`, `useAcceptanceRows`, `AcceptanceSummary` (`details`, `full`, `row`) and `AcceptancePanel`. |
| `src/dashboard/frontend/src/components/acceptance-follow-up.tsx` | `FollowUpList` on every row with follow-ups, and `SendBackControl` with the inline preview on a `failed` row. |
| `components/issue-detail/IssueDrawerDetails.tsx`, `IssueDetailTabBodies.tsx`, `issueTabs.ts` | Overview → Acceptance (`details`) and Changes → Acceptance (`full`, tab value `acceptance`). |
| `components/work/merge/WorkMerge.tsx`, `MergeRow.tsx` | The `row` summary on the rows of an open pull request; one read per project per 25 rows. The rows of **Not ready, merge anyway** are read once that part is open. |
| `components/CommandDeck/ProjectOverview.tsx`, `components/chat/header/ConversationHeaderMenu.tsx`, `lib/work/workRoute.ts` | **Acceptance in Work** (opens Work, Merge at `#not-ready`), **Acceptance results** (opens `/work/board?project=<key>&issue=<ID>&tab=acceptance`), and `workLink`'s `tab` parameter. |

**Routes.** Each handler also runs the per-route dashboard guard before any read, because the remote
request gate lets loopback peers through without a credential.

| Route | Scope | Answers |
| --- | --- | --- |
| `GET /api/projects/:projectKey/acceptance?issues=A,B` | `read:state` | `{ projectKey, enabled, issues }`; every `ready` issue view carries `replays`. At most 25 IDs. |
| `POST /api/projects/:projectKey/acceptance/:issueId/:evaluationId/replay` | `approve` | `202 { status: 'started', job }`, or `409` refused (`disabled`, `not-replayable`, `in-flight`). Of the agents, only the one of a conversation holds `approve`, so a pipeline agent cannot replay its own failing result here. |
| `GET /api/projects/:projectKey/acceptance/:issueId/:evaluationId/evidence?name=<name>` | `read:conversations` | One evidence file the receipt lists, as `text/plain` with `nosniff` and `no-store`; the path must stay inside the evidence directory after `realpath`; 1 MiB cap. |
| `GET /api/projects/:projectKey/acceptance/:issueId/:evaluationId/follow-up?target=<agent>` | `read:conversations` | The preview: owner and its state, other agents, message, earlier follow-ups with their answers, and why a send would be refused. Sends nothing. `403` for a sender that may not see it. |
| `POST /api/projects/:projectKey/acceptance/:issueId/:evaluationId/follow-up` | `tell` | Body `{ target, after }`. `200 { status: 'sent' \| 'existing', followUp }`, `409` refused with `reason` and `detail`, `403` for `sender-not-allowed`, `400` for a wrong body. |

**Follow-ups (PAN-7865).** Each criterion of the read carries `followUps`: number, target, commit, failed
values, delivery and answer status. It has no message or answer text, because the read needs only
`read:state`, and it makes no liveness probe, because Work, Merge reads 25 issues at once. A store that cannot be
read gives an empty list. The sender of a POST comes from the request's credential, never from the body. The
isolated-agent fence lets a `tell` token reach this route, so the sender rule in the library is the limit.
States, refusals and the store: [Independent acceptance checks](PIPELINE-GATES.md#independent-acceptance-checks-pan-6513).

**Join rule (D-2).** For each scenario-referencing criterion, with its permitted receipts newest
first: none → `absent`; head unknown → `unavailable` (`head-unknown`), showing the newest receipt;
otherwise the newest receipt whose `commit` is the head and whose `scenarioDigest` equals the plan's
pin decides: `pass` → `passed`, `fail` → `failed`, `unknown` → `unavailable` with the receipt's
reason. No such receipt → `stale` (`scenario-changed` when a head receipt has another digest, else
`older-commit`). The head is matched before the newest receipt is taken, because a replay of an old
commit writes a newer receipt at that old commit.

**Head (D-3).** `git rev-parse HEAD` in `workspaces/feature-<id>` when it exists, else
`refs/heads/feature/<id>`, else `refs/remotes/origin/feature/<id>`, else `null`. Git runs through
promisified `execFile` with a 10 s timeout; the forge is never asked.

**Replay registry (D-6).** The POST starts `replayEvaluation` in the background and answers at once. A
second replay of the same `receiptKey` while one runs is refused with zero `replayEvaluation` calls.
Finished jobs stay visible for 15 minutes and are pruned on each access; at most 200 jobs, oldest
finished first. A dashboard restart forgets the jobs, not the receipts.

**Polling (D-13).** The acceptance queries use `staleTime: 30_000` and refetch every 5 s only while
one of their issues has a running replay job.

Tests: `src/lib/cloister/__tests__/factory-results.test.ts`,
`src/dashboard/server/__tests__/factory-results-route.test.ts`,
`src/dashboard/frontend/src/components/__tests__/factory-results.test.tsx`,
`components/issue-detail/IssueDrawerDetails.test.tsx`, `IssueDetailTabBodies.test.tsx`, `issueTabs.test.ts`,
`components/work/merge/WorkMerge.test.tsx`, `components/CommandDeck/__tests__/ProjectOverview.test.tsx`,
`components/chat/header/__tests__/ConversationHeaderMenu.openInWork.test.tsx`, `lib/work/workRoute.test.ts`
and the browser check `src/dashboard/frontend/tests/pan-6515-acceptance.spec.ts` (stubbed routes; it
proves rendering, not a live evaluation).

## Delivery metrics in Work (PAN-6519)

Work → Analytics shows delivery metrics per project: request-to-verification time, active human
review minutes, first-pass and intervention-free rates, seven-day regressions, reopens and rollbacks,
and the cost of every attempt with cash, plan and unknown spend apart. Most measures come from
durable stores; three come from facts recorded at the moment they happen, because no other store
keeps them (the `events` table keeps 7 days and the pipeline journal dies with the workspace).

**Kept answer** (PAN-7371, `services/delivery-metrics-store.ts`). Working out one answer takes seconds, so
the GET never waits for it. The store keeps the last whole answer of each project and window in memory and
in `<overdeck home>/delivery-metrics/<encodeURIComponent(project)>-<days>.json` (mode 0600, written to a
`.tmp` file and renamed), and the GET answers from that:

- An answer older than 30 s is still the answer; the GET starts a refresh behind it and says `refreshing`.
  The panel asks again every 1.5 s until the numbers are new.
- Refreshes run one at a time over all projects and windows.
- Without a kept answer the GET says `building`.
- After a failed refresh the store waits 30 s before the next one. Meanwhile it gives the kept answer with
  `refreshFailed`, or the route answers 500 when there is none. The log has the project key, not the cause.
- The file holds `{ version, builtAt, response }`. Raise `version` when the answer changes its shape. A file
  with another version, project or window, or with broken JSON, counts as no kept answer. It only saves the
  wait after a restart, so losing it loses nothing.

A refresh reads the sources below, and of the cost, git and the specs only what changed.

| Measure | Source |
| --- | --- |
| Project | `resolveProjectFromIssueSync` post-filters every issue id from every source. |
| Workflow | The issue's canonical spec under `.pan/specs/` → `readWorkflowPin`: pin id, `unpinned`, else `unknown`. One directory listing per refresh, then only matched specs, and of those only the ones whose stamp (modification time and size, `specStamp` in `services/delivery-source-reuse.ts`) changed. |
| Environment, regressions, rollbacks | PAN-6518 release records (`listReleaseRecords`), only with `verification.release.enabled`; otherwise null. |
| Request time, cohort | Tracker `createdAt` from the shared issue cache; cohort is its ISO week (UTC). |
| Merge time | `mergeCommitsSince` (`factory-release-git.ts`): first-parent commits on `origin/<base>` and on `refs/heads/<base>` whose subject starts with the issue id, unioned by sha, from 90 days before the window. Never fetches. A refresh asks git for the tip of each branch first and runs `git log` only for a new tip, from the commit it asked for and not from the branch name (`createMergeCommitReader` in `services/delivery-source-reuse.ts`). A shallow clone keeps no list and runs `git log` at every refresh. |
| Verdicts, first pass | `review-approved` and `review-changes-requested` delivery facts, which the dashboard records for every layout, plus `review_run_records` verdict rows (`listReviewRunRecordsForIssues`, one query per 200 ids), which exist only for polyrepo and legacy-import approvals. Single-repository reviews write no verdict row, so for every supported project the facts are the record. Legacy-import approvals count for `verified` but not for first pass. |
| Cost | `cost_events` grouped by issue and `account_key`, bounded by `ts` and the project's prefixes, run on the database worker's `read` lane (`listDeliveryCostRows`, `services/delivery-cost-rows-job.ts`). The UTC days the window starts and ends in come from `cost_events`, the whole days between them from the day rollup `cost_issue_day_rollup` (`src/lib/overdeck/cost-issue-day-rollup.ts`), which triggers keep. The first refresh of a process fills the rollup on the `long` lane when it is missing; when that fails, all days come from `cost_events` and the next refresh tries again. `api` → cash, `isPlanAccountKey` → plan, anything else → unknown. |
| Reopens, interventions, review minutes | `delivery_facts` (below). |

**`delivery_facts`** (`overdeck.db`, `src/lib/cloister/delivery-facts.ts`) is append-only
measurement history, created by the schema top-up `ensureDeliveryFactsTableSync` in
`src/lib/overdeck/infra.ts`. Columns: `id` (autoincrement), `issue_id` (upper-case), `kind`,
`actor`, `at` (epoch ms), `dedupe_key` (unique), index `(issue_id, at)`. Writes are
`INSERT OR IGNORE`, so a retried write adds nothing, and `recordDeliveryFact` never throws. The
top-up inserts one `capture-started` row (`issue_id = '*'`); its `at` is the capture start, and
fact measures of attempts whose first in-window activity precedes it are null (unknown), never 0.

| Kind | Writer | Dedupe key |
| --- | --- | --- |
| `reopened` | `reopenWorkspaceState` (`src/lib/reopen.ts`) | `reopened:<ISSUE>:<at>` |
| `intervention` | `recordInterventionFact` (`delivery-facts.ts`): `initEventStore` subscribes it, so every `operator.intervention` any process persists counts (restart, deep wipe, stop, pause, context save); `appendOperatorInterventionEvent` also calls it. `actor` is the kind | `intervention:<ISSUE>:<kind>:<at>` |
| `decision-answered` | `answerOperatorDecision` (`src/lib/cloister/operator-decision.ts`) | `decision-answered:<ISSUE>:<questionId>` |
| `review-minute` | `POST …/review-activity` | `review-minute:<ISSUE>:<actor>:<minute>` |
| `review-approved`, `review-changes-requested` | `recordReviewVerdictFact`, called by `refreshOnPipelineJournalEntry` (`services/issue-pr-refresh.ts`) for each `review.verdict` journal entry the dashboard receives, from its own appends or the reviewer CLI's forward | `<kind>:<ISSUE>:<runId or at>` |

No pipeline, merge or review code reads `delivery_facts`; it is never pipeline state.

### Issue times (PAN-7616)

`DerivedIssueState.times` says when an issue was in which step: `spans` (oldest first, `{ step, from, to?,
includesMerge? }`, epoch ms; `from: null` is not known, no `to` is the present step) and `usual` (ms for each step).
Only moments go over the wire, so a state changes when a step changes and not with the clock; the browser subtracts
(`lib/issueTimes.ts`).

**Source.** `services/issue-times.ts` reads the `pipeline.journal`, `planning.started` and `issue.statusChanged` events
from the event store once at the start, and `getEventStore().subscribe` keeps that list in memory. The store keeps them for
7 days, also after a workspace is deleted. The workspace's own journal (`readPipelineJournal`) adds older steps and what a CLI
process wrote while the server was down. For a merged or closed issue whose first build
is not known, its `delivery_timelines` row gives the begin. There is no request to GitHub, no HTTP route and no stored status. `addIssueTimes` runs where the states are
derived (`issue-data-service.ts`) and never throws. Without a begin of the present step a row shows the words alone, and the
hover card and the issue page say `not known`.

**The third source is the issue's own spec** (PAN-7647, `planFinalizedAt`, `src/lib/overdeck/derived-spec-exists.ts`). It is
read only for a planned issue whose `start` has no entry, from the first of these places that has one: the local plan store,
the workspace, the main checkout. `plan.updated` counts as the moment the plan was finalized only while `plan.status` is
`proposed` and `plan.sequence` is 2 or more. `pan plan finalize` stamps it and raises the sequence, but every later status
stamps it again, and at sequence 1 the planning agent typed the time by hand. The answer is kept until the file changes.

**Entry to step** (`issueSpans`, `src/lib/cloister/issue-steps.ts`, pure). Entries are sorted by time, and one that names the
open step changes nothing.

| Entry | Opens | Only when |
| --- | --- | --- |
| `planning.started` (event) | `plan` | nothing or `start` is open |
| `planning.finalized` | `start` | nothing or `plan` is open |
| `handoff.started` | `build` | nothing, `plan` or `start` is open |
| `review.requested` | `review` | not merged |
| `review.verdict` | `tests` when approved, `build` when changes are requested | not merged |
| `review.approval-carried` | `tests` | not merged |
| `merge.completed`, the first | `restart` | always |
| `close-out.deploy-observed` | `closing` | `restart` is open |
| `issue.statusChanged` to `done` (event) | nothing, ends the last step | always; not for a ticket whose status the tracker owns |
| `reopen.reset` | nothing, drops all steps | always |

**A start that nobody wrote down.** `handoff.started` comes only from the automatic start after planning. An issue that is
planned inline, built by a conversation or started later has none. So a review, a verdict or a merge drops a `plan` or
`start` that is still open instead of ending it there: the build would else be shown as a wait. A verdict or a carried
approval without a request before it puts a `review` with `from: null` in front. The table then says `not known` for the
wait and the build, also when a later round of building has its time, and the sentence names no share of waiting.

`verification.failed` changes no step: the pull request stays in review while the agent repairs it. `tests` ends and `merge`
begins at `checksPassedAt`, the newest `completedAt` of the head's check rows. The `merge.completed` entry carries it, because
the rows are gone soon after the merge. Without it `tests` runs on to the merge with `includesMerge: true`. An issue that
closed without `close-out.deploy-observed` had no restart to wait for, so its `restart` becomes `closing`.

**The derived state picks the present step, the journal dates it.** Where they disagree the state wins and the present step
has `from: null`. One exception: in `in-review` and `changes-requested` the journal says whether the review or the agent has
the next move, because GitHub keeps "changes requested" through the whole second review.

**Usual** (`usualRounds`) is the median of one finished round, for each project, from the merged issues in the list. A step
needs at least 5 rounds (`USUAL_MIN_ROUNDS`); a round with a missing moment or `includesMerge` does not count. It is computed
at most once an hour. **A closed issue** carries its steps for 24 hours (`CLOSED_TIMES_KEPT_MS`), so that a week of closed
issues does not grow the snapshot.

An open, approved pull request also has `pr.approvedAtHead`, `pr.checksLeft` and `pr.checksPassedAt`
(`src/lib/overdeck/derived-pr-facts.ts`). They are for display only: `ready` is decided by the gate's own approval.

**`review_route_decisions`** and **`review_route_outcomes`** (PAN-7867, `overdeck.db`,
`src/lib/cloister/review-route-records.ts`) hold why each review dispatch got its mode, and how the run
ended. The DDL is in `src/lib/overdeck/review-records-schema.ts`, beside `review_run_records`. A decision has
`issue_id` (upper-case), `run_id`, `commit_ref`, `mode`, `rule`, `policy_version`, `chosen_roles`,
`skipped_roles`, `plan_items` (JSON lists), `workspace_path` and `decided_at` (epoch ms). An outcome has
`decision_id` (unique), `verdict`, `reviewer_done_at`, `verdict_at`, `reports` (role, SHA-256 and size per
report) and `pr_url`. Rows are inserted once and never updated. They are for display: no pipeline, merge or
review code reads them. The rules are in
[REVIEW-AGENT-ARCHITECTURE.md](REVIEW-AGENT-ARCHITECTURE.md#why-a-dispatch-got-its-mode-pan-7867).

**`delivery_timelines`** (PAN-7338, `overdeck.db`, `src/lib/cloister/delivery-timelines.ts`) holds one
row per merged pull request: where its time went between the start and the merge. The DDL is in
`src/lib/overdeck/delivery-timelines-schema.ts`, applied by the top-up loop in `infra.ts`. Columns: `id`,
`issue_id` (upper-case), `project_key`, `repository`, `pr_number` (unique with `repository`), `way`
(`pipeline` when a plan, work or strike agent was active before the pull request opened, else
`conversation`), `started_at`, `work_started_at`, `opened_at`, `merged_at`, `journaled_at` (time of the
`merge.completed` entry), `recorded_at` (all epoch ms), and the milliseconds `reviewer_ms`, `model_ms`,
`tool_ms`, `gate_ms`, `gate_running_ms`, `gate_waiting_ms`, `ci_running_ms`, `runner_wait_ms`,
`review_wait_ms`, `still_ms`. NULL is unknown, never 0. Rows are inserted once and never updated, and
no pipeline, merge or review code reads them.

A moment belongs to the first step that covers it (`splitSteps`, `src/lib/cloister/delivery-timeline-steps.ts`),
so the steps add up to exactly merge minus start, and a number is what is left after the steps above it.
CI running 1 min means that for 1 min nothing above it happened while CI ran.

| # | Step | Covered by |
| --- | --- | --- |
| 1 | Reviewer working | model, tool and gate intervals in the transcripts of `review` and `test` agents |
| 2 | Model | model intervals in the transcripts of the authors: every other agent of the issue, and conversations |
| 3 | Tool | their tool calls, without gate commands and waiting (`sleep`, `pan ci wait`, questions, subagents) |
| 4 | Gate running | the ran part of the [gate log](PIPELINE-GATES.md#the-gate-log-pan-7338); then, after line 5, the rest of the authors' gate commands (Vitest, Playwright, tsc, ESLint, `npm run build`) and the verification |
| 5 | Gate waiting | the waited part of the gate log |
| 6 | CI running | `started_at` to `completed_at` of any GitHub job |
| 7 | Waiting for a runner | `created_at` to `started_at` of any GitHub job |
| 8 | Waiting for the review | `review.requested` to the next `review.verdict`, `verification.failed`, `review.aborted` or the merge |
| 9 | Standing still | everything else |

A step is unknown when its source, or a source above it, is unknown:

| Source | Unknown when | Steps |
| --- | --- | --- |
| Reviewer | the journal has a `review.verdict` but there is no reviewer record between the start of the timeline and the merge, or a reviewer transcript in the window cannot be read | all |
| Author | no author record was found, or an author transcript from after the previous merge cannot be read | 2 and below |
| Journal | the timeline starts more than 7 days before the computation and the workspace journal is gone | 4 and below |
| CI | GitHub could not be read for 24 hours after the merge | 6 and below |
| Gate log | the timeline starts before the log did or before the oldest kept day, or an author ran a gate that uses the queue and no line belongs to the timeline | only the split of 4 and 5; `gate_ms` stays known |

The timeline starts at the first author record after the previous merge of the issue, so an issue with
several pull requests does not count its time twice. When the author is unknown, `started_at` is NULL and
the steps are counted from `opened_at`. An unreadable plan, work or strike agent that started before the
pull request opened still makes the way `pipeline`; an unreadable work or strike agent makes
`work_started_at` NULL. Issue rows read `started_at`, `work_started_at` and `opened_at` of a merged issue, for display only
([Issue times](#issue-times-pan-7616)).
Readers exist for Claude Code and Codex transcripts (`src/lib/cloister/transcript-activity.ts`, on the
database worker's `long` lane). A model gap over 10 minutes is no model time.

**Recorder** (`services/delivery-timeline-recorder.ts`): `refreshOnPipelineJournalEntry` queues each
`merge.completed` entry, and one merge is built at a time (`services/delivery-timeline-builder.ts`, GitHub
reads in `services/delivery-timeline-github.ts` as caller `ci-repair`). When the primary dashboard starts,
the merges of the last 7 days without a row follow, newest first. The first build waits 10 minutes, off the
boot burst of GitHub calls, and then one starts every 5 minutes (PAN-7437). A merge that completes in those
10 minutes joins that queue; a later one is built at once. A build that fails,
cannot read GitHub or cannot write its row is tried again after 30 min until the merge is 7 days old; a pull
request that has a row is not. A peer dashboard records nothing. The GET route only reads rows: never a transcript, GitHub or the gate log.

Known limits:

- Work of a conversation in a folder without the branch, or on a detached `HEAD`, is not counted. About
  half of the pull requests built in conversations therefore have unknown author steps.
- In a workspace that gets the gate log while its issue is being built, the wait of the gates before
  that counts as running.
- A conversation's gates count only in folders where it had the branch checked out.
- Codex runs shell commands from the JavaScript of its `exec` tool, whose text is matched as it is. A
  `sleep` or `tsc` right after the quote, and an empty `write_stdin` poll of a running command, count as
  a tool.
- Time between a finished plan and the start of work counts as standing still.
- A local Playwright run gives its slot back after 10 minutes at most, so the log shows at most that;
  the transcript covers the rest as gate running.
- Single-repository projects with `github_repo` only.
- Rows recorded before PAN-7371 count `npm run build` as a tool, and rows are never changed. Their local
  gates are lower by the build time than newer rows and than the published PAN-7326 numbers, which count
  a build as a local gate: PAN-7060 shows 133 min here and 162 min there.
- A build does not use the admission queue, so the gate log has no line for it: it is always running,
  never waiting, and does not make the split of 4 and 5 unknown.
- A session that signed a commit of the pull request and lost one of its transcripts makes the author
  unknown, also when it is a standing one such as the sequencer.

**Routes** (`src/dashboard/server/routes/delivery-metrics.ts`). Both run the per-route dashboard
guard before any read.

| Route | Scope | Answers |
| --- | --- | --- |
| `GET /api/projects/:projectKey/delivery-metrics?days=7\|30\|90` | `read:costs` | `DeliveryMetricsResponse` (`@overdeck/contracts` `delivery-metrics.ts`): `ready` with up to 500 attempts (newest activity first, `truncated` beyond) and `unavailableSources` (`merges`, `tracker`, `release`: sources that could not be read, named on the panel's coverage line), `building` while the first answer is worked out, or `unavailable` / `unsupported-layout` for a polyrepo project. A `ready` answer also has `refreshing`, `refreshFailed` and `timelinesPending` (merges of the project whose timeline the recorder has still to build); they are optional, for a page or server of another version. `400 invalid-days`, `404 unknown-project`, `500 delivery-metrics-unavailable` (logs only the project key). |
| `POST /api/projects/:projectKey/delivery-metrics/review-activity` | `approve` | Body `{ issueId }`; records one `review-minute` fact with actor `operator`; `{ recorded }` (`false`: this minute is already recorded). `400 invalid-issue`, `404 not-in-project`, `403 phone-not-captured` (a phone credential holds `approve` but phones never record review minutes). Of the agents, only the one of a conversation holds `approve`. |

**Builder** (`src/dashboard/server/services/delivery-attempts.ts`, `buildDeliveryAttempts`, an
Effect with every source injectable). Membership: an issue is an attempt when it has a cost event,
a non-legacy review row, a merge or a fact inside the window. Outcome order: `verified` (merged and
an `APPROVED` verdict at or before the merge, or a legacy-import approval), `merged-unverified`
(merged without one, when verdicts could have been recorded), `merged-review-unknown` (merged, no
verdict on record, issue started before capture start), `cancelled`, `closed-merge-not-found`, `abandoned` (no activity for 14 days), `in-flight`. Seven-day
counts are set only for a verified merge whose seven days have passed. A git failure leaves
`mergedAt` null; a release store failure leaves the release fields null; each is listed in
`unavailableSources`. Tracker rows come from the issue cache with `cycle: 'all'`, so cancelled
issues are read. Facts for the kept issues are read over their whole history (review minutes and
interventions older than the merge lookback count), and fact measures are known only when the
issue's oldest activity in any source is after capture start. The cost query matches each prefix
in both `PREFIX-123` and the Rally form `PREFIX123`.

**Frontend.** `components/factory-metrics.tsx` holds `deriveDeliveryMetrics` (the pure fold: dedupe
by project and issue, failed = cancelled + abandoned, nearest-rank median and p90, null rates on a
zero denominator, groups by project, workflow, environment and cohort) and `ReviewActivityTracker`,
mounted by `IssueChangesBody`: it posts one minute per 60 s tick while
the page is visible and focused and had input in the last minute; a 401/403 stops it for the mount.
`components/DeliveryMetricsPanel.tsx` reads one query per project (`['delivery-metrics', key, days]`),
filters by the Work search and renders the totals, the cost block, the coverage line, the groups with
**Show issues** links (`workLink('analytics', { project, issue })`) and **Export aggregates**
(`anonymizeDeliveryAggregates`). `MetricsPage` takes the Work `project` and `query`. Entry links:
**Delivery metrics** in `ProjectOverview` and in `ConversationHeaderMenu`.

Tests: `src/lib/cloister/__tests__/delivery-facts.test.ts`, `factory-release-git.test.ts`,
`src/dashboard/server/services/__tests__/delivery-attempts.test.ts`,
`delivery-cost-rows-job.test.ts`, `src/dashboard/server/__tests__/delivery-metrics-route.test.ts`,
`src/dashboard/frontend/src/components/__tests__/factory-metrics.test.tsx`,
`DeliveryMetricsPanel.test.tsx` and the browser check
`src/dashboard/frontend/tests/pan-6519-delivery-metrics.spec.ts` (stubbed route; it proves
rendering, never a live measurement).

## Architecture map routes (PAN-6711)

The dashboard serves PAN-6658's architecture maps and impact results for the map view that
PAN-6725 builds (design: `docs/design/architecture-map/`). Routes:
`src/dashboard/server/routes/arch-maps.ts`. Each runs the per-route dashboard guard before any
read, and a failed read logs only `[arch-maps] <route> failed for <projectKey>`. None is on the
isolated GET allowlist, so an isolated agent token is refused (it runs `pan map impact` locally).

| Route | Scope | Answers |
| --- | --- | --- |
| `GET /api/projects/:projectKey/maps` | `read:state` | `ArchMapListResponse`: `listArchMaps` summaries and `defaultMap` from `loadArchMap(planHome, null)`. `404 unknown-project`, `500 maps-list-failed`. |
| `GET /api/projects/:projectKey/maps/:mapName` | `read:state` | `ArchMapShowResponse`: the validated map and its file. `404 unknown-project`, `404 map-unavailable` with `errors` (the name is checked before it becomes a path), `500 map-show-failed`. |
| `GET /api/projects/:projectKey/map-impact?map=&issue=&plan=&range=&repo=&since=` | `read:state` | `MapImpactResponse`: the impact result with `open` on every change. `issue`, `plan`, `range` repeat; `map`, `repo`, `since` are single; an empty value is absent. At most 10 issues, 5 plans, 5 ranges, 1024 characters a value. `400 invalid-input` with `errors`, `404 unknown-project`, `404 map-unavailable`, `500 map-impact-failed`. |

**Plan home.** The routes read maps from `resolvePlanHome(project.path)`: the project's primary
checkout. A map on a feature branch is not visible until it merges. (`pan map` uses the cwd's
checkout when the cwd is inside the project.)

**One request builder.** `buildImpactRequest` (`src/lib/arch-map/request.ts`) turns raw inputs
into the `ImpactRequest` that `computeImpact` takes: project lookup, repo keys, issue ids and
their project ownership, ranges, the repo key, `since`, and the map load, collecting every input
error. `pan map impact` and the route both call it, so the route's boxes, states and counts equal
the CLI's for the same map and inputs. The route adds only its own checks: `resolvePlanParam`
requires each `plan` to resolve, after symlinks, to a regular file of at most 2 MiB inside the
project directory, and the input caps.

**Open targets.** `attachOpenTargets` (`src/lib/arch-map/open-targets.ts`) gives every change an
`open: { rootId, path } | null`, first match wins: a glob path is `null`; a workspace, plan-item or
open-PR change of a requested issue whose file exists in that issue's workspace opens from
`issue:<ID>`; a canonical `absolutePath` inside the project root opens from `project:<key>`; else
`null`. The roots come from the explorer's own `resolveExplorerRoot`, and the per-repo directories
inside an issue root from `computeWorkspaceRepoRoots`, so a code pane opened from a target shows
the directory the explorer shows. Merged-PR and commit changes skip the workspace copy.

Tests: `src/lib/arch-map/__tests__/request.test.ts`, `open-targets.test.ts`,
`src/dashboard/server/__tests__/arch-maps-route.test.ts` (including parity with `pan map impact`
over a two-repo git fixture) and `isolated-agent-fence.test.ts`.

## Architecture map tab (PAN-6725)

The Command Deck draws architecture maps in an `'arch-map'` deck pane. It reads only the three
routes above; there is no server code of its own. Files are in
`src/dashboard/frontend/src/components/arch-map/`:

| File | Role |
| --- | --- |
| `archMapPaneSpec.ts` | The one pane spec every entry point opens. |
| `ArchMapPaneSlot.tsx` | Lazy entry from `Stage/renderPane.tsx`; reactflow loads with the first tab. |
| `ArchMapPane.tsx` | The tab body: list, show and impact queries, empty and error states, the default-name rewrite. |
| `ArchMapCanvas.tsx`, `archMapLayout.ts`, `archMap.css` | reactflow canvas; the pure region-and-column layout from the mockup; the state colours. |
| `ArchMapToolbar.tsx` | Map picker, input chips, Add issue, Changed since presets, legend. |
| `ArchMapBoxPanel.tsx`, `changeMeta.ts`, `ArchMapStateBadge.tsx`, `archMapStates.ts` | Click-through side panel; source grouping and meta lines; state badges; state words and count lines. |
| `ArchMapBelow.tsx` | Unmapped list, warnings, computed line. |
| `ArchitectureHomeCard.tsx` | The architecture rows of project Home's Explore section. |
| `ArchMapMenuItem.tsx` | "Show on architecture map" in the conversation header menu. |
| `useDeckProjectKey.ts` | The registered project key of a deck, for the issue tab's Architecture map quick tool. |
| `ArchMapLinkHost.tsx` | The `/architecture-map` view link host, mounted in `App.tsx`. |
| `archMapApi.ts` | Plain `fetch` of the routes through the contracts path builders. |

**Pane fields.** `archMapProjectKey` (the registered key the routes take, which can differ from
the deck key), `archMapName` (`null` is the project's default map) and `archMapInputs`
(`ImpactInputs`). `addPane` treats two `'arch-map'` panes as one tab when the project key and
map name (`undefined` read as `null`) match. An opener whose spec carries `archMapInputs` replaces
the open tab's inputs; a spec without them only focuses. The default map is always stored as
`null`: the Home card and the picker store it that way, and the tab rewrites a stored name equal
to `defaultMap` once the list answers.

**One codec.** `@overdeck/contracts` `arch-map.ts` holds the route paths, the impact query
(`archMapImpactSearch`), `archMapViewUrl` and `parseArchMapViewSearch`. `pan map impact` builds
`viewUrl` with them, the tab fetches with them and the link host parses with them, so a link opens
exactly the inputs the CLI computed.

**View link.** `/architecture-map?project=<key>&map=&issue=&plan=&range=&repo=&since=`.
`ArchMapLinkHost` acts once on load at that path, like `OpenPathHost` does for `/open`: it parses
the query, looks the project up in `/api/registered-projects`, opens or focuses the deck tab, then
`history.replaceState` to `/command-deck/<deckKey>`. No route or server change was needed: the
router sends unknown paths to Home and the server's SPA fallback serves `index.html`.

**Fetch policy.** Each query uses `retry: false` and `refetchOnWindowFocus: false`, with no polling.
Keys: `['arch-maps', projectKey]` and `['arch-map', projectKey, name]` (60 s stale time), and
`['arch-map-impact', projectKey, name, query]` (30 s), enabled only when the inputs are not
empty. The view renders `boxes[].state` and `counts` as the route gives them; it never re-derives
them from the changes. Lists render at most 200 rows, then "and <n> more".

**Not poppable.** `'arch-map'` is in neither `POPPABLE_PANE_TYPES` nor `RESTORABLE_PANE_TYPES`.
The Home card still works from a popped-out Home window, because it opens through `api.openPane`.

## Customer feedback proposals (PAN-6522)

An opted-in project (`feedback.enabled: true`) collects operator-selected customer feedback, groups
it into proposals by text similarity, and converts a proposal into one tracker issue on request. Only
a redacted excerpt and its provenance are stored; the original text stays in memory during a preview
or import and is never written, logged or returned (NFR-4). Nothing here starts, plans or spawns
work.

| File | Role |
| --- | --- |
| `src/lib/cloister/factory-signals-model.ts` | Pure: `resolveFeedbackConfig` (D-1), `redactFeedbackExcerpt` (D-3), `manualExternalId` (D-4), `similarityTokens`/`jaccard` (D-5), `assignToProposals` (D-6), `deriveProposalTitle` (D-7), `fenceFor`/`markerLine`/`buildProposalIssueBody` (D-14), and the stored shapes. Imports nothing from `projects.ts` (`ProjectConfig.feedback` names its type through an inline `import()`). |
| `src/lib/cloister/factory-signals-store.ts` | `<OVERDECK_HOME>/customer-feedback/<projectKey>/`: `state.json` (temp file + rename, mode `0o600`, directory `0o700`) and append-only `audit.jsonl`; `withFeedbackLock` chains promises per project key (D-16, D-17). |
| `src/dashboard/server/services/factory-signals-sources.ts` | `readSourceEntries`: a `file` source (JSON Lines, 2 MiB, first 200 valid entries) or a `tracker` source (`listIssues({ labels: [label], limit: 200 })`, 30 s). Failures are reason codes (D-2). |
| `src/dashboard/server/services/project-tracker.ts` | The one resolver of the tracker a project's new issues go to, shared with Start an issue (PAN-6887). `resolveProjectTracker` and `projectTrackerType` use `resolveTrackerType(<prefix>-1)`, the prefix being `issue_prefix`, else the first `issue_prefixes` entry, else the derived key (D-11); a project with only `gitlab_repo` counts as GitLab. Also `classifyTrackerError` and `createTrackerIssue` (30 s; errors classified inside the Effect pipeline, D-24a). |
| `src/dashboard/server/services/factory-signals-tracker.ts` | `findIssueByMarker`: the marker scan after an uncertain create (30 s). |
| `src/dashboard/server/services/factory-signals.ts` | The service: `readFeedbackView`, `previewSource`, `importFeedback`, `submitManualFeedback`, `purgeSource`, `splitProposal`, `dismissProposal`, `proposeIssue`. |
| `src/dashboard/server/routes/factory-signals.ts` | The nine routes and the response table (`factorySignalsRouteLayer`). |
| `src/dashboard/frontend/src/components/feedback/` | `feedbackApi.ts` (fetchers, POST helpers, `useFeedbackEnabledProjects`, `useFeedbackProject`), `FeedbackView.tsx`, `ProposalCard.tsx`, `AddFeedbackPanel.tsx`. |
| `App/factory-work.tsx`, `lib/work/workRoute.ts`, `components/CommandDeck/ProjectOverview.tsx`, `components/chat/header/ConversationHeaderMenu.tsx` | The Work tab `feedback` (shown only while a project is enabled), **Feedback in Work** and **Customer feedback** (D-19, D-23). |

**Routes (D-18).** GETs run `rejectUnauthorizedDashboardRequest`, POSTs
`rejectUnsafeDashboardMutationRequest`, before any read; the principal is
`principalOf(resolveRequestCredential(request))`.

| Route | Scope |
| --- | --- |
| `GET /api/projects/feedback-enabled` | `read:state` (keys and names only) |
| `GET /api/projects/:projectKey/feedback` | `approve` |
| `GET /api/projects/:projectKey/feedback/sources/:sourceId/preview` | `approve` |
| `POST /api/projects/:projectKey/feedback/import` | `approve` |
| `POST /api/projects/:projectKey/feedback/manual` | `approve` |
| `POST /api/projects/:projectKey/feedback/sources/:sourceId/purge` | `approve` |
| `POST /api/projects/:projectKey/feedback/proposals/:proposalId/split` | `approve` |
| `POST /api/projects/:projectKey/feedback/proposals/:proposalId/dismiss` | `approve` |
| `POST /api/projects/:projectKey/feedback/proposals/:proposalId/approve` | `approve` |

The reads need `approve` too: excerpts are private customer text and every pipeline agent token holds
`read:conversations`. Of the agents, only the one of a conversation holds `approve`, so it can
read feedback. The six POSTs answer only a person (`isPersonCredential`): an agent token and the internal
token get `403 person-only`. The link fence table classes them `refused`.

**Redaction (D-3).** Cut to 20,000 characters, `redactSensitiveText`, e-mail addresses → `[email]`,
digit runs with at least 9 digits → `[phone]`, URL query and fragment dropped, whitespace collapsed,
cut to 1,000 characters ending in `…`.

**Grouping (D-5, D-6).** Tokens: NFKC, lower case, placeholders removed, split on non-letters and
non-digits, length ≥ 3, the `STOPWORDS` list dropped, one trailing `s` dropped from tokens of 5+
letters not ending in `ss`. Similarity is the Jaccard index. `assignToProposals` takes new items
oldest first and joins each to the open proposal whose best member scores highest at or above the
threshold (tie: earlier `createdAt`, then smaller ID), else opens a proposal. A proposal whose
conversion is uncertain (`isConversionUncertain`) takes no new items and cannot be split, so the
issue a recovery scan finds holds exactly its items. Grouping is persisted, never recomputed on
read, so a split is never undone.

**Conversion (D-12, D-13).** `proposeIssue` runs inside the project lock: authorize (`own`),
disabled, read, `not-found`/`dismissed`, already `created` → return it with zero tracker calls,
`empty`, resolve the tracker. An uncertain record (`creating`, or `failed` and not definitive) scans
the first 50 issues `listIssues({ includeClosed: true, limit: 50 })` returns for the marker line
`Overdeck-Feedback-Proposal: <id>` as each body's last non-empty line: found → `created` with `recovered: true`; not found →
`conversion-uncertain` unless `confirmRetry`. Then `creating` (attempt + 1) is written **before**
`createIssue`, and the outcome becomes `created` or `failed { definitive }` (`TrackerAuthError`,
`NotImplementedError` or a 4xx other than 408/429 is definitive). Every outcome appends an audit line.

**Authorization (D-15).** Every service function calls `authorizeWorkspace(actor, project, 'own')`
first; the operator passes, a member needs role `owner`. Members cannot reach the routes yet: the
team member fence admits none of them.

**Store.** `state.json` is `{ v: 1, projectKey, items, proposals }`; a file that does not parse or has
another `v` is unreadable and never overwritten. At most 2,000 non-purged items in open proposals
(`store-full`). An audit append that fails after the state was written is logged
(`audit-append-failed`) and the committed result is still returned. Purge (D-10) nulls the excerpts of one source, removes them from open proposals and
dismisses an emptied one with `source-removed`; converted proposals keep their items and issue link.

Tests: `src/lib/cloister/__tests__/factory-signals-model.test.ts`,
`src/lib/cloister/__tests__/factory-signals-store.test.ts`,
`src/dashboard/server/services/__tests__/factory-signals-sources.test.ts`,
`src/dashboard/server/services/__tests__/factory-signals-tracker.test.ts`, `project-tracker.test.ts`,
`src/dashboard/server/services/__tests__/factory-signals.test.ts` (with "signals applies the configured
behavior" and "signals preserves state on refusal or retry"),
`src/dashboard/server/__tests__/factory-signals-route.test.ts`, `link-fence.test.ts`,
`src/dashboard/frontend/src/components/feedback/__tests__/FeedbackView.test.tsx`,
`AddFeedbackPanel.test.tsx`, `App/__tests__/factory-work.test.tsx`, `lib/work/workRoute.test.ts`,
`ProjectOverview.test.tsx`, `ConversationHeaderMenu.openInWork.test.tsx` and the browser check
`src/dashboard/frontend/tests/pan-6522-feedback.spec.ts` (stubbed routes; it proves rendering, not a
tracker call).

## Codebase timelapse (PAN-6669)

A project's default branch or a workspace's `HEAD`, played by the `@overdeck/timelapse` player in a `timelapse` Stage tab, with Overdeck's attribution layered on. User docs: `features/timelapse.mdx`.

| Route | Scope | Answer |
| --- | --- | --- |
| `GET /api/projects/:projectKey/timelapse` | `read:costs` | 200 `{ status: 'ready', headSha, forkT, data }` (packed schema v1), 202 `{ status: 'building', phase, startedAt }`, 500 `failed`, 404 `unknown-project`, 409 `not-a-git-repo`. |
| `GET /api/workspace-registry/:id/timelapse` | `read:costs` | The same for a workspace checkout at `HEAD`; `forkT` is the fork point; 404 `unknown-workspace` / `workspace-path-missing`. |
| `GET /api/projects/:projectKey/timelapse/export.html` | `read:costs` | `renderStandalonePage` with the player bundle inlined, as an attachment; drops the hidden `sessionId`/`conversation` attribute keys and every track `href`. 202 while building. |
| `GET /api/workspace-registry/:id/timelapse/export.html` | `read:costs` | The same for a workspace. |

The scope is `read:costs` because the data carries daily spend. All four live in `routes/timelapse.ts` and call the per-route dashboard guard first.

**Builds (`services/timelapse-builds.ts`).** Every GET runs one `git rev-parse` of the target's ref. The response is assembled per request from three caches:

1. the **git layer** per `(target, head sha)`: `buildTimelapseData` plus `readCommitMeta` (`src/lib/timelapse/commit-meta.ts`: squash subject issue, PR number, trailer attribution) and, for a workspace, the fork-point time (`merge-base HEAD origin/<default>`);
2. the **attribution layer** (`src/lib/timelapse/attribution.ts`): `agent`, `model`, `harness`, `issue` per commit, plus hidden `sessionId`/`conversation`; rebuilt in the background once older than 10 minutes, because running agents' session indexes change while `HEAD` stays put;
3. the **spend index** (`src/lib/timelapse/spend-index.ts`): one process-wide incremental fold of `~/.overdeck/costs/events.jsonl` into `UTC day -> bucket -> USD`, read in awaited 64 KiB chunks and caught up on every ready GET (it reads only appended bytes; a new inode or a shorter file rescans).

The git and attribution layers share one in-memory LRU of 6 targets; nothing is written to disk. A head without layers starts or joins one single-flight build off the request path (phases `git`, `attribution`, `spend`, `assemble`); a failed build is remembered for 30 s. The tracks come from `src/lib/timelapse/overlays.ts`: merged-PR markers from squash subjects (no GitHub calls) and the daily spend heat track, filtered to the project through `projectOf` or to the workspace's issue.

**Live mode (`pan.subscribeTimelapseLive`).** A stream RPC (`ws-rpc-timelapse.ts`, no `RPC_METHOD_SCOPES` row, so `admin`) backed by `services/timelapse-live.ts`. While a workspace has subscribers, one shared interval runs `git rev-parse HEAD` every 2 s; each subscriber keeps its own cursor from its `fromSha` and is caught up on subscribe. A descendant head yields `{ kind: 'append', headSha, events, attributes }` for `<cursor>..<head>` (`readGitEvents` with `from`); any other change yields `{ kind: 'reset', headSha }`. The client (`components/timelapse/useTimelapseLive.ts`) calls `appendEvents(events, attributes)` on append and refetches on reset; it never polls for commits.

**Frontend.** `components/timelapse/TimelapseView.tsx` fetches the data (polling once a second only while the server answers 202) and renders `TimelapsePlayer.tsx` (PAN-6708), the data-in player: it mounts the player themed from the dashboard tokens (`timelapseTheme.ts` converts them to `rgba()` through a 1x1 canvas and remounts on a theme switch), reports each controller through `onController`, and defers theme remounts while `holdRemount` is true. The view offers Color by, the Export menu (HTML page, Video clip…), Share and the commit detail strip. The `timelapse` pane type (`timelapseKind`, `timelapseId`, `timelapseRootId`) is opened by `openTimelapsePane` from the project Home card and the workspace page's header button.

**Clip recording (PAN-6708).** The player's `controller.startCapture({ fps, maxWidth })` (`packages/timelapse/src/core/capture.ts`) redraws a 2D compositor on the player's own `frame` and `seek` events, because the GL buffer is readable only in the task that drew it: background, GL canvas, folder labels, month and (unless coloring by extension) the legend, at most 1920 px wide with even dimensions. `components/timelapse/clipRecorder.ts` (`recordClip`) pauses, seeks to the start, sets the speed, records the capture stream with `MediaRecorder` (the first of MP4 H.264, MP4, WebM VP9, WebM the browser supports, 1 s timeslices), plays, and ends at the range end, at the end of history, on Stop (kept), after 5 minutes of wall time (kept, truncated) or on Discard; then it restores the player's time, speed and play state. `ClipExportDialog.tsx` is the From/To/Speed dialog; its state lives in `TimelapseView`, which holds theme remounts while a clip records and cancels it before the player is destroyed (a remount for new data or an unmount).

**Timelapse shares (PAN-6708).** The pane's **Share** opens the Shared Sessions dialog for `{ kind: 'timelapse', targetId: 'project:<key>' | 'workspace:<id>' }`. The host hub sends the build's export data (`src/lib/timelapse/export-data.ts`, the same sanitizer as the HTML export) on the share's `timelapse` channel through `sharing/timelapse-bridge.ts`, which waits for the build; `sharing/timelapse-share.ts` builds the read-only hub. The viewer renders `components/chat/sharing/SharedTimelapseView.tsx`, which lazy-loads `TimelapsePlayer`. Details in `docs/SHARED-SESSIONS.md`, "Timelapse shares (PAN-6708)".

## How old a project's facts are (PAN-7680)

The dashboard shows what it last read, and it can be hours old. The line below the metadata of a project Home says how old the issues, the pull requests and the main branch are. `src/dashboard/server/services/project-freshness.ts` collects the times; it asks GitHub nothing.

| Route | Scope | Body |
| --- | --- | --- |
| `GET /api/registered-projects/freshness` | `read:state` | none |
| `POST /api/registered-projects/refresh` | `approve`, and only a person's credential | `{ key }` |

The first answers `ProjectFreshnessBody` (`packages/contracts/src/project-freshness.ts`): the server's clock (`asOf`), and for each registered project its repositories, its facts, a `gap` and the check plan ([GITHUB-STATE.md](GITHUB-STATE.md), "The check plan").

| Fact | Time | Source |
| --- | --- | --- |
| `issues` | The rows are known to be right up to then | `IssueDataService.issuesChecked`: for GitHub one repository's last read, or the last pulse that saw no change since; for Linear, Rally and Jira the tracker's last good poll |
| `pullRequests` | The last pulse that listed them, or the own part of them. `ownOnly` names the repositories of which only the own part is tracked | The local GitHub state |
| `main` | The last pulse that read the branch; `changedAt` is the date of its newest commit | The local GitHub state |

- **A time is a success.** A failed read leaves it as it was and adds `failure`. An answer restored from disk after a restart keeps its time.
- **Several repositories** give one fact with the oldest time and any failure. `main.changedAt` is the newest.
- **Absent is not "never".** A fact that the server does not keep is absent, and the page shows nothing for it: a project without a GitHub repository, a GitLab tracker, or `github_reader.mode: off`. A fact with `at: null` is kept but was never read, and shows "never checked".
- **`ownOnly`** (PAN-7902) is absent when every list is complete. A repository with more than 1000 open pull requests is no fault: it has no `failure` and no `gap` for that reason. The page says "Shows your own pull requests. This repository has more than 1000 open ones.", and names the repositories when the project has several. What the own part holds is in [GITHUB-STATE.md](GITHUB-STATE.md#a-repository-with-more-than-1000-open-pull-requests).
- **`gap`** is `old` when a fact is older than the pace of its repository plus 60 minutes (`OLD_FACT_MS`) or was never read, and `failed` when that fact also could not be checked. The pace is that of the check plan, so a quiet repository is old after 7 hours (PAN-7683). Nothing is `old` until the first pulse after a start came or failed, and a repository whose turn has not come since the start (`isRepositoryDeferred`) is not `old` while it is known from before.
- **`problem`** (PAN-7746) comes with `gap: 'failed'`: `{ kind, reason, about }`. `about` is the repository (`failure.repository`) or the tracker's name, and is absent when the fault concerns all. Of several failed facts the first whose kind is not `other` counts. `src/lib/github-state/check-problem.ts` reads the kind from the text of the failure, on the server, because the pulse keeps only GitHub's message. It asks GitHub nothing. The first row that matches counts, so a rate limit (also a 403) is never read as a refusal:

  | Kind | Text of the failure | Lasting |
  | --- | --- | --- |
  | `other` | `rate limit` | no |
  | `signed-out` | `no gh login`, `HTTP 401`, `REST 401`, `Bad credentials` | no |
  | `sso` | `SAML` | yes |
  | `not-found` | `could not resolve to a repository`, `repository was not found`, `HTTP 404`, `REST 404` | yes |
  | `no-access` | `resource not accessible`, `HTTP 403`, `REST 403` | yes |
  | `other` | anything else (offline, 5xx, no answer) | no |

  GitHub gives one answer for a repository that is gone and one that the account may not see, so `not-found` says both.
- **Other trackers** (PAN-7746): a failure of Linear, Jira or Rally is `tracker-refused` when it says 401, 403, unauthorized, authentication, forbidden or API key, else `other`. It never reads as "GitHub is signed out".
- **`no-repository`** (PAN-7746): a project that says `tracker: github`, has no `github_repo` and no GitHub repository in any checkout, after git answered (`lacksGitHubRepository`). It has `gap: 'failed'` and no fact. Where git failed for a moment, or the project names no tracker or another one, there is no gap.
- **Clocks.** The page counts an age from `asOf` plus the time since it got the body, because the clock of a phone and that of the server can differ (`src/dashboard/frontend/src/lib/projectFreshness.ts`).
- **Totals.** `check-plan-log.ts` looks once a minute and hands the keys with a gap to `issue-states-known.ts` (`noteCheckedProjects`). `issueStateGaps` then lists them as `old` and `unreadable`, `GET /api/needs-you` as `projectsOld` and `projectsUnreadable`. A project whose issue states are still `waiting` or `failed` is in neither. These lists hold no time, because they are compared every 5 seconds and a difference sends `needs_you.changed`. Such a project keeps its numbers, without a "+": old data can show too much as well as too little.
- **News.** `projectFreshness` is a watched answer of `GET /api/page-status`, checked every minute. A time counts as changed in steps of 5 minutes, so a page can show a fact as older than it is, never as younger.

One look answers all readers for 10 seconds (`sharedProjectLook`).

**Refresh now** (`src/dashboard/server/services/project-refresh.ts`) checks one project at once. It asks the local GitHub state for a pulse of each repository in the lane of a person's request, queues the scan of the project's details with the reason `operator-refresh`, and polls Linear, Rally or Jira for a project that keeps its issues there. It answers `{ project, refreshed }` after at most 45 seconds, because two early pulses are at least 30 seconds apart. `refreshed` is true only when the time of each repository's main branch moved: `refresh()` also resolves when GitHub was not asked at all, as while offline. A second press for the same project gets the answer of the first. An agent, a conversation and a linked machine get 403.

What the page then says beside the button (`useRefreshNow`):

| Answer | Text |
| --- | --- |
| `refreshed`, and no fact has a `failure` | "Checked just now", for a minute |
| `refreshed`, but a fact has a `failure` | "Could not check the pull requests: ", with the reason; the same for the main branch and the issues. The first that failed counts |
| Not `refreshed` | "Could not check: ", with the reason, or that GitHub or the tracker has not answered yet |

## Project home (PAN-5294)

The permanent `Home` tab of a project deck (`paneType: 'home'`), mounted by `CommandDeck/index.tsx` through `renderHome`. One component tree, three states:

| State | What renders |
| --- | --- |
| No-project deck (`projectKey` undefined) | The header band with the muted mark, the title "No project", New conversation, and a tool row with Terminal and Browser. No facts, metadata, More, Team, Settings or Start an issue. |
| Registered project, no issues loaded | The full header band, Needs you (when non-empty), the merge train card, Recent changes, then Browser beside Explore. |
| Registered project with issues | All of the above plus the Pipeline panel, with the merge train below it. |

**Header band (PAN-6898).** `HomeHeader` is layout plus rename. `ProjectHome` fills its slots: `actions` (Start an issue… and New conversation), `meta` (`HomeMetaLine` and `ProjectFreshnessLine`), `composer` (the open message box), `facts` (`HomeFacts`) and `tools` (`HomeTools`).

**Message box (PAN-6899).** New conversation on Home opens `HomeMessageBox` in the band's `composer` slot and pushes the facts down; nothing is created yet. Its state is split. `useHomeMessageBox` holds what the band needs: open, busy, the last error and whether a draft waits. The typed text stays in `HomeMessageBox`, so typing does not render the Pipeline panel again. The box is a full composer on the shared body (PAN-7493, see "One composer body").

- **Draft.** Text and files are one draft under the key `project-home:<deckKey>`, one per deck. It survives Escape, **Close**, a project switch and a reload, and the collapsed button then reads **Continue draft** (`hasFirstMessageDraft`, which also reads the open editor, because the editor saves 300 ms late). A created conversation deletes it. `finishWithIssue` deletes only the text: an issue can't take files, so they stay, and a line under the rows says so. An error, or cancelling the Start an issue dialog, keeps it.
- **Keys.** Enter acts on the highlighted row, or sends the text when no list shows; an empty box starts an empty conversation. Shift+Enter adds a line. Escape collapses the box, also while the list shows, but not while the picture viewer is open. The keys reach the list in the capture phase, before the editor; what the list leaves goes on to the editor. While a conversation is being created, Escape and **Close** do nothing, so an error always has a box to show in.
- **List rules.** The list shows while the field has focus, the project is registered, and the trimmed text is one line of 2 to 256 characters (`PROJECT_ISSUE_TITLE_MAX_CHARS`). It gives way to an open `@`, `$` or `/` menu and to text that starts with `/`. Row 0 is always the conversation, and every change of the text highlights it again. Then come at most five issues, then the create row when `canCreateIssue(tracker)`. A line under the rows counts the matches left out.
- **Hand-off.** An issue that only opens or needs a plan acts at once, because neither spends money. A planned issue opens the Start an issue dialog with its ID in the field, so one key press never starts an agent; guardrail warnings, Codex sign-in and recovery stay in that dialog. The create row opens the dialog's create step with the text as the title. The dialog's `onFinished` is the box's `finishWithIssue`.
- **Detached Home.** The box uses no deck navigation. Creation goes through the `onNewConversation` prop, with files and a `/pan` command in its `extras`, and the pane window forwards the issue page and the plan dialog to the dashboard.

`tests/pan-6899-home-message-box.spec.ts` proves the keyboard flow and sweeps the open box and its list from 300 to 1300 px.

**Quiet state.** `HomeFacts` replaces the five figures with one "All quiet: …" sentence when no agent works here, nothing needs you here, nothing is in review, and Landed has loaded with a count of 0 below the 500-commit cap. While Landed loads or after it fails, the figures show. Spend never decides it: that read can take 20 s, and the band must not switch layout when it arrives.

**Bookkeeping commits.** `isBookkeepingCommit` (`HomePane/bookkeepingCommits.ts`) is the one rule for commits that only record planning state: `chore(orders): …`, and `chore(workspace): ` followed by `backlog sequence`, `flywheel state`, `flywheel report` or `order book …`. A subject that ends in a PR number is never bookkeeping, and every other `chore(workspace): …` commit is work. Landed this week leaves these commits out, and at the 500-commit cap shows the filtered count with a `+`. Recent changes hides them behind **Show them**; its count covers only the window the list shows. The Changes dock still lists every commit.

**Breakpoints.** The whole page is one size container, `project-home` (`.page` in `home.module.css`), so every breakpoint reads the pane width, not the window width.

| Pane width, at most | What changes |
| --- | --- |
| 1080 px | Main checkout and New workspace move into More; the checkout path hides (it stays in the title tooltip); Browser and Explore stack. |
| 900 px | "on main", "Open in", "Team" and "Settings" drop from the tool labels. |
| 800 px | Smaller tile and title; five equal fact columns; New conversation drops the model name; Recent changes drops the author. |
| 680 px | The primary actions move under the title; three fact columns; tool icons hide, except on More, Team and Settings. |
| 560 px | Browser and Open in &lt;editor&gt; move into More. The no-project deck has no More and keeps Browser. |
| 900 px | (also) A Needs you row puts its title and its ask on their own lines, up to two lines each. |
| 480 px | The primary actions stack; two fact columns, and the fifth fact fills its row; a Needs you row puts its action on its own line. |
| 279 px | One fact column (a split layout can make a pane this narrow). |

At 620 px and 480 px the page's side padding also shrinks; only `padding-inline` changes, so the body keeps its 26 px top padding. At every width the title takes up to two lines before any of it is cut; it breaks at its spaces and hyphens whenever that fits in two lines. Only when it would need a third line (for example `t2o-structured-editor` in the 183 px title box at a 700 px pane) does `HomeHeader` set `data-break-anywhere`, which lets it break inside a word; a `ResizeObserver` and the font load re-measure it. Each fact caption shows up to two lines; the fact's tooltip holds all of it (PAN-6977). `tests/pan-6898-project-home-header.spec.ts` sweeps pane widths from 300 to 1300 px. `tests/pan-6977-responsive.spec.ts` checks Home in a matrix of window widths 375, 768, 1024, 1280, 1440, 1920 and 2560 px × left column open or collapsed × no right panel, the Activity feed or the work dock, and sweeps pane widths from 240 to 1300 px with a long title and a worst-case Needs you row.

**Colour.** A CSS-module class and a Tailwind utility have equal specificity, and the module stylesheet comes later, so a module class that sets `color` beats a utility on the same element. `.metaButton` once had `color: inherit`, which rendered a failing CI run grey. So `.metaItem` and `.metaButton` set no colour, and only `.toneBad` and `.toneLive` do. Vitest applies no module CSS, so the Playwright spec proves the colour.

**Popovers.** The New conversation menu and the release details are portaled to `document.body`: older browsers could make a size container the containing block of a `position: fixed` child, which Chromium 153 and WebKit 26.6 do not do (tested for PAN-7060).

| File (under `src/dashboard/frontend/src/components/`) | Role |
| --- | --- |
| `Stage/ProjectHome.tsx` | Assembles Home: registered-project lookup, the shared selectors, the data hooks, refs for fact scrolling. `ProjectHomeProps` is the mount contract. |
| `Stage/HomePane/HomeHeader.tsx` | The band's layout: the project tile, the title (`display-lg`) with rename, and the slots. |
| `Stage/HomePane/HomeMetaLine.tsx` | Repository link, path, branch, release (popover with `ProjectReleasePanel`), CI word, deploy chip, and the GitHub identity Overdeck acts as (the owner is in its tooltip). |
| `Stage/HomePane/HomeActions.tsx` | `HomePrimaryActions` (Start an issue… and New conversation, or only **Close** while the message box is open) and `HomeTools` (the one-line tool row, More ▾, Team, the Settings modal). Home shares the sidebar’s `NewConversationControl` and its model, harness and effort defaults. Only the sidebar registers `N`. |
| `Stage/HomePane/HomeMessageBox.tsx`, `homeMessageBox.module.css` | The message box: the field, its suggestion list, the error and the controls. |
| `Stage/HomePane/useHomeMessageBox.ts` | Whether the box is open, busy or failed, whether a draft waits, and the one create request. Home passes creation to the host so a detached window can open the conversation in the dashboard. |
| `Stage/HomePane/useProjectIssueOptions.ts` | The issues a text finds in one project; the box and the Start an issue dialog share it. |
| `Stage/HomePane/StartIssueDialog.tsx` and its parts | Search, start, plan or create an issue; see "Start an issue (PAN-6887)" below. |
| `Stage/HomePane/useHomeData.ts` | `useProjectChanges` and `useProjectSpend`. |
| `Stage/HomePane/HomeFacts.tsx` | The five facts and the quiet sentence; exports `landedSummary`. |
| `Stage/HomePane/bookkeepingCommits.ts` | `isBookkeepingCommit`, the rule Landed and Recent changes share. |
| `Stage/HomePane/HomeNeedsYou.tsx` | The Needs you panel. |
| `Stage/HomePane/RecentChanges.tsx`, `recentChanges.module.css` | Recent changes on main with commit attribution and the bookkeeping toggle. |
| `Stage/HomePane/BrowserHomeCard.tsx` | One list: the dev servers of running workspaces, then recent pages. |
| `Stage/HomePane/ExploreSection.tsx` | The Explore card and its row. `KnowledgeHomeCard`, `ArchitectureHomeCard` and `TimelapseHomeCard` render its rows. |
| `Stage/HomePane/home.module.css` | The page container, header band, metadata line, facts and tool row, with every breakpoint. |
| `CommandDeck/ProjectOverview.tsx` | The Pipeline panel: header, `PipelineSection`, then `MergeTrain placement="project"`. On Home an issue here opens the issue drawer; a detached Home window posts `issue-drawer` to the dashboard. |
| `CommandDeck/PipelineSection.tsx` | One card with a lane bar and rows per lane. |
| `CommandDeck/PipelineRow.tsx` | One row: id, title, tag, who, time in the state, age (time open); stuck reason, spend and last activity in the tooltip. |
| `CommandDeck/pipeline-helpers.ts` | `bucketFeaturePhase`, `groupPipelineEntries`, `homeLaneFor`, `homeStageTag`, `homeWhoFor`. |

**Data sources.** Every number comes from a shared source, so Home never disagrees with the rest of the frame:

- `useAgentsWorking({ projectKey })` (`lib/selectors/agentsWorking.ts`) — the Agents working fact, the same count as the project switcher.
- `useNeedsYouByProject(projectKey)` (`lib/selectors/needsYou.ts`) — splits the shared list into `here` (the Needs you fact and panel, and the `needs you` row tag) and `outside`, the count of items in another project or in none. `here.length + outside` is always the top bar's number. With nothing here the fact opens the Activity feed; otherwise it scrolls to the panel.
- `GET /api/projects/:key/changes?since=7d` (query key `['project-changes', key, '7d']`, 60 s poll) — the Landed fact, the metadata line's branch and Recent changes.
- `GET /api/costs/summary?project=<prefix>` (query key `['project-recent-spend', prefix]`, 60 s poll) — the Spend fact. The answer comes from the usage ledger (PAN-6894); a request that arrives before the ledger's first read has finished waits for it. The prefix is the registered issue prefix, else the single prefix of the loaded issues. The page also sends `&key=<project key>`: for a prefix that several projects share, the answer then counts only the tickets whose home is that project (PAN-7807). The read gives up after 20 s (`SPEND_TIMEOUT_MS`); on an error or timeout the fact shows `–` and `could not be read`.
- `GET /api/projects/:key/release-status` (query key `['projectReleaseStatus', key]`, shared with `ProjectReleasePanel`) — the release word.
- The project CI record, `selectProjectCi(key)` + `deriveProjectCi` — the CI word.

**Lane rules** (`groupPipelineEntries`). Lane order is Building, In review, Ready to merge, Stalled, Parent tickets. A quiet parent — an issue carrying the `epic` field with no live agent of its own (`isQuietParent`, `hasLiveAgent`) — never lands in Stalled or Building: it goes to Parent tickets instead, however stale or however long its `work`/`plan` phase. Among the rest, Stalled claims first: an issue with `isStalledFeature` (14 days without activity) goes to Stalled and no other lane, and so does a phase `work` issue without a live agent, a live pane, a builder or an open pull request once its last activity is 24 hours old (`isUnattendedTooLong`, PAN-7280). An issue somebody works on (`isAttended`) is never stalled. The status of a lane row is the word of the issue, then who is on it (`pipelineRowStatus`, PAN-8028). `homeStageTag` decides only the tone, and a word "Needs you" is always amber. A Building row nobody works on says `no agent working`, without the live dot. Then Ready to merge takes `derived.state === 'ready'`, Building takes phase `work`, and phase `plan` only while somebody works on it (`isAttended`, PAN-7280: a planned issue nobody works on stays in the backlog list) and phase `todo` while a conversation builds it, and In review takes phase `review` — an epic with its own live agent or an open pull request keeps whichever of these it would otherwise get. Todo, planned without a live agent, queued-for-pickup, merged and closed issues are not listed. Building, In review and Ready to merge always render with their count; Stalled and Parent tickets render only when non-empty, Parent tickets last. Last activity (`lastActivityAt`) is the newest of the session times, the task time and, while the branch is ahead of main, its newest commit (`derived.branch.committedAt`, read with the ahead count in one `for-each-ref`; absent below git 2.41, PAN-7562). A Stalled row says it: `Stalled: no agent since Dec 25`. An unknown time counts as old, except with an open pull request. `issueStanding(entry)` gives these words, and the builder's, to every surface; it is null where another fact is the news. The age cell is the time the issue is open and the status cell ends with the time in the present state ([Issue times](#issue-times-pan-7616)); last activity is in the row's hover text.

**The builder** (`issueBuildersOf`, `lib/issueBuilders.ts`, PAN-7562) is the live conversation that a row names. It comes from the shared `['conversations']` list, so it needs no request of its own. It is `building` while its status is `live` and the issue is the first of its `workedIssues`. It is `waiting` while it is idle, limited or stuck, asks something, or has newer work on another issue. An ended, failed or offline conversation is nobody. Several candidates: who builds, then who waits on this issue, then who left it, then the newest evidence. The row says `Building: <conversation>` with the live dot or `Waiting: <conversation>` without it (`builderStanding`, `CommandDeck/issueStanding.ts`), the name links to `/conv/<row id>`, and the hover text gives the reason. A live agent of the issue's own wins, a quiet parent has no builder, and rows in review or ready keep their texts. A waiting conversation that is only linked to a backlog issue leaves it in the backlog. `agentsPending` also holds until the conversation list has answered or failed, so no row reads Stalled before that.

**Which issues a conversation worked on** (`workedIssues`, `src/lib/overdeck/worked-issues.ts`, PAN-7562). One conversation builds many issues and keeps its first issue link, so each live row of `GET /api/conversations` names them: `{ issueId, at, by }`, newest evidence first. `by` is `commits` (it signed a commit on `feature/<id>`, `strike/<id>`, `<id>` or one of these with `-<anything>` after it, on a local branch too), `pull-request` (it opened the pull request or was given it; a `branch` link does not count), `workspace` (it ran `pan workspace create` for the issue in the last 30 days and the workspace is not archived, PAN-7582; this names it before its first commit) or `issue` (the issue link). A commit counts for every issue whose branch holds it; when two issues get the same time from one commit, the issue whose newest branch holds fewer commits comes first, which is the base of a stack. A message that names an issue is no evidence. The Flywheel and the sequencer have none, and a lane has its commits only. The read runs two gits per clone, and only after a branch moved; it opens no transcript and asks the forge nothing. A clone that git cannot read gives no commits, and the list never fails for it.

An epic's child count (`src/dashboard/server/services/epic-progress.ts`, `epicProgressByIssue`) reads two sources per issue — list items in the tracker body that start with `#N`, and GitHub's native `sub_issues_summary` — and keeps whichever names more children, the body on a tie; a listed child absent from the unfiltered open-issue list is closed. `lastChildClosedAt` is the newest close date of the listed children (PAN-7647); it is absent unless all are closed, each has a row with `completedAt` (the poller keeps closed issues for about two weeks), and the body's list is the one that counts. The count is rebuilt with the project's resource refresh. A child whose state or labels change starts one at once, and a close-out writes `completedAt` into the cached row so the child counts as closed immediately. An edit that changes only the epic's body starts none: the count follows at the next convergence tick after the poll that read the edit (every 5 minutes, spread over 4 minutes). The who cell for a parent row shows `<done> of <total> done` when the count is known, else `no agent`; an epic whose known children are all closed is tagged `ready to close`, every other parent row `parent ticket`. The who cell never names a synthetic session (the verification `lint` row, the leftover `legacy` row, or an ended placeholder-model row) for any issue, parent or not.

### Start an issue (PAN-6887)

One dialog searches a project's issues, starts or plans the chosen one, and creates new ones. `openStartIssueDialog({ projectKey?, chooseProject?, query?, create?, onFinished? })` opens it, and `StartIssueDialogHost` in `main.tsx` renders it, so it also works in a detached Home window. Four places open it: the Home button (every registered project), Home's message box (PAN-6899), the `+` of the left column's Issues section, and **New issue…** in the palette, which passes the last real project and shows a Project select.

`query` fills the field and starts nothing. `create` opens the create step with `query` as the title. `onFinished` runs once, when the dialog has opened, planned, started or created an issue; a cancel, a guardrail warning, an error or a recovery never calls it.

| File (under `src/dashboard/frontend/src/components/`) | Role |
| --- | --- |
| `Stage/HomePane/startIssueDialogStore.ts` | Open state and `openStartIssueDialog`. |
| `Stage/HomePane/StartIssueDialog.tsx` | The host, the project lookup, and the one `Modal` that both steps share. |
| `Stage/HomePane/startIssueOptions.ts` | Pure rules: which issues the list shows, the state of each row, and whether choosing it opens, starts or plans the issue. |
| `Stage/HomePane/StartIssueSearch.tsx` | The search step: the field, the list, the create row, or one line that says why there is none. |
| `Stage/HomePane/useCreateIssue.ts`, `CreateIssueForm.tsx`, `projectIssuesApi.ts` | The create step: the draft and its one request, the form, and the mapping of answers. |
| `Stage/HomePane/ConnectTrackerNotice.tsx` | The offer to use GitHub Issues. |
| `Stage/HomePane/startIssue.ts` | The `/api/agents` request sequence; returns a tagged result. |
| `shared/useCombobox.ts`, `lib/issueSearch.ts` | The combobox behaviour and the match rule shared with `IssuePickerField`. `multiline` adapts `useCombobox` to Home's `<textarea>`: the field keeps its textbox role, arrows and Enter act only while options show, and Escape and Shift+Enter are left to the caller. |

An issue with an active agent opens at once and is never started again. A planned or unplanned issue goes into the field first; starting its agent needs a second Enter or the button. Key repeats and the second click of a double click do not count. Creating uses plain `fetch`, because the default React Query mutation options retry network errors.

The server side is `routes/project-issues.ts` over `services/project-issues.ts`. Every handler runs the dashboard guard itself.

| Route | Scope | Answer |
| --- | --- | --- |
| `GET /api/projects/:projectKey/issue-tracker` | `read:state` | `ProjectIssueTrackerView`: `ready`, `unsupported` (GitLab), `suggest-github` or `unavailable`. Reads only. |
| `POST /api/projects/:projectKey/issue-tracker` | `approve` | `{ githubRepo }` saves `github_repo`, starts a GitHub poll and answers the new view. 409 `origin-changed` or `not-offered`. |
| `POST /api/projects/:projectKey/issues` | `approve` | `{ title, description? }` creates one issue and answers `{ issueId, url }`. |

Of the agents, only the one of a conversation holds `approve`, so it can use the two POST routes and a pipeline agent cannot. A create answers:

| Case | Status | Body |
| --- | --- | --- |
| Created | 200 | `{ issueId, url }` |
| Bad JSON, title (1 to 256 characters) or description (at most 65,536) | 400 | `invalid-body`, `invalid-title`, `invalid-description` |
| Project not registered | 404 | `unknown-project` |
| Tracker not usable | 409 | `unsupported-tracker`, `no-tracker`, `no-team`, `tracker-auth` |
| The tracker refused, so nothing was created | 502 | `create-failed` with `message` |
| No proof either way, for example a timeout after 30 s | 504 | `create-uncertain` with `message` |

Neither the server nor the dialog repeats a create. After a 504, a lost connection or an answer the dialog cannot read, it keeps the text, says the issue may exist and links to the tracker. Only **Create again** sends another request.

`IssueDataService.addCreatedIssue` puts the created issue in the list at once, because the Linear poll reads only the active cycle. The row stays until a poll returns the issue or the server restarts.

`suggest-github` is offered only to a project that resolves to Linear through its issue prefix alone, is not a multi-repo root, has a github.com origin, and has no polled issue. Its issues can still be in Linear, so nothing is written without a click. The server reads the repository from the origin again and re-checks the entry under the `projects.yaml` lock.

**Repositories the GitHub poller reads** (`services/tracker-config.ts`). Without `GITHUB_REPOS`, every `github_repo` in `projects.yaml`. With it, the `GITHUB_REPOS` entries, then each `projects.yaml` entry that has an explicit `issue_prefix`, is not `tracker: jira`, and whose prefix and `owner/repo` are not listed yet. An entry without `issue_prefix` stays out, because the poller reads every page and such an entry can point at a repository with thousands of open issues.

**Repositories the webhook route accepts** (`webhookRepositories()`, same module, PAN-7792). Every `GITHUB_REPOS` entry and every `github_repo` in `projects.yaml`, with or without `issue_prefix`, Jira or not, with or without a GitHub token. A polyrepo member repository is admitted for some events only (see [EXTERNAL-EVENT-STREAM.md](EXTERNAL-EVENT-STREAM.md)). Both lists are read from `projects.yaml` at the time of use, so a project that `pan project add` or a hand edit registers counts within about 2 seconds, without a restart. While the file does not parse, the last good lists stay.

## UI commands (PAN-5349)

A UI command is a short-lived instruction from the server to the open
dashboard tabs, such as "open this path". It is never stored: unlike a domain
event it does not go to the event store, and a tab that subscribes or
resubscribes never receives a command published before it subscribed.

- **Hub:** `src/dashboard/server/services/ui-commands.ts` is a module-level
  `PubSub.unbounded<UiCommand>()` with no Effect layer, so `server.ts` needs no
  wiring. `publishUiCommand(cmd)` returns the number of live subscribers;
  `uiCommandStream()` counts a subscriber once its subscription exists and
  uncounts it in a finalizer.
- **Stream:** `pan.subscribeUiCommands` (`WS_METHODS.subscribeUiCommands`,
  payload `{}`, success `UiCommand` from `packages/contracts/src/ui-commands.ts`),
  scope `read:events`. The only command type today is `open-path`, carrying a
  `UiOpenResolution` (`projectKey`, `deckKey`, `rootId`, `relPath`, `kind`, `line?`, `column?`,
  `refNotice?`).
  `projectKey` and `rootId` use the registered key; `deckKey` is the project's name, or its key
  when it has none (`projectDeckKey`), because the dashboard keys decks by name (PAN-5398).
- **Route:** `POST /api/ui/open { path, line?, column?, dryRun? }`
  (`src/dashboard/server/routes/ui-open.ts`, scope `operate`) realpaths and stats
  the absolute path, maps it to an explorer root with the shared
  `resolvePathRoot` (`packages/contracts/src/path-root.ts`; scratch workspace,
  then feature workspace, then the longest project, then the longest
  registered target or `--target-path` scratch row outside every project,
  PAN-6653), and publishes unless `dryRun`. It answers `delivered`, the
  subscriber count; 404 `no-root` carries a project key. 404
  `outside-projects` carries `folder` (the file's containing git repository
  root, found by running `git rev-parse --show-toplevel --git-common-dir` in
  its parent folder — `open-path-suggestion.ts`), `suggestion`
  (`pan project add <folder>`, or `pan project add-target <key> --path
  <folder>` plus a `worktreeOf: <key>` field when `folder`'s common `.git` dir
  matches a registered project's, because the folder is a git worktree of a
  project Overdeck already knows). It never lists a directory or reads file
  contents.
- **Repo form (PAN-6657):** `POST /api/ui/open { repo, path?, line?, column?, ref?, dryRun? }`
  opens a portable code link. `parseRepoForm` in
  `src/dashboard/server/services/ui-open-repo.ts` validates `repo`, `path` and `ref`
  with the `isSafe*` checks in `packages/contracts/src/code-link.ts` before any git
  call; a bad field answers 400 `{ error: 'invalid-link', field }`. `locateRepoLink`
  reads the git top level and `origin` repo key of each project path and each
  polyrepo `join(path, repo.path)` (`readRepoIdentity` in `src/lib/code-links.ts`),
  keeps the matches, and returns the first checkout whose real path holds the
  repo-relative path: matching primaries in registry order, then each match's
  `workspaces/feature-*` dirs in ascending order. No match answers 404
  `{ error: 'repo-not-found', repo }`; a match without the path, or a path outside
  every explorer root, answers 404 `{ error: 'not-in-checkout', repo, path,
  projectKey }`. With `ref`, `checkLinkRef` (`git rev-parse` and
  `git diff --quiet <ref> -- <path>`) adds `refNotice` (`state: 'missing' | 'changed'`)
  when the commit is absent or the file differs from it, and on `'changed'` also
  `linkCommit` — the ref resolved to a full commit id (PAN-6706); `openPathInDeck`
  shows the notice as a warning toast with `refNoticeText`, and for a `file`
  resolution with `linkCommit` set adds a 20 s **View at `<ref>`** action that
  opens a read-only commit tab (`openCodePane(..., { ref: linkCommit })`) at the
  link's line and column. A `'missing'` notice, a folder resolution, or a
  `'changed'` notice without `linkCommit` gets the toast with no action.
  `pan open --link` and the code pane's **Copy link** build these links locally
  with `codeLinkForPath`; the link base is `PORTABLE_LINK_BASE`
  (`http://localhost:3011`).
- **Leader tab:** `src/dashboard/frontend/src/lib/uiCommands/leaderTab.ts` records the most recently
  focused tab in `localStorage['overdeck.ui.leaderTab']`. `useUiCommands`
  (mounted once by `UiCommandsHost` inside `DeckNavigationProvider`) acts at
  once in the leader tab and in a visible fallback tab (no, stale or unreadable
  record); a follower waits 750 ms and acts only when visible and no tab posted
  `{ handled: id }` on `BroadcastChannel('overdeck.ui-commands')`. Acting runs
  `openPathInDeck`, focuses the window and calls the desktop bridge's
  `raiseWindow`. The toast and the CLI success line after an open are both
  `uiOpenSummary(resolution)` (PAN-5398).
- **Link:** `/open?path=…` and `/open?repo=…` are handled by `OpenPathHost`, which resolves with
  `dryRun: true` so other tabs do not act too, then replaces the URL with
  `/command-deck/<deckKey>`. A `repo-not-found` answer shows `MissingRepoDialog`
  (clone with the HTTPS URL prefilled, then retry; or open the file on its forge). `pan open` opens this link when `delivered` is 0 or
  with `--new-tab`.

## Token rate stream (PAN-7208)

The top bar's tokens per minute come from the cost ledger, `cost_events`. Other
processes write almost all of its rows (the Claude Code hook, the Deacon's cost
sweep), so no event of the dashboard server covers them, and the table is too
large to aggregate for each update. The server reads the new rows by id instead.

- **Reads:** `src/lib/overdeck/token-rate-rows.ts`, run in the database worker
  (`runDashboardDbJob('readTokenRateRows', …)`). A **seed** reads the last 60
  minutes through `cost_ts_idx`; the unary `+` on `id` keeps SQLite on that
  index. A **tail** reads the rows with a higher `id` than the last one seen, by
  primary key.
- **Ring:** `services/token-rate-ring.ts` holds one bucket per minute for 60
  minutes. A row counts in the minute of its own `ts`, so a row that arrives late
  changes a past minute. No window includes the running minute.
- **Timer:** `services/token-rate-service.ts` runs only while someone is
  subscribed. The first subscriber seeds the ring and starts one timer, which
  fires 5 s into each minute; the last one to leave stops it. Each run does one
  tail and sends every subscriber a complete `TokenRateSnapshot`.
- **A new seed replaces the tail** on the first run, more than 5 minutes after
  the last good one, when the wall clock and the monotonic clock moved apart by
  more than 30 s (a clock change or sleep), when a tail finds 5,000 rows or more
  (a cost backfill), and when the highest id is below the last one seen (a
  replaced database). A failed read sends nothing and logs one warning.
- **Stream:** `pan.subscribeTokenRate` (payload `{}`), handler in
  `ws-rpc-token-rate.ts`. Its scope is `read:events`, the same as
  `pan.subscribeDomainEvents`, so every client that can open the event stream may
  call it. An isolated agent may not: the snapshot names other sessions and
  carries costs.
- **Browser:** `lib/tokenRate.ts` shares one subscription between all surfaces and
  closes it while the tab is hidden. A snapshot older than 150 s is stale.
  `tokenRateView` and `rowRate` decide between a rate, `0/min` and `—`: zero
  output while a harness with `tokenReporting` other than `per-request` works is
  unknown, not zero.
- **Phone gate:** the phone app bundles its screens and can be newer than its
  server. A server answers an RPC method it does not know with a defect, and the
  RPC client then ends every stream on that socket and retries forever. So
  `MobileTokenRate` subscribes only after `GET /api/environment` reports
  `capabilities.tokenRate: true`. Gate every new RPC method the phone calls in the
  same way.

## File explorer server (PAN-5183)

The file explorer's server half lives in `src/dashboard/server/services/explorer/`
and is reached only through the 15 `pan.explorer*` RPC methods on `/ws/rpc`, the newest
being `pan.explorerCodeLink` (PAN-6657), which returns a file's portable code link
through `codeLinkForPath`. Their
handlers are in `src/dashboard/server/ws-rpc-explorer.ts`, which ws-rpc.ts spreads
into `PanRpcGroup.of`. Schemas are in `packages/contracts/src/explorer.ts`. The
methods have no `RPC_METHOD_SCOPES` entry, so they default to the `admin` scope.
File bytes move over the download and upload HTTP routes instead (see
"Viewers, download and upload" below).

### Roots and path safety

Every request names an explorer root by id. `resolveExplorerRoot` (`roots.ts`)
turns it into a realpath'd directory, and any failure is `ROOT_NOT_FOUND`:

- `project:<key>` is the project's primary checkout. The server never writes
  it: a write fails with `EDIT_WORKSPACE_REQUIRED` before anything is changed.
  The client routes every save and file action on it through an edit workspace
  (`pan.explorerBeginEdit`, PAN-5191).
- `issue:<ID>` is the issue's feature workspace, `workspaces/feature-<id>`. Its
  canonical id is upper-cased (`issue:PAN-1`).
- `workspace:<id>` is a scratch edit workspace from the workspace registry. A
  scratch row can point at the primary checkout or at any directory, so it is
  accepted only when the row is `kind: 'scratch'`, not archived, on a
  `scratch/` branch, belongs to a registered project, and its realpath is a
  directory strictly inside the project's `workspaces/` dir and not the primary
  checkout. Without that rule a scratch row could turn the primary checkout
  into a writable root.
- `target:<projectKey>:<encodeURIComponent(realPath)>` (PAN-6653) is a
  project's registered secondary target (`project_targets`, `pan project
  add-target`) or an active `--target-path` scratch row whose directory sits
  outside the project's own folder — the two cases `workspace:<id>` refuses
  under D-A4 above. `resolveTargetRoot` decodes the id with
  `parseTargetRootValue` (`packages/contracts/src/path-root.ts`), requires a
  known project, and requires the decoded path's realpath to equal both the
  given value (so a symlink alias is refused) and the realpath of some row in
  `listProjectTargets(key)` or `listWorkspaces({ projectId: key, kind:
  'scratch' })`, and not the primary checkout. It is always `writable:
  false`: `resolveInsideRoot` refuses any `forWrite` call on it with
  `EDIT_WORKSPACE_REQUIRED`, the same refusal a `project` or `knowledge` root
  gets.
- `outside:<encodeURIComponent(folder)>` (PAN-7858) is the folder of one file
  outside of the home folder and the projects. **`resolveExplorerRoot` does not
  know it**, so listing, searching, watching, git and every write refuse it with
  `ROOT_NOT_FOUND`. Exactly two readers do: `pan.explorerReadFile` and
  `GET /api/explorer/download`, both through `services/explorer/outside.ts`. The
  path is one file name, and `openOutsideFile` (`services/outside-files.ts`)
  checks at every read that a person allowed the file or its folder; otherwise
  the answer is `OUTSIDE_NOT_ALLOWED` (HTTP 403). `CodePane` sends such a root to
  `OutsideFileView`, which has no draft, watch or save.

Paths inside a root are root-relative POSIX strings (`''` is the root itself).
`resolveInsideRoot` (`paths.ts`) rejects absolute paths, backslashes, NUL
bytes, drive prefixes and empty, `.` or `..` segments with `PATH_OUTSIDE_ROOT`.
It then realpaths the nearest existing ancestor and requires it to stay inside
the root, so a symlink cannot escape; a dangling symlink is refused because its
target cannot be checked. For writes it also refuses git folders with
`PATH_IN_GIT_DIR`: any `.git` segment (including the NTFS spellings `GIT~1`
and `.git.`), and any directory git recognizes as a repository, such as a
renamed bare repo whose hooks could run code (`git-dir-guard.ts`, ported from
t3code).

### Methods

| Method | Kind | Owner | What it does |
| --- | --- | --- | --- |
| `pan.explorerListDir` | read | PAN-5185 | One directory, unsorted, with git-ignore flags; capped at 10,000 entries |
| `pan.explorerReadFile` | read | PAN-5185 | A file as text, binary or large-text (over 5 MiB), with a disk signature; `ref: 'HEAD'` or a full commit id reads that committed version, `REF_NOT_FOUND` when the checkout lacks the commit (PAN-6706) |
| `pan.explorerGitStatus` | read | PAN-5185 | Per-path status from `git status --porcelain=v2`, the branch, and files committed since the default branch |
| `pan.explorerGitStage` | write (index) | PAN-5185, PAN-5195 | Stage, unstage or discard paths; a discard returns the trash ids of new files it moved to the Overdeck trash |
| `pan.explorerSearchFiles` | read | PAN-5185 | Fuzzy file-name search over tracked and untracked, non-ignored files (30 s cache) |
| `pan.explorerSearchContent` | read | PAN-5185 | `git grep`, literal or regex, with UTF-16 columns |
| `pan.explorerWatch` | stream | PAN-5185 | Batches of change events for a root |
| `pan.explorerWriteFile` | write | PAN-5187 | Save text with the disk-signature precondition, atomically |
| `pan.explorerCreate` | write | PAN-5187 | Create an empty file or a folder |
| `pan.explorerRename` | write | PAN-5187 | Rename or move a file or folder |
| `pan.explorerCopy` | write | PAN-5187 | Copy a file or folder |
| `pan.explorerDelete` | write | PAN-5187 | Move paths to the Overdeck trash |
| `pan.explorerRestore` | write | PAN-5187 | Move a trash entry back to its path |
| `pan.explorerBeginEdit` | write | PAN-5191 | Reuse the project's open edit workspace or create `scratch/edit-<slug>` |
| `pan.wikiRoots` | read | PAN-6388 | The wikis under a root, three folder levels deep; a project root also lists its OKF bundle |
| `pan.wikiIndex` | read | PAN-6388 | One wiki's kind, pages with front matter, links and reading path; `NOT_FOUND` for a folder that is not a wiki |

**Wiki browse (PAN-6388).** A wiki is addressed as `{ rootId, basePath }`: an
explorer root and the wiki folder's root-relative path (`''` is the root
itself), so the wiki tab reads pages, images, link targets, search results and
change events through the explorer methods above. The handlers live in
`ws-rpc-wiki.ts` and call the async scan in `src/lib/wiki/`, the same module
the `pan wiki` verbs use. A project's OKF bundle that lies outside the project
folder is reached through a fourth root kind, `knowledge:<projectKey>`:
read-only (`resolveInsideRoot` refuses writes with `EDIT_WORKSPACE_REQUIRED`)
and never shown in the Files tree. `resolveProjectBundle` (`roots.ts`) is its
one resolver, shared with `pan.wikiRoots`: it takes the realpath of the bundle
from `resolveKnowledgeBundleRoot` and returns it only when the folder is a wiki
root (`index.md` and `log.md`) inside the operator's real home directory;
otherwise the root is `ROOT_NOT_FOUND`. Neither method has an
`RPC_METHOD_SCOPES` row, so only `admin` credentials reach them, like every
`pan.explorer*` method. On the frontend the `wiki` pane type carries
`wikiRootId`, `wikiBasePath`, `wikiKind`, `wikiPath`, `wikiFragment` and
`wikiNonce`; one wiki tab per wiki per deck, and it can open in a pane window.
`WikiView` reads a wiki only through the `WikiSource` interface
(`components/wiki/wikiSource.ts`), whose dashboard implementation is backed by
the explorer methods, so the view does not depend on the Stage or the pane
store.

**Wiki Extract (PAN-6405).** `pan.wikiRoots` sets `bundle: true` on the
project's configured OKF bundle, and the `wiki` pane spec carries it as
`wikiBundle` (refreshed by `openWikiPane` on every open, because panes
persist). `WikiView` takes extra toolbar controls through `toolbarExtra`,
which `WikiPane` fills with `WikiExtractControl` only for a bundle tab in a
deck with `conversationBeside`; the control sends `/okf extract "<title>"`
through the conversation send door, or creates a conversation with
`postNewConversation` (`components/frame/deck/postNewConversation.ts`), which
POSTs `/api/conversations` without opening the conversation, and opens it
with `openConversationBeside`. `useCreateConversation.create` uses the same
helper and then opens the conversation; `planNewConversation` reports what
`postNewConversation` would send.

**Standalone wiki viewer (PAN-6403).** The same `WikiView` also runs with no
dashboard. The server is one module, `src/lib/wiki/viewer/` (`target.ts`
resolves the path argument, `paths.ts` contains paths, `search.ts` is a plain
substring scan, `server.ts` is `startWikiViewer`), with two entry points:
`pan knowledge open --native` calls it in-process, and the `@overdeck/okf`
package (`packages/okf`) bundles it with tsdown into one `dist/cli.js` with
`yaml` inlined and no dependencies. It imports `../scan.js`,
`../okf-pointer.js` and `../types.js` directly, never the wiki barrel module,
and `src/lib/http/download-headers.ts` for asset headers, the policy the
explorer download route uses. Its routes, all `GET`/`HEAD`: `/api/info`
(label and kind), `/api/index` (a fresh `scanWiki` each call), `/api/page`
(text; 413 above 5 MB, 415 for a NUL byte), `/api/stat` (file, dir or missing),
`/api/asset` (bytes with the passive download headers), `/api/search`, and the
page's `index.html` for `/` and `/p/*`, then its static files. Three guards
keep it local and read-only: it binds `127.0.0.1` only; it answers `403` to a
`Host` that is not `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>`
(DNS rebinding); and `resolveInsideWiki` refuses an absolute path, `..`, any
segment starting with `.`, and a realpath (symlink) that leaves the root or
enters a dot folder. The HTML carries a CSP (`default-src 'self' data: blob:`,
no frames, no objects, no forms) whose purpose is network confinement: the
page may reach only its own origin, which holds no session and offers only
reads. On the frontend, the renderer's three explorer call sites go through a
doc host seam, `components/chat/docHost.tsx`: a `DocHost` has `linkTarget`
(what a root-relative path is), `assetUrl` (the URL for `<img>`/`<source>`),
`externalAssets` (false drops `http(s)` images) and `resolvesFilePaths` (false
renders absolute file paths as text). `useDocLinkTarget`, `docAssetUrl` and
`useFilePathExists` consult it; with no provider they keep the explorer routes,
so the dashboard is unchanged. `components/wiki/standalone/` holds the page:
`httpWikiSource` and `viewerDocHost` (everything from `/api/*`, every page
located at `viewer:wiki`), `viewerLocation` (the URL as an external store over
`history.pushState`) and `StandaloneWikiApp`, which passes `WikiView` an
`onOpenFile` that opens a non-page file from `/api/asset` in a new tab. That
folder never imports `lib/wsTransport`, `explorer-rpc`, the Stage or the pane
store, and its test fails if the transport is touched. Build path:
`packages/okf/web` (a Vite app modelled on `apps/mobile`) → `dist/okf-viewer`
on every `npm run build` (kept across the CLI's tsdown clean) →
`packages/okf/web-dist` at publish, where `build-for-publish.mjs` also checks
the tarball against its budget: 8 MB packed, 32 MB unpacked.

Errors are `PanRpcError`s whose `code` is one of `EXPLORER_ERROR_CODES`:
`ROOT_NOT_FOUND`, `PATH_OUTSIDE_ROOT`, `PATH_IN_GIT_DIR`, `NOT_FOUND`,
`ALREADY_EXISTS`, `DISK_CONFLICT`, `EDIT_WORKSPACE_REQUIRED`, `FILE_TOO_LARGE`,
`NOT_A_GIT_REPO`, `NOTHING_TO_COMMIT`, `NOT_IMPLEMENTED`, `INVALID_QUERY` (a
regex git rejects), `INVALID_TARGET` (a move or copy of a folder into itself)
and `EXPLORER_FAILED` (anything else, with the cause in the
message). A stub's message names the issue that ships it.

Discard first unstages index entries that are not in `HEAD` (a no-overlay
`git restore` would otherwise delete them), then moves every entry git lists
as untracked to the Overdeck trash (PAN-5187's `trashPaths`) — an ignored file
is never trashed on its own, but one inside a wholly new folder goes with that
folder — and finally restores the remaining paths from `HEAD`. A folder
holding both committed and new files keeps its committed files and loses only
its new entries; a new folder becomes one trash entry. The result is
`{ trashIds }`. Until PAN-5190 adds undo, `pan.explorerRestore` with an id (or
moving `trash/<id>/files/<path>` back by hand) restores a discarded file. Git
actions also refuse a root that is not the top level of its checkout, so git
can never fall through to an enclosing repository's index.

### Git calls

Explorer git calls go through `runGit` (`git-exec.ts`), one async
`spawn` wrapper with a timeout (10 s by default) and an output cap. It passes
`-c core.fsmonitor=false --literal-pathspecs`, so a file named `*.ts` or `:x`
is a plain path and `git add -- '*.ts'` stages that one file. The exception is
`git check-ignore`, which rejects the flag and already reads its paths
literally. It also sets `GIT_OPTIONAL_LOCKS=0`, so `git status` never rewrites
`.git/index` and never contends for `index.lock` with an agent working in the
same worktree, and `GIT_TERMINAL_PROMPT=0`, so git never waits on a prompt.
One lookup bypasses it: `gitStatus` finds the base ref for `committed` with
`resolveBaseRef` (`src/lib/checkpoint/checkpoint-manager.ts`), the same
function the vs-main diff panel uses, so both agree on the base. It runs
`git rev-parse --verify --quiet` through its own `execFile`, a read-only call
that takes no lock.

### Watcher

`@parcel/watcher` froze the dashboard when it shared a process with
child-process spawning (SIGCHLD, PAN-4193), so it runs only in a forked child,
`dist/dashboard/explorer-watch-child.js` (entry
`services/explorer/watch-child.ts`, logic in `watch-child-runtime.ts`). The
child never spawns a process. A `writeBundle` assertion in
`src/dashboard/server/tsdown.config.ts` fails the build if any other chunk
imports `@parcel/watcher` or the child chunk is missing. The desktop packager
lists `explorer-watch-child.js` in `ENTRY_POINTS`
(`apps/desktop/scripts/prepare-server-resources.mjs`) so the packaged app
stages its native dependency.

`watch-supervisor.ts` owns the child from the dashboard process:

- It forks the child on the first subscription and kills it 60 s after the last
  subscription ends. Several listeners on one root share one parcel
  subscription.
- The child sends a heartbeat every 5 s. An exit, or 15 s without any message,
  is a crash: the supervisor forks a new child, re-watches every root and sends
  every listener an `overflow` event (`path: ''`), which tells clients to
  re-list what they show.
- After 3 restarts in 5 minutes it stops forking (poll mode) and sends every
  listener `overflow` every 5 s. A root the child could not watch
  (`watch-failed`, for example when inotify runs out of watches) is polled the
  same way while other roots keep real events. Poll mode ends when the last
  listener leaves.
- A send to a closed IPC channel is skipped, and every child has an `error`
  listener, so a dying child can never throw into the dashboard.

In the child, each root's events pass through `createWatchBatcher`
(`watch-batch.ts`, ported from Orca): the first event flushes after 75 ms,
later flushes come every 100 ms, an armed timer is never reset, a create then
delete of one path cancels out, and more than 5,000 events in one window
collapse into one `overflow`. Parcel gets one anchored ignore regex
(`watch-ignore.ts`, ported from Orca) for `.git`, `node_modules`, `dist` and
the other generated directories at any depth, because leading-`**` globs are
slow in parcel's regex engine. It also gets a root-only regex for the root's
git-ignored top-level directories, plus `workspaces/` for project roots. Every
watch batch also invalidates that root's file-name search cache.

### Upstream ports

Files that port logic from Orca or t3code start with a header naming the
upstream, its license and the source path and commit:

```ts
// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/shared/file-write/disk-baseline-signature.ts @ c6b9ac9549b
```

A `.css` port carries the same two lines as `/* ... */` comments.
`scripts/upstream-ports.json` holds one record per ported file and upstream
path. `npm run lint` runs `scripts/upstream-port-diff.sh --check`, which
fails when a record and its file's header disagree. Run
`bash scripts/upstream-port-diff.sh [orca|t3code] [--patch]` with the upstream
checkouts in `~/Projects/` to list the upstream commits that changed each
ported file since its port. The license texts are in `licenses/`, and
`docs/ACKNOWLEDGEMENTS.md` credits both projects.

### Explorer pane, tree and search (PAN-5186)

The explorer is the work dock's Files tab (PAN-5289): `ExplorerFiles` in
`explorer/ExplorerPane.tsx`, rendered by `dock/FilesTab.tsx` for the dock root.
The project home's and the issue overview's **Files** buttons open the dock,
which follows the active tab. A `files` pane persisted before PAN-5289 is closed
on deck load; the last one with a root (`explorerRootId`, or `issue:<ID>` for a
legacy pane) becomes the dock's `rootOverride`, anchored to the pane active
after the closes, and the dock opens on Files. `PaneType` keeps `'files'` as
migration input only. `FilesPane` is gone. Its job, the agent's changed files, is the
explorer's **Changed** filter, which renders a tree synthesized from
`explorerGitStatus` (working tree plus the branch's commits), so a deleted file
still shows.

Opening a file (double click, Enter, the menu's **Open**, quick open) creates a
`'code'` pane spec: `{ paneType: 'code', label: <basename>, explorerRootId,
explorerPath }`. A content-search hit adds `explorerRevealLine`,
`explorerRevealColumn` and a fresh `explorerRevealNonce`, the same pattern as
`targetMessageNonce`. An existing code pane for the same `(root, path)` is
focused and patched instead of duplicated. PAN-5187 renders code panes and
adds preview tabs; see the next section.

The browser half lives in `src/dashboard/frontend/src/components/explorer/`:

- `explorer-rpc.ts` is the only module that calls `wsTransport`; every
  `pan.explorer*` call goes through it.
- `explorerStore.ts` holds each root's loaded directories, expanded set,
  dotfile toggle, Changed filter and selection. The expanded set and the
  dotfile toggle persist in `localStorage` under `overdeck.explorer.<rootId>`.
- `tree/` holds the natural sort (directories first, numeric collation), the
  row projection (ported from Orca), the directory loader (at most 4
  `explorerListDir` calls at once; Expand all stops at 2,000 folders) and the
  virtualized `ExplorerTree`.
- `git/` holds the decorations (ported from Orca) and the git status
  scheduler.
- `watch/` holds the watch hub. It keeps one `explorerWatch` subscription per
  root, shared by every local listener, and closes it when the last listener
  leaves. A batch with an `overflow` event, and every stream reconnect, reach
  listeners as `resync`, and the pane then re-lists every loaded directory and
  refetches git status.
- `menu/` holds the right-click menu, and `search/` holds quick open, content
  search and the shortcuts.

Git status refetches 125 ms after the last watch signal, but never sooner than
3 s after the previous fetch started, plus a 60 s safety refresh while the pane
is mounted and the document is visible. A root that answers `NOT_A_GIT_REPO`
stops fetching until the header's **Refresh** button. A folder takes the color
of its dominant descendant, in the order conflicted > deleted > modified >
renamed > added > untracked; a file also shows a one-letter badge. A file that
changed only in the branch's commits keeps its default name color and gets a
muted badge.

The menu's read actions are Open, Copy path, Copy relative path, Find in folder
and Download (the PAN-5188 route). Stage, Unstage and Discard changes write the
index and the working tree, so they do not render on `project` roots: the
primary checkout is never written. Discard asks for confirmation first.

`Ctrl/Cmd+P` (quick open, by file name) and `Ctrl/Cmd+Shift+F` (content search,
with case and regex toggles) are pane-scoped: an `onKeyDown` on the explorer
pane's root element handles them while focus is inside the pane, and calls
`preventDefault()` so the browser's print dialog does not open. There is no
global binding. Quick open queries 120 ms after the last keystroke; content
search runs 300 ms after the last change, or at once on Enter. **Find in
folder** opens content search scoped to that folder.

### Code pane, saves and conflicts (PAN-5187)

A `'code'` pane shows one file of an explorer root in Monaco. The Stage renders
it through `components/explorer/code/CodePaneSlot.tsx`, which lazy-loads
`CodePane` and with it Monaco's all-language bundle (the `monaco-editor` package
entry), so no other page pays for it; `lib/monaco-setup.ts` gives every Monaco
editor its local web workers and never loads from a CDN. The Context page
(`components/context/ContextEditor.tsx`) registers Markdown alone, which brings no
editor features, so it imports `monaco-editor/features/register.all` for find,
links, the right-click menu and folding (PAN-7816). `lib/monaco-sizes.css` defines
the sizes and shadows that Monaco's styles read from variables only VS Code sets;
without them its boxes lose shadow, corners and edge. The slot keys the pane by root
and path, so a retargeted preview tab mounts a fresh pane. The language comes
from the path against Monaco's own language list (`monaco-language.ts`), not
from the server's Shiki id. A `project` root opens editable under the editor
bar's main-checkout sentence (PAN-5290, see "Editor bar and gutter marks"
below). Its first save calls `ensureEditRoot` (PAN-5191), which moves the
draft to the edit workspace and marks it for a pending save; the pane on the
edit root saves it once. The pane asks
PAN-5188's `pickViewer` how to show a file: a binary or large-text read renders
the `FileViewer` host (images, PDF, audio, fonts, archives, large text); a text
file a viewer can show (CSV, TSV, SVG) opens in Preview with an Edit tab that
switches to Monaco, and the preview shows the live draft.

**Layout containment (PAN-6718).** The deck pane (`.pane` in `Stage/stage.module.css`) is
`overflow: auto`, and Monaco's `automaticLayout` keeps its DOM at the last measured pixel
size until its ResizeObserver runs. The code pane's root is therefore `min-w-0
overflow-clip`: no stale editor size can give the deck pane a scrollbar. Without it, a
scrollbar's width rewraps the editor bar, Monaco relayouts, the scrollbar goes away, and
the pane flickers forever at some widths. The Monaco wrapper is deliberately not clipped,
so hovers on line 1 still paint over the editor bar.
`tests/pan-6718-code-pane-flicker.spec.ts` sweeps two main-checkout panes 1 px at a time
with real scrollbars (`--hide-scrollbars` dropped) to guard it.

**Preview tabs.** Every caller opens files through `openCodePane(deck,
{ rootId, path, line?, column?, preview? })`. A single click on a file row in
the tree passes `preview: true`: it reuses the root's one preview pane
(`explorerPreview: true`, italic tab label) instead of adding a tab per file.
A double click, Enter, quick open, the first edit and the header's **Keep
open** make the pane permanent. The single click waits 250 ms before it opens
the preview, so a double click can cancel it and open a permanent pane: in an
unsplit deck a preview open activates the code tab, so the tree leaves the
screen until its tab is selected again.

**Drafts.** The pane's text lives in `code-drafts.ts`, a zustand store keyed by
`(rootId, path)` and never persisted, so unsaved edits survive the pane
unmounting. A draft has a base: the text and disk signature last loaded or
saved. It is dirty when its text differs from the base text, which puts a `●`
on the tab. A clean draft is dropped when the last pane of its file closes.

**Saving.** One app-wide save queue (`save-queue.ts`, ported from Orca's save
slots) keeps one write in flight per file; a later request joins the waiting
one with the newest text and the strongest intent (Overwrite, then an explicit
save, then autosave). Each pane saves 1,000 ms after the last keystroke, at
once when the editor loses focus, at once on `Ctrl/Cmd+S` (registered per
editor with `addAction`, plus an `onKeyDown` on the pane root), and on close
when the autosave timer is armed. The pane installs its autosave controller in
a layout effect, in the same commit that makes the pane writable, so a
`Ctrl/Cmd+S`, blur or edit that arrives right after the pane or the
external-change banner appears is never dropped (PAN-5796). Every write sends
the base signature, which is read when the write starts. An explicit save may
recreate a missing file; autosave may not.

`pan.explorerWriteFile` applies this precondition:

| File on disk | `expectedSignature` | `allowMissing` | Result |
| --- | --- | --- | --- |
| exists | `null` | any | write (explicit Overwrite) |
| exists | equals current signature | any | write |
| exists | differs | any | `DISK_CONFLICT` |
| missing | `null` | any | create the file and missing parent folders |
| missing | a string | `true` | create the file and missing parent folders |
| missing | a string | `false` | `DISK_CONFLICT` |

The check and the rename are two steps, so a process that writes between them
is overwritten; Orca has the same window.

**External changes.** Each pane subscribes through the watch hub and runs
`external-change.ts` (decision logic ported from Orca). An update of its path,
an overflow or a reconnect re-reads the file 250 ms after the last event. A
save in flight defers the re-read until it settles, and a re-read that a save
started or finished during is repeated. The pane records every save it makes
in `self-write-registry.ts` for 750 ms, so the watcher echo of its own write
never raises a banner. After the re-read: disk equal to the base or to a
recent self-write changes nothing; a clean pane reloads; a dirty pane shows
the **changed** banner with **Compare** (a diff of the disk text against the
draft), **Reload from disk**, **Keep my edits** (the disk content becomes the
base, so the next save succeeds) and **Overwrite**. A save refused with
`DISK_CONFLICT` re-reads and shows the same banner. A delete opens a 500 ms
window: a create of the same path in it is another editor's atomic save, and a
create of the same file name elsewhere marks the pane **renamed** with an
**Open** button. When the window closes and the file is still missing, the
pane is marked **deleted**; saving recreates it.

The header holds the path, Edit / Preview for markdown files (`MarkdownTab`
renders the live draft), **Wrap** (on by default, also `Alt+Z`), **Changes**
(a Monaco diff of `HEAD` against the draft, editable on the right, keeping the
cursor) and **Keep open**. The path is a breadcrumb whose file name never
truncates before the leading folders do; the full path is the breadcrumb's
tooltip (PAN-5370).

### Write services and the trash (PAN-5187)

`services/explorer/write.ts` holds `writeFile` (the table above; text over
5 MiB is `FILE_TOO_LARGE`; a temp file next to the target is written, fsynced,
given the old mode and renamed over it; a symlink inside the root is followed,
so the link stays a link; a dangling link is `NOT_FOUND`), `create` (an empty
file or a folder, with missing parents), `rename` (rename and move; the target
folder must exist; a case-only rename is allowed), `copy`, and `moveEntry`,
which falls back to copy-then-remove when `rename` fails with `EXDEV`. Entry
operations resolve the last path segment without following a symlink, so they
act on a link and not on its target. Moving or copying a folder into itself is
`INVALID_TARGET`.

`services/explorer/trash.ts` holds delete and restore. Deleted entries move to
the Overdeck trash under `getOverdeckHome()`:

```
trash/<root-slug>/<stamp>-<n>/
  .overdeck-trash.json   { "rootId": "issue:PAN-1", "path": "src/a.ts", "trashedAt": "2026-11-13T14:27:11.946Z" }
  files/<path>           the moved file or folder
```

`<root-slug>` is the root id with every character outside `[A-Za-z0-9._-]`
replaced by `-`, `<stamp>` is compact UTC (`20261113T142711946Z`), and `<n>`
is the path's index in the call, raised past an existing directory. The trash
id is `<root-slug>/<stamp>-<n>`. A delete resolves and checks every path before
it moves any, and drops paths nested under another path of the call.

Restore trusts nothing from the client: the id must match
`<slug>/<stamp>-<n>` with the request root's slug, the manifest's `rootId` must
be the request root, the manifest path is resolved again for write (so an
edited manifest cannot leave the root or enter `.git`), and an occupied path is
`ALREADY_EXISTS`. Entries older than 7 days are pruned at the start of every
delete; a prune failure is logged and never blocks the delete.

### Viewers, download and upload (PAN-5188)

Non-text files and file bytes move over two HTTP routes in
`src/dashboard/server/routes/explorer.ts`, never over RPC frames. Both have an
explicit `admin` row in `ROUTE_SCOPES` and check the dashboard credential
themselves, because the remote request gate lets trusted local callers through.

- `GET /api/explorer/download?root=<rootId>&path=<rel>&inline=0|1` streams a
  regular file's bytes, or a folder (or the root, when `path` is empty) as
  `<name>.tar.gz`. Other query parameters, such as the client's `rev`
  cache-buster, are ignored.
- `POST /api/explorer/upload?root=<rootId>&dir=<rel>&name=<filename>` takes a
  raw `application/octet-stream` body and writes one new file, answering
  `201 { path, size, mtimeMs }`.

### Edit workspaces and PR routes (PAN-5191)

An edit workspace is a `scratch` registry row on a `scratch/edit-<MMDD-HHMM>`
branch. `pan.explorerBeginEdit` (`services/explorer/edit-workspace.ts`) reuses
the project's newest one whose PR is missing or open, or creates one through
`resolveWorkspaceCreateIntent` + `performWorkspaceCreate`. Calls are serialized
per project. The routes live in `routes/explorer-edit-workspaces.ts`, all
`admin` scope, and accept only an edit workspace: any other workspace answers
`409 NOT_AN_EDIT_WORKSPACE` before anything runs. Error bodies are
`{ error, code }`.

| Method and path | Body | Success | Errors |
|---|---|---|---|
| `GET /api/explorer/edit-workspaces/:workspaceId` | — | 200 `EditWorkspaceStatus` | 404 `ROOT_NOT_FOUND`, 409 `NOT_AN_EDIT_WORKSPACE` |
| `GET /api/explorer/edit-workspaces/:workspaceId/changes` | — | 200 `EditWorkspaceChanges` (PAN-5290) | 404 `ROOT_NOT_FOUND`, 409 `NOT_AN_EDIT_WORKSPACE` |
| `POST /api/explorer/edit-workspaces/:workspaceId/pr` | `EditWorkspaceCreatePrInput` | 201 `EditWorkspaceCreatePrResult` | 400 `INVALID_INPUT`, 409 `NOTHING_TO_COMMIT`, 409 `PR_UNSUPPORTED`, 409 `PIPELINE_UNSUPPORTED`, 409 `PR_EXISTS`, 422 `COMMIT_REFUSED`, 502 `PUSH_FAILED`, 502 `PR_CREATE_FAILED`, 502 `ISSUE_CREATE_FAILED` |
| `POST /api/explorer/edit-workspaces/:workspaceId/merge` | `{}` | 200 `{ merged: true }` | 404 `NO_PR`, 409 `NOT_MERGEABLE`, 409 `UNPUSHED_CHANGES`, 502 `MERGE_FAILED`, 500 `REMOVE_FAILED` |
| `POST /api/explorer/edit-workspaces/:workspaceId/discard` | `{ closePr: boolean }` | 200 `{ removed: true, prClosed }` | 409 `REMOVE_FAILED`, 502 `PR_CLOSE_FAILED`, 502 `PR_LOOKUP_FAILED` |

**What will land** (`services/explorer/edit-workspace-changes.ts`, PAN-5290):
`/changes` diffs the worktree, untracked files included, against `git
merge-base HEAD refs/remotes/origin/<default branch>` (`HEAD` when git reports
none; a killed or truncated `merge-base` run fails the call instead) with
`--numstat` and `--name-status`, renames split. An untracked file
counts its lines, unless it is over 2 MiB, unreadable or has a NUL byte in its
first 8,192 bytes; then it is `binary: true` with 0/0, like a binary tracked
file. `uncommittedPaths` comes from `git status --porcelain=v2`. It never
calls `gh`, so the client (`useEditWorkspaceChanges`) refetches it on every
explorer watch batch of the edit root.

**PR status refetch.** Each status read calls `gh`. The status query never
polls, except for the editor bar: it refetches every 60 s
(`PR_STATUS_REFETCH_MS`; every 5 min after a read that failed) while `shouldPollPr(pr)` is true, which is an open,
non-draft PR that either cannot merge yet and has `mergeable` or
`mergeStateStatus` `UNKNOWN` or `mergeStateStatus` `BLOCKED`, or can merge but
has `checksPassing: false` (`UNSTABLE`: a non-required check is pending or
failing; PAN-5391). A draft, conflicting (`DIRTY`) or out-of-date (`BEHIND`)
PR cannot change by itself, so it is read again only on **Refresh**. The
merge verdict's `checksPassing` is true only for `CLEAN` and `HAS_HOOKS`; the
editor bar shows an `UNSTABLE` PR in amber and confirms before merging it.

**Commits run the repository's hooks.** The commit is made as the operator's
global git identity, never with `--no-verify`; a refused commit or push returns
the last 4,000 characters of git's stderr, and the Create PR dialog shows it.
Every `gh` call is an argument vector (`edit-workspace-gh.ts`), so a title with
quotes or `$(` reaches GitHub as plain text.

**Send through pipeline runs in a fixed order**
(`edit-workspace-pipeline.ts`): commit, create the GitHub issue, push the
commit as `feature/<issue-lower>`, open its PR with `ensurePRExists`, remove
the edit workspace, then start PR adoption (`adoptPrAndStartReview`) in the
background, which builds the pipeline workspace and starts review. The
webhook for the new PR may adopt first; adoption coalesces concurrent calls,
and the explorer skips its call when the feature workspace already exists.

**One operation at a time.** Direct PR, merge, discard and send through
pipeline on one edit workspace are serialized (`withEditWorkspaceLock`), so a
commit from one can never land between another's checks and its cleanup. A
discard whose PR lookup fails refuses with `PR_LOOKUP_FAILED` when asked to
close the PR, and otherwise keeps the remote branch, so a lookup error never
deletes the branch of an open PR.

**Merge refuses unpushed work.** It re-reads the PR, refuses unless the merge
verdict allows it, and answers `UNPUSHED_CHANGES` when the worktree is dirty
or local `HEAD` is not the PR head. It squash-merges through the GitHub forge
adapter pinned to that head, then removes the edit workspace.

**Removal order** (`edit-workspace-remove.ts`): `git worktree remove [--force]
-- <path>`, `git branch -D <edit branch>`, `git push origin --delete <edit
branch>` (only when the branch was pushed and its PR is no longer open), then
the registry row. Only the worktree removal can fail the call. None of these
commands touches the primary checkout's working tree or index.

**Downloads are never active content.** Repo files are served from the
dashboard origin, so a file that ran script would run with the operator's
session. `src/lib/http/download-headers.ts` picks the content type by
extension: HTML, XHTML and XML files go out as `text/plain; charset=utf-8`, and
SVG goes out as `image/svg+xml` but always as an attachment. `inline=1` gives
`Content-Disposition: inline` only for the passive allow-list (raster images,
PDF, audio, fonts, `text/plain`, `text/csv`). Every response carries
`X-Content-Type-Options: nosniff`, the `Content-Security-Policy: sandbox;
default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'` header and
`Cache-Control: no-store`.

**Range requests.** The file route answers a single range (`bytes=a-b`,
`bytes=a-`, `bytes=-n`) with `206` and `Content-Range`, an unsatisfiable range
with `416` and `Content-Range: bytes */<size>`, and a malformed or multi-range
header with the full body. The large-text viewer reads its first screen and its
index through ranges, and `<audio>` needs them to seek. The file is opened with
`O_RDONLY | O_NONBLOCK` and `fstat`-checked, so a FIFO or a device answers 404
instead of hanging the route; a client that disconnects closes the handle.

**Folder downloads** spawn the system `tar` (`services/explorer/folder-archive.ts`)
with member names fed NUL-separated on stdin, so no name is read as an option,
and without `-h`, so symlinks are archived as links. The watcher's heavy-folder
list (`node_modules`, `.git`, `dist`, `build` and the rest of
`WATCHER_IGNORE_DIRS`) is left out at every depth, except the requested folder's
own name; `workspaces/` is left out at the top of a project root. Closing the
download kills `tar`.

**Uploads** run the dashboard mutation guard with
`rejectUnsafeDashboardMutationRequest(request, { contentType:
'application/octet-stream' })`: the same credential, Origin and CSRF-token
checks as every write, and a body type that a cross-site page cannot send
without a CORS preflight. The body is capped at 100 MiB (`413 FILE_TOO_LARGE`,
from `Content-Length` before any byte is read, or as soon as the count passes
the cap). It streams to a `.overdeck-upload-<hex>` temp file in the target
directory and commits with link-then-unlink, so a name that exists, or appears
while the body streams, answers `409 ALREADY_EXISTS` and is never replaced. A
project root answers `409 EDIT_WORKSPACE_REQUIRED`.

**Plan viewer (PAN-6949, PAN-7058).** The document viewer in
`src/dashboard/frontend/src/components/xbrief/document/` takes a parsed xBRIEF
document and callbacks and does no file I/O. `packages/xbrief` bundles it for
`npx @overdeck/xbrief`; in the dashboard `PlanFrame.tsx` gives it a shadow root.
Its layout uses container queries, because a pane is narrower than the window. Parsing, validation and
recognition live in `packages/xbrief/model.mjs` for every host.

- **Colors (PAN-7198, PAN-7200):** `style.css` names its variables `--x-*`, because
  the dashboard's own variables inherit into the shadow root, and has no color
  literal. `dashboard-theme.css` sets every name from the variables of the page
  around it. In the dashboard these are the theme's, so a theme or mode change
  reaches the viewer without a render. The npx page has no theme: its `#app` carries
  the light and dark palette of `src/themes/blueprint.css`, which
  `packages/xbrief/build.mjs` puts before the viewer's rules, and `app.jsx` sets the
  class `dark` from the system's setting. That file is also the dashboard's Blueprint
  theme (PAN-7134); its `--viewer-*` tokens keep the viewer's colors the same in
  both, and the other themes leave them unset. A new color needs one row in
  `dashboard-theme.css`, and a variable in the palette when it has none.
- **Dependency map (PAN-7200):** `DependencyMap.jsx` draws both directions with
  the shared `DagRenderer`. Top to bottom is its wrapped view (`rows`, the layout
  of the Backlog page's focus map in `dagRows.ts`): the map always fits the width,
  and a step with more boxes than fit continues on the next row. The module CSS of
  that view does not reach the shadow root, so `document/style.css` styles it
  through `data-component` and `data-tone`. Left to right is the plain
  `DagRenderer`. `mapView.js` has the Fit zoom (the smallest text stays at 11 px
  or more) and the stored direction, `overdeck.xbrief.mapDirection`.
- **Its own window (PAN-7200):** the viewer takes a `place` (page, item, zoom)
  and reports its own through `onOpenWindow(place, modified)`; the host opens the
  window or refuses when there are unsaved edits. A file tab uses its pane window
  with `&place=`. A plan with no tab opens
  `/popout/pane?plan=<target>&place=<place>` (`planWindow.ts`, `PlanWindowPage.tsx`),
  where the target is `{"file": <absolute path>}` or
  `{"issue": <id>, "view": "live" | "copy"}`. The address holds everything, so a
  reload works, and it is no pane type: that would need a deck, docking and
  adoption for a plan that is no tab. The address is untrusted: `decodeTarget` and
  `decodePlace` accept only a plan and a place, and the server still decides which
  files it reads. `live` shows the issue's plan read only, with its live statuses, and
  `copy` opens it for editing; both are `IssuePlanDocument`, like the Plan tab and
  full screen, whose viewers open these windows.
- **Props that only the dashboard passes:** `statuses`, `criticalPath`, `rich`
  (Markdown and links, `planRichText.tsx`), `inspection`, `follow` (show a new
  document in place) and `keepsDraft`. Each is optional and does nothing when it
  is absent, so the standalone viewer stays inert: no links, images or requests.
- **An issue's plan:** `IssuePlanPanel` and `XBriefFullscreen` read
  `GET /api/workspaces/:issueId/plan?source=file` and share `IssuePlanDocument`
  and one draft per issue (`issueDraftKey`). See [XBRIEF.md](XBRIEF.md#dashboard-viewer).
- **An issue without a plan:** `IssueNoPlan` reads `GET /api/issues/:id/brief`,
  the brief or handoff document of the issue's newest conversation, or else the
  first message to it that names the issue. A brief reads
  like a conversation, so the route is not in `route-scopes.ts` and needs `admin`.
  `GET /api/issues/:id/conversations` names the conversation that built the issue
  (PAN-7324, [ISSUE-VIEW.md](ISSUE-VIEW.md#a-phase-that-did-not-happen)).
- **In a code pane:** `usePlanVerdict` recognizes a plan by name or content
  and `CodePane` shows `PlanPane` as the `preview` view (labelled **Plan**) and
  Monaco as `edit` (**JSON**). `PlanPane` saves through `explorerWriteFile` with
  the signature of the text it loaded, so a changed file is refused; on a
  `project:` root the save moves to an edit workspace. A finished save drops
  the draft only when it still holds the document that was written
  (`dropSaved`); edits made during the save stay and move to the version it
  wrote (`rebase`), so a second save is not refused as a disk conflict. On a
  project root this happens after the move, at the edit root's key.
  `planDrafts.epoch(key)` rises whenever `key`'s draft is dropped, so a save
  only rebases a draft that is still the one it started from: a draft a
  **Reset draft** started fresh while the save was running keeps its own,
  now-stale version, and its own save is refused as a conflict instead of
  silently overwriting the one that just landed. The path viewer
  (`XBriefFile.tsx`) has no live file to follow back to after a reset, so its
  continuing draft is also moved to the written document as its new base
  (`advance`), not only rebased by signature; this is a deliberate departure
  from the plan pane's "rebase the signature only" for that one file (PAN-7074
  review). Unsaved edits are in `planDrafts.ts`, keyed like the code drafts,
  so a file has two draft stores.
  Code that asks whether a file has unsaved edits, or that moves or drops a
  file's drafts, must handle both: `switchRoot` and `leaveEditWorkspace`, rename,
  delete, the editor bar, the tab dot and the new-window check do.
- **By absolute path:** a chat link outside the conversation's root, `pan open`
  and `/open` for a file with no explorer root use `XBriefFile.tsx` and the
  file-at-path door (`docs/MARKDOWN-EDITOR-PANE.md`). `POST /api/ui/open` never
  reads the file: `pan open` recognizes the plan and sends `xbrief: true`, and
  the route publishes an `open-xbrief` UI command with the path.
- `packages/xbrief/COVERAGE.tsv` lists the section and control of every
  declared field. `tests/unit/xbrief/coverage.test.ts` proves each row and fails
  when a schema or `src/lib/xbrief/persisted-fields.ts` gains an unmapped field.

**Viewers** live in `src/dashboard/frontend/src/components/explorer/viewers/`
and read bytes only through the download route (`explorer-http.ts` builds the
URLs and posts uploads). `viewer-router.ts` `pickViewer(path, read)` chooses
one per file, extension rows first:

- SQLite (`.sqlite`, `.sqlite3`, `.db` binary reads): the archive and SQLite
  viewer lists tables read-only, with `PRAGMA query_only=ON`.
- PDF: the ported pdf.js viewer, with page virtualization, zoom and find, up to
  50 MB and 2,000 pages. The browser's built-in PDF viewer is never used, since
  the sandbox CSP stops Chromium from running it.
- Raster images: an `<img>` with a Fit / Actual size toggle. A TIFF the browser
  cannot show is decoded to PNG in a worker. HEIC/HEIF has no decoder, because
  `heic-to` is LGPL, so it falls back to the binary card.
- SVG: read as text and shown through a `data:` URL, never as a document.
- Audio: the browser's `<audio controls>`.
- Fonts: a specimen in a `sandbox=""` iframe, after `FontFace` validates the file.
- Archives (`zip`, `jar`, `tar`, `gz`, `tgz`): entry lists with folder
  navigation and image or text entry previews, within t3code's bounds.
- CSV/TSV text reads: a virtualized table. Large text: the large-text viewer,
  which indexes up to 256 MB in a worker.
- Anything else: the binary card, with the size and a Download link.

`FileViewer.tsx` is the seam a code pane mounts for any read that is not
`'text'`; it lazy-loads the chosen viewer, so pdf.js, sql.js, jszip and tiff
stay out of the entry bundle. Workers build as ES modules (`worker: { format:
'es' }` in `vite.config.ts`), and the `pdfjs-dist-assets` alias points the
pdf.js font, cmap and wasm globs at the real package folder.

### Editor bar and gutter marks (PAN-5290)

**Editor bar** (`components/explorer/edit/EditorBar.tsx`). One line under a
code pane's header on a project or edit-workspace root; issue roots, other
workspace roots and viewer-only files get none. The Files tab mounts the same
component on an edit root without `paneId`, so it has no Close tab; the old
Files-tab banner and PR row are gone, and **New edit workspace** is in the
Files root menu. On a project root the bar reads the main-checkout sentence
with **Start editing** (`ensureEditRoot`), or "Creating edit workspace…".
On an edit root it reads the status and `/changes` queries: the workspace,
branch, file count with +/−, save state, **Discard…** and **Create PR**; an
open PR's merge verdict reason with a disabled **Merge**, **Push changes** when
something is uncommitted or unpushed, **View on GitHub** and **Refresh**; then
"no conflicts" with an enabled **Merge**. Merge also waits for the `/changes`
query: while it loads or after it fails, Merge stays disabled with that reason,
and a failure offers **Retry**. A `ROOT_NOT_FOUND` from either query
calls `onStale`, and `NOT_AN_EDIT_WORKSPACE` renders nothing.

**Landed notes.** Merge, a pipeline send and a discard set
`landed[projectKey]` in `edit-workspace-store.ts` before
`leaveEditWorkspace` moves the panes back to the project root, so the bar
there says what happened (merged PR, pipeline issue and PR with **Open PR**,
or discarded workspace) with **Dismiss** and **Close tab**. The note is not
persisted, and `setCreating(projectKey, true)` clears it.

**Create PR dialog** (`CreatePrDialog.tsx`) takes the `/changes` answer: it
lists what will land, asks "How should it land?" as a `radiogroup` of the
direct and pipeline choices (an unsupported one is `aria-disabled` with its
reason), and labels its one primary button by the choice. With an open PR it
is "Commit and push" and lists the `uncommittedPaths` themselves, without
counts, since the merge-base file list can miss a file a pushed commit added
and the working tree deleted.

**View state across a root switch** (`code/view-state-registry.ts`). Each
mounted code pane registers its live editor (the diff's modified editor while
Changes is open) by draft key. `switchRoot` and `leaveEditWorkspace` call
`carryViewStates(from, to)` before they retarget panes; the remounted pane
takes the state with `takeViewState(key)`, restores it and refocuses the
editor if it had focus.

**Gutter marks.** `StageDeckContextValue.conversationBeside(paneId)` returns
the conversation in the first other layout leaf that is an agent pane bound to
a known conversation, or null when the deck is not split. A code pane with one
mounts `useChangedLineMarks` (`code/useChangedLineMarks.ts`), which maps the
pane's root path into the conversation's repo with `toRepoPath` (null for
another worktree, such as an edit workspace) and, when the file is in the
conversation's changes, reads
`GET /api/conversations/:name/changes/lines?file=<repo path>`
(`ConversationChangedLines`, scope `read:conversations`). It decorates those
lines with `linesDecorationsClassName: 'code-changed-line'`, a 3 px
`var(--primary)` bar, refetches when the conversation's changes do, and never
applies an answer while the draft is dirty.

The lines route (`src/lib/overdeck/conversation-change-lines.ts`) runs `git
blame --porcelain` on the working tree. A line is marked when its commit is
one of the conversation's commits that touched the file, or when it is
uncommitted and the file's uncommitted record has `attribution: 'file'`, or
`attribution: 'lines'` and the line's trimmed text is one the conversation
wrote. When blame fails on an added file, every line of the file counts as
uncommitted; otherwise there are no lines. Unknown conversation 404; a
missing, absolute, NUL-containing or `..` path 400; no repository, or a file
the conversation did not change, 200 with `lines: []`. Answers are cached per
(conversation, file), at most 128, while `HEAD`, the file's stat and the
transcript's stat are unchanged, so a repeat spawns no blame. The stamp is
taken before any evidence is read, and an answer is cached only when the
stamp is the same afterwards and no evidence (blame of a tracked file, the
transcript, an added file's text) failed to load; anything else is retried.

**Stale tabs** (`code/StaleCodeTab.tsx`). A code pane whose `readFile` or bar
query answers `ROOT_NOT_FOUND` (`isRootNotFound` checks both the RPC and the
HTTP error class) shows a sentence by root kind instead of "Couldn't open
file", with **Open on main** (retargets the pane to the deck's registered
project; disabled when there is none) and **Close tab**.

**Commit tabs** (`code/CodeAtRefPane.tsx`, PAN-6706). A pane with
`explorerRef` set (a full commit id) renders this component instead of the
normal `CodePaneForFile`, keyed on `(explorerRootId, explorerPath, explorerRef)`
everywhere a working-copy tab is keyed on `(explorerRootId, explorerPath)` —
`panesStore.ts`'s `addPane` dedupe, `CodePaneSlot`'s remount key, and every
match site in `PaneBar.tsx`, `preview-navigation.ts`, `edit-workspace-switch.ts`
and `openPaneWindow.ts` that would otherwise treat it as the same tab as the
working copy. Its Monaco model URI is
`overdeck-explorer-at://<rootId>/<ref>/<path>` (`code/model-uri.ts`), distinct
from the working copy's `overdeck-explorer://<rootId>/<path>`. It mounts no
draft, no save path, no external-change watch and no editor bar: the file is
read once and shown read-only. `pan.explorerReadFile`'s `REF_NOT_FOUND` and
`NOT_FOUND` map to "This checkout doesn't have commit `<short>`." and
"`<path>` doesn't exist at `<short>`."; `ROOT_NOT_FOUND` falls through to
`StaleCodeTab`. `paneUrlSpec.ts`'s URL restore accepts `explorerRef` only as a
full commit id, refusing the whole spec otherwise, so a tampered or branch-name
ref never restores as the editable working copy.

### Viewers tier 2: Office, notebooks and Mermaid (PAN-5189)

Three more rows join `viewer-router.ts` `pickViewer(path, read)`, after the
archive row and before the `read.kind === 'text'` row (notebooks and Mermaid
files are text reads, so a row after it would never match): `docx`/`xlsx`/
`pptx`/`odt`/`ods`/`odp` extensions choose `'office'`; `.ipynb` with a
non-binary read chooses `'notebook'`; `.mmd`/`.mermaid` with a text read
choose `'mermaid'`.

- **Office.** `OpenXmlOfficeViewer.tsx` renders `.docx`, `.xlsx` and `.pptx`
  with the betteroffice Word, spreadsheet and presentation engines, each in
  its own Web Worker (`document.worker.ts`, `spreadsheet.worker.ts`,
  `presentation.worker.ts`), so layout, recalculation and painting never
  block the window. `OdfViewer.tsx` renders `.odt`/`.odp` as sanitized HTML
  pages (`DocumentPages.tsx`) and `.ods` as a virtualized sheet table; both
  kinds first pass through `officeArchive.ts`'s bounding (50 MB input,
  bounded XML expansion and part counts) and a 30 s open timeout, falling
  back on either limit.
- **Notebooks.** `.ipynb` files parse on the main thread
  (`notebookParse.ts`), not in a worker: notebook code is never executed,
  only the cells' saved outputs are shown. Markdown cells render through
  `NotebookMarkdown.tsx`'s inert `react-markdown` plugin, which drops images,
  links and raw HTML. A cell's HTML output renders inside a sandboxed
  `<iframe>` (`DocumentPages.tsx`, `sandbox="allow-same-origin"`) with no
  `allow-scripts`.
- **Mermaid.** `.mmd`/`.mermaid` files render through `MermaidViewer.tsx`,
  which refuses resource URLs, markup, node metadata or custom configuration
  with a lexical guard before Mermaid lays out any DOM, then calls
  `mermaid.render` with `securityLevel: 'strict'` and shows the result as a
  `data:image/svg+xml` `<img>`, never into the page DOM.
- **Fallback.** Every tier-2 failure — bounds exceeded, a damaged file, the
  open timeout, an engine error or a Mermaid parse error — falls back to the
  shared `BinaryCard`, which shows the file's size and a Download link.
- **Assets.** The betteroffice engines' WASM (`docx_edit_bg`, `docx_parse_bg`,
  `docx_query_bg`, `ooxml_opc_bg`, `metafile_svg_wasm_bg`, and for xlsx and
  pptx each `*_wasm_bg`, `*_wasm_lean_bg` and `*_preflight_bg`), the font
  decoder `fontpack` and the bundled fonts (Latin faces plus the CJK set,
  packed as `.zst`) are emitted build assets, fetched by the browser only when
  an Office file actually opens; dashboard load time is unaffected. Nothing
  comes from a font server: the font package can load a missing face from
  jsDelivr, and `engine/fonts.ts` switches that off, because opening a file
  must not tell another server about it.

### File actions, undo and drag (PAN-5190)

The explorer tree can create, rename, duplicate, move and delete entries, undo
and redo those actions, upload files dropped from the desktop, and hand paths
to a conversation composer. The modules live in
`src/dashboard/frontend/src/components/explorer/actions/`.

**Where write actions render.** New file, New folder, Rename, Duplicate and
Delete appear in the right-click menu; New file and New folder also appear as
header buttons. While the tree has focus, `F2` renames the single selected
row, `Delete` (or `Meta+Backspace`) deletes the selection, `Ctrl/Cmd+Z` undoes
and `Ctrl/Cmd+Shift+Z` redoes. All of this renders and works only in a
writable tree: any root with the Changed filter off. On a `project` root
every write action first switches to the project's edit workspace and replays
there (PAN-5191). The Changed view gets no write action, because its rows are
synthesized from git status. Dragging rows to a composer
still works there, because it writes nothing.

**One write seam.** Every create, rename, copy, delete, restore and upload call
goes through `runWrite` in `explorer/actions/useExplorerActions.ts`. On a
`project` root it calls `ensureEditRoot` first and runs the op on the edit root,
so the primary checkout is never written (PAN-5191).

**Undo stack** (`actions/undo-stack.ts`, a port of Orca's
`fileExplorerUndoRedo.ts`). Each root keeps up to 50 ops in memory; a page
reload clears them, and a new op clears the redo list. An op is one user action
made of steps, and it remembers how many steps are applied. When a step fails
with a refusal code (`ALREADY_EXISTS`, `NOT_FOUND`, `INVALID_TARGET`), nothing
was written, so the op goes back on its stack and a retry continues where it
stopped. Any other error drops the op, because the server state is unknown and
a replay could overwrite newer work. Undo of a create, a duplicate or an upload
moves the entry to the Overdeck trash rather than deleting it, so content
written after the create survives an undo and redo.

**Delete** moves each top-level path to the Overdeck trash with its own
`pan.explorerDelete` call, because a failing multi-path call does not report
the ids it already moved. If call *k* fails, the first *k − 1* deletes still
form one undoable op. One clean item deletes at once. Two or more items, or an
item with an unsaved code-pane draft at or under it, confirm first, and the
dialog lists the unsaved files. After a delete, an 8-second toast offers Undo
for that op, even when newer ops sit above it.

**Rename keeps code panes.** A rename or move from `from` to `to` waits for
every affected draft's in-flight save, renames on disk, rekeys the drafts, and
then retargets every open code pane in every deck (`explorerPath` and label).
Rekeying before retargeting means the old pane's autosave finds no draft under
the old key when it disposes, so it never writes to a path that no longer
exists. The explorer store then rewrites its expanded set, selection and focus,
and the parent folders are re-listed.

**Drag payload** (`src/dashboard/frontend/src/lib/explorer-drag-paths.ts`). A
row drag carries the dragged row, or the whole selection when the row is in
it, as two `DataTransfer` types:

- `application/x-overdeck-paths`: root-relative paths, one per line. The
  conversation composer (`ComposerFooter`) reads it and inserts the paths at
  the caret, one per line, or at the end when the editor has no selection.
- `application/x-overdeck-explorer`: `{ rootId, paths }` JSON. The tree's drop
  zone reads it to move rows into the folder they are dropped on; a payload
  from another root is refused.

No `text/plain` is set, so other text fields ignore the drag. A folder expands
after 600 ms of drag hover, and the tree scrolls within 24 px of its edges.

**OS drop** (`actions/useOsFileDrop.ts`). Files dropped from the desktop onto a
folder row, blank tree space or the empty-folder message upload through
`POST /api/explorer/upload`, one at a time. Only files are accepted: a dropped
folder is recognized by `webkitGetAsEntry().isDirectory` and skipped, and
nothing walks its contents. Files over 100 MiB are skipped before sending. An
existing name is refused with a toast and never overwritten. The files of one
drop form one undo op.

## Order books of all projects (PAN-7687)

`GET /api/orders?all=1` answers with a row for every book of every registered project, from
`src/dashboard/server/services/order-books-overview.ts`. The module keeps what it knows of each project's
`.pan/orders/` in memory only: it is derived from files, so nothing is stored, and after a restart the first request
fills it again in the background.

**When a project is read again.** A request reads a project's books when:

- it has not read the project yet, or its last read is 10 minutes old;
- the project has books, and the time or size of `index.json` changed: the write door and the merge of plan files both
  rewrite that file with every change;
- the last read failed and the project has an `index.json`; or
- this server made a book in the project since (`bookCreated`).

A project known to have no books is not touched in between, so opening the page does not read the folder of every
project. The price: the first book that the CLI or a `git pull` adds to such a project can take 10 minutes to appear.
At most 8 projects are read at once, and a project has at most one running read.

**What an answer waits for.** At most 400 ms for those reads, 400 ms for the tracker and 100 ms for merge proofs. The
rest is there at the next request. `reading` counts the projects whose first read is not over. `failed` names the
projects that could not be read; they never hide the others. A draft carries `validation` only when every issue in it
has a row in the issue store, because a missing row says nothing about the issue. An archived row carries its issue IDs
and no progress. Two registered projects that share a plan home are listed once, under the first one.

**The page**, at `/backlog/orders` since PAN-8038. `useOrderBooks.ts` keeps `all`, `project` and `book` in the address. The open book always comes from the
full read of its own project (`GET /api/orders?project=<key>`), and every write and side read names that project. The
rows of the open project come from its full read, the others from `all=1`, which is asked every 15 seconds and every
second while `reading` is above 0. An answer to a write changes the cached reads of the project it was sent to, also
when another book is open by then. Project and ID together identify a book (`bookKey`), because an ID is a date and a
name. `useBookLink.ts` resolves a link: a project that is not registered gets no order request, and a book without a
project is looked for once through `GET /api/orders/<id>` when the server's own project does not have it.

## Overlays inside the issue drawer (PAN-6321)

Any CSS `transform` on an ancestor, even an identity `scale-100`, makes that
ancestor the containing block for every `position: fixed` descendant — the
fixed element positions against the ancestor's box instead of the viewport.
The issue drawer's `<aside>` carried `scale-100` at rest for exactly this
reason among front-end authors (it reads as a no-op), which silently turned
the drawer into the containing block for anything fixed-positioned inside it:
`PlanDialog`'s overlay, the terminal's right-click menu, and the composer's
slash/trigger menu. The drawer aside now carries no transform utility at rest
(`relative isolate` instead of `scale-100`); only its 200 ms slide-in
animation transforms it, and only for that animation's duration.

Full-window dialogs render through the shared `Modal` component or
`createPortal(..., document.body)` directly, never as a plain `fixed` div
nested in ordinary component output — a portal always positions against the
viewport, regardless of what transforms sit between its call site and
`document.body`. `PlanDialog` uses `createPortal` at `z-[100]`.

**Layering rule:** the drawer scrim and the shared `Modal` scrim are both
`z-index` 100. A portaled dialog that must cover the drawer also uses
`z-[100]`, relying on later DOM append order (not a higher z-index) to sit on
top — document order among equal z-index siblings is what puts a confirm
dialog opened from the drawer above it. Giving such a dialog a higher z-index
than 100 would hide any confirm it later opens, since the confirm renders at
the same `z-[100]` tier. A popover that opens a dialog stays below 100, or it
covers its own question: the System health popover is `z-[90]`.

**Toasts and dialogs:** at 600 px and less the shared `Modal` is a sheet at the
bottom of the window, where toasts also stand. While one is open there,
`PageToaster` (`components/shared/PageToaster.tsx`) puts toasts at the top and
writes the height that they need there to `--toast-room` on the root element
(`0px` without a toast at the top). `Modal.module.css` ends a tall sheet below
that height. A new bottom sheet must use `--toast-room` too. Without an open
dialog, and on a wider page, toasts stand where they stood before.

## Settings places and paths (PAN-7826)

Every name on the settings page that a text may mention is a row of `SETTINGS_PLACES`
(`packages/contracts/src/settings-places.ts`): the sections in nav order, and the panels and controls inside
them. The page renders its nav labels, headings and named buttons from these rows with
`settingsPlaceLabel(id)`, so a changed label changes the page. The row id is the DOM id and the URL hash
(`settingsPlaceHref(id)` gives `/settings#<id>`); the element spreads `settingsPlaceProps(id)`.
The first row is where Settings opens without a section (`useSettingsLanding`); its section is also the first
element of `SettingsPage.tsx`, because the page has its own order in JSX.

**Add a place:** add a row, with `parent` when it is inside another place, then spread `settingsPlaceProps(id)`
on its element and render its text with `settingsPlaceLabel(id)`. A new section also needs an icon in
`settingsPageConstants.ts`; the type check asks for it. Set `nav: false` for a section without a nav entry and
`phone: true` when the phone has its own setting of that name.

**Rename a place:** change `label` and put the old name into `formerly`. Old answers then keep their links, and
`npm run lint:settings-paths` lists every text that still has the old name. Never change the `id`: it is in
addresses people have saved.

**The parser:** `findSettingsPaths(text)` finds `Settings`, an arrow (`→`, `->`, `>`, `›`) and the names of nested
places. It returns the range and id of each known step, and the first unknown name. It leaves a path of another
product alone by the word before it (`System Settings`, `GitHub > Settings`). `formerly` names count only with
`{ formerly: true }`, which only answers use.

**Where a path becomes a link** (always when the text is shown; nothing is stored):

| Text | Part |
| --- | --- |
| An answer | `remarkSettingsPaths` in `ChatMarkdown`, across bold and italic names; not in a file preview |
| A text of the dashboard | `<SettingsPath to="<id>" />`; `settingsPathText(id)` in a button, a `title` or a text about another machine |
| A message from the server | `<SettingsPathText text={message} />` |
| A toast | `installSettingsPathToasts()` in `main.tsx`, for string titles and descriptions |
| A terminal | `withSettingsAddress(text, stream)` in `src/cli/settings-links.ts` adds the address, only on a TTY |

All links are `SettingsPathLink`. `settingsLinkMode()` reads the page address: the app opens the place in the same
window, a pop-out in a new tab, a shared session and `/team` show text, and `/m` and the phone app ask
`PhoneSettingsLinkContext`. In a conversation of a linked machine the link is that machine's
`tailnetDashboardUrl`, or a message that names the machine; it never falls back to the local settings.

A toast is drawn outside the conversation, so it cannot tell which machine its text is about. The two functions in
`src/lib/anywhere/link-client.ts` that every request to another machine uses therefore name the machine in an error it
answers with: `Settings → Permissions` becomes `Settings on desk → Permissions`. The parser finds no path in that, so
no toast can link it to the settings of this machine. An error that reaches the dashboard by another way than these two
functions must be named in the same way.

**Landing:** `useSettingsLanding` scrolls to the place, waits up to 5 s for a control that loads late, opens the
`<details>` around it, focuses it and sets `data-settings-landed` for 2 s. It never calls `click()`.

**Back:** `/settings` replaces the Command Deck, so Back mounts the timeline again. The click stores the message
and its height in the history entry (`src/lib/transcriptReturn.ts` in the frontend), and `useTranscriptReturn`
scrolls there. A new visit to the conversation starts at the newest message as before.

**The check:** `npm run lint:settings-paths` is part of `npm run lint`. It reads the string literals and JSX text of
`src`, `packages`, `apps` and `services`, and the text of `roles/*.md` and `sync-sources/**/*.md`. It fails on a name
that is no place, on a former name, on a path that continues in a template value, on any literal path in the
frontend, and on a row that no element of the page carries.
It also reads the pages (`README.md`, `docs/*.md`, `docs/legal/*.md` and every `*.mdx` except `changelog.mdx`), and
there only the first name after `Settings` counts (PAN-7929): a page also names single controls that are no places.
First names of other products' settings are listed in `OTHER_SETTINGS` in `scripts/lint-settings-paths.mjs`.
