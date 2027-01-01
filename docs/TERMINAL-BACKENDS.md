# Terminal backends

The terminal backend owns agent terminals: it creates the issue workspace, starts agents in panes,
delivers prompts, waits on agent state, streams terminal output, and reports the live inventory.
Nothing about a running agent is stored — the backend is read live and matched to issues by
workspace and pane metadata (PAN-3917, FR-3 to FR-5, FR-17, D10).

Two adapters implement one contract:

| | Herdr (default) | tmux |
| --- | --- | --- |
| Module | `src/lib/terminal-backends/herdr.ts` | `src/lib/terminal-backends/tmux.ts` |
| Transport | NDJSON over `~/.config/herdr/sessions/<instance>/herdr.sock` | `tmux -L <instance>` |
| Agent states | `idle`, `working`, `blocked`, `done`, `unknown` (Herdr's own) | `working`, `idle`, `exited` from `src/lib/agents/liveness.ts` |
| `wait` | `agent.wait` | `unsupported` — tmux has no lifecycle state |
| `observe` / `control` | `herdr terminal session observe\|control` | `unsupported` — the dashboard PTY supervisor serves tmux |
| Metadata tokens | `pane.report_metadata` | `unsupported` — the agent launch metadata is their source |
| Native resume | `unsupported` — protocol 22 has no resume method | `unsupported` |

## Pane state → session presence (PAN-5011)

A pane's own `state` decides the dashboard's `active`/`idle`/`ended` session
presence, which decides whether the composer is open:

| Pane state | Presence |
| --- | --- |
| `working`, `blocked` | `active` |
| `idle`, `done`, `unknown` | `idle` |
| `exited` | `ended` |

Herdr's `done` means the agent's turn finished and it is sitting at the
prompt — the harness pane is still alive, so the composer must stay open; it
is not an exit. `unknown` is a live pane whose harness Herdr could not
identify, not a dead one. Only `exited` (or no pane at all) ends a session.

`presenceForPaneState` in `packages/contracts/src/backend-pane.ts` is the one
place this mapping lives. Its consumers: `deriveSessionPresence`
(`src/dashboard/server/services/session-presence.ts`), `nodeStatusFor`
(`src/dashboard/server/routes/command-deck.ts`),
`buildSpecialistSessionNodes` (`src/dashboard/server/routes/session-tree-specialists.ts`),
`IssuePipelineStrip` (`src/dashboard/frontend/src/components/issue-view/IssuePipelineStrip.tsx`),
and `IssueDrawerDetails` (`src/dashboard/frontend/src/components/issue-detail/IssueDrawerDetails.tsx`).

The pipeline reads the same table for liveness (PAN-5013): `isPaneStateLive`,
beside `presenceForPaneState` in `packages/contracts/src/backend-pane.ts`, is
true for every state except `exited`. The
derived issue state (`src/lib/overdeck/derived-issue-state.ts`), the parked
route's zombie-session rows (`src/dashboard/server/routes/parked.ts`) and the
read model's runtime seed (`seedRuntimeFromPanes` in
`src/dashboard/server/services/agent-state-service.ts`) all use it. A `done`
pane therefore keeps its issue `working` (or `in-review` for a reviewer pane),
counts as idle for the `stuck` attention, and seeds read-model activity `idle`,
never `stopped`. Only `exited` seeds `stopped`.

## The contract

`src/lib/terminal-backends/types.ts` (W2) defines it; `packages/contracts/src/terminal-backend.ts`
holds the shared vocabulary (`TerminalBackendName`, `AgentState`, `AgentRole`, `PaneTokens`,
`BackendAgentSnapshot`). Every operation returns an Effect whose success value is either a typed
result or `{ unsupported: true, reason }` — an operation an adapter cannot perform is a **value**,
not a throw. The error channel carries only genuine failures (socket down, tmux command failed).

Operations: `workspaceFor`, `startAgent`, `prompt`, `wait`, `observe`, `control`, `list`, `events`,
`reportMetadata`, `close`, `resume`.

## Selection (D10, PAN-3956)

Selection is **policy**; availability is a separate **probe**. Neither ever turns a missing Herdr
into a tmux selection.

`selectTerminalBackend(config)` in `select.ts` returns `{ backend, source, diagnostic }`, in
precedence order, and never touches the filesystem:

1. `OVERDECK_TERMINAL_BACKEND=tmux|herdr` (`source: 'env'`) — the explicit override, above config.
   An unrecognized value is ignored with a warning. Every harness that spawns real agents under an
   isolated home sets it to `tmux`, and so does the unit-test setup (`tests/setup.ts`).
2. `terminal.backend` in `~/.overdeck/config.yaml` (`source: 'config'`).
3. Otherwise `herdr` (`source: 'default'`).

`hostTerminalBackendName()` memoizes that policy per process; a failure reading config falls back to
`herdr`, never `tmux`.

`probeHerdrAvailability()` answers whether Herdr can serve **right now**: the `herdr` binary on
`PATH` or in `~/.local/bin`, **and** *this instance's* session socket. No subprocess — `fs.access`
only — and never memoized, so a session server started after dashboard boot is usable at once.
The directory list is `herdrSearchDirs()`, and the terminal streams (`observe`, `control`, and
the launch-time sizing attach) spawn `herdr` with that list as the child's `PATH`, so a dashboard
whose `PATH` omits `~/.local/bin` (an `npx` start) still finds the binary the probe found
(PAN-4630).

What an unavailable Herdr does:

- **Launch:** `resolveLaunchBackend()` (and so `launchAgentPane`, `agentPaneExists`, `pan spawn`)
  throws `TerminalBackendUnavailableError`, whose message names the reason, `pan install`, and
  `terminal.backend: tmux`. `closeAgentPane` still kills a legacy tmux session of the agent's name;
  read paths (`liveAgentInventory`, the terminal bridge, `closeIssuePanes`) read "nothing".
- **Boot:** the dashboard logs exactly one `[terminal] backend=… source=…` line
  (`describeTerminalBackendBoot`), with `console.error` and `UNAVAILABLE:` when Herdr is selected
  but unavailable.
- **Inventory:** the backend inventory never reads tmux on a Herdr host; it serves the last-known
  panes and warns once per failure streak.
- **Doctor:** `pan doctor` reports the `Terminal backend` row as an error, so it exits 1.

Opting into tmux is explicit: `terminal.backend: tmux`. The user-facing page is
[`configuration/terminal-backend.mdx`](../configuration/terminal-backend.mdx).

Adapters register themselves at import time; `registry.ts` resolves a name to an adapter and throws
with the missing import when nothing registered it.

`src/lib/terminal-backends/launch.ts` is the one launch path: it resolves the backend, finds or
creates the issue workspace, starts the pane, and stamps the tokens. Every launcher goes through
it, so none of them can forget a token — see "Spawn paths" below for the full list.

**Claude Code folder trust (PAN-3905, PAN-4242).** Before it starts a Claude Code pane,
`launchAgentPane` marks trusted in `~/.claude.json` the cwd as given, its real path (a trailing
slash or a symlink otherwise writes a key Claude Code never reads) and, inside a git working tree,
the repository root (the main checkout; `claudeTrustTargets` in
`src/lib/workspace-manager/worktree-ops.ts`). Home and `/` are never trusted. The repository root
is needed because Claude Code 2.1.x shows its folder-trust dialog ("This folder pre-approves N tool
permissions … No, continue without these permissions / Yes, I trust this folder") for a worktree
whose `.claude/settings.json` carries `permissions.allow` rules until the root is trusted, even when
the worktree itself is. Workspace settings sync no longer copies the operator's user-level
`permissions` block into workspaces, since those rules already apply to every session. If a Claude
Code agent still has written no transcript 180 s after launch and its pane shows a blocking menu,
its enrichment reports `pendingInputKinds: ['paneQuestion']` (reason `startup_blocked`,
`src/lib/agents/startup-stall.ts`) with the menu and the command to answer it. `pan answer
<agent-or-conv> [n]` lists and answers such a menu, the folder-trust dialog included, through the
host's backend (`resolveAgentPaneIo`), so it works on Herdr as well as tmux.

### Session naming and isolation

The Herdr session name is the **per-home instance name**, `managedInstanceName()` in
`src/lib/instance-name.ts` — the same value `tmux -L` uses as its socket name:

| `OVERDECK_HOME` | instance | Herdr session / socket | tmux socket |
| --- | --- | --- | --- |
| `~/.overdeck` (default) | `overdeck` | `~/.config/herdr/sessions/overdeck/herdr.sock` | `tmux -L overdeck` |
| anything else | `overdeck-<sha1(home)[0..8]>` | `~/.config/herdr/sessions/overdeck-<hash>/herdr.sock` | `tmux -L overdeck-<hash>` |

It is resolved at call time, never at module load, because `OVERDECK_HOME` is set per process.

This is the Herdr half of the PAN-3673 rule: **a derived per-home instance must never take over the
default one.** The availability probe requires *that* instance's socket, so a process serving a
`/tmp` home (a test, an isolated verification stack) cannot see the live `overdeck` session — it
either runs on an explicit tmux policy or fails to launch with `TerminalBackendUnavailableError`.
Before this, any test process on a host with the `herdr` binary and a live `overdeck` socket
selected Herdr and spawned real agents into the operator's session.

A systemd unit that serves the default home therefore runs `herdr --session overdeck server`, which
is correct precisely because `~/.overdeck` owns the `overdeck` instance. A second Overdeck instance
needs its own unit with its own `--session overdeck-<hash>`; it must not reuse the default unit or
the default session name.

### Handles are not session names

Herdr gives every terminal its own id, such as `term_66390d8e1e6bbb2`. It changes at every relaunch.
The page, `/ws/terminal`, stop, costs and transcripts look an agent up by its **agent name**, such as
`agent-pan-7431-review`. Until PAN-7454 three places sent the handle where the name belongs, so the
terminal of every running reviewer stayed empty.

- `BackendPane.terminalId` has the opaque type `TerminalHandle` (`packages/contracts/src/backend-pane.ts`).
  Using it as a session name does not compile. Mark a backend's id with `terminalHandle(...)` where it
  enters a pane, and compare it only with another handle.
- Join a pane to its agent with `paneAgentKey` or `indexPanesByAgentKey`, never by the handle.
- A saved tab or bookmark can still name a handle. `resolveTerminalAttachTarget` attaches it to the agent
  whose live pane carries it. Without one, the page says that the terminal is gone.
- On tmux the pane id, the handle and the agent id are all the session name, so a tmux-shaped fixture hides
  this mistake. `tests/pan-7454-agent-terminals.spec.ts` (dashboard frontend) starts an isolated Herdr
  (`fixtures/isolated-herdr.ts`) and opens the terminal of every kind of agent in a browser.

### Host setup (PAN-3956)

`pan install` and `pan sync` run Herdr host setup (`src/lib/herdr-setup/`). With Herdr installed,
`pan up` makes sure the session server runs. All three skip Herdr under an explicit tmux policy,
`CI` or Vitest. The `--skip-herdr` flag applies to `pan install`.

On macOS and Linux, the dashboard installs a missing Herdr binary at startup when Herdr is
selected and a non-root user runs the default home outside CI, Vitest and peer dashboards.
`startTerminalBackendBoot` starts one background job per process through the same installer as
Home's **Set up** button, after the job for Node.js, Git and tmux ([MANAGED-TOOLS.md](MANAGED-TOOLS.md)). Both use `ensureHerdr({ mode: 'sync' })`. If the binary exists
but its server is stopped, the button can start it. Only the default home can update an existing
binary, and only if Herdr confirms the server is stopped. A stale click while the server is
running or its status is unknown leaves the binary unchanged.

**A dead session server (PAN-7052).** A socket file outlives its server: after a host reboot it is
still on disk and refuses every connection. On a systemd host the unit starts the server again; macOS
has no unit, so `startTerminalBackendBoot` starts it, under the same conditions as the binary install
(`automaticInstallAllowed`: default home, primary dashboard, not root, not CI or Vitest). It starts
nothing until `probeHerdrServer` (`src/lib/herdr-setup/server-probe.ts`) proves the server dead:

| Connection to the session socket | `herdr --session <session> server` process of this user | State | A server is started |
| --- | --- | --- | --- |
| accepted (also a frozen server: the kernel queues the connection) | not checked | `listening` | no |
| refused, or no socket file | exists | `process-only` | no |
| refused, or no socket file | none | `dead` | yes |
| no socket file | the host has no `ps` | `dead` | yes |
| refused, or no socket file | `ps` failed or timed out | `unknown` | no |
| any other error, or no answer in 2 s | not checked | `unknown` | no |

`ensureHerdrServer` applies the same rule for every caller (`pan up`, `pan sync`, `pan install`,
`pan restart --full`): a server that may be alive is waited for and never given a twin. The start goes
through `ensureHerdr({ mode: 'up' })`, so `resume_agents_on_restore = false` is in place first. If it
fails, the dashboard logs the reason and the next step, the **Get set up** card offers **Set up**
(`checkHostBackend` reads a refused socket as unavailable), and every launch error names Herdr and
`pan sync` (`herdrFailureMessage`). Nothing falls back to tmux.

`pan up` requires tmux only under the tmux backend. Under Herdr a missing tmux prints a warning
and `pan up` keeps starting; the dashboard gets tmux at its start (PAN-8103).

| Piece | Where | Notes |
| --- | --- | --- |
| Binary | `~/.local/bin/herdr` | The release pinned in `src/lib/managed-tools/pins.ts`, checked by sha256; stable channel. `pan install` updates when `https://herdr.dev/latest.json` is newer; `pan sync` only when no session server runs for this home. |
| Config | `~/.config/herdr/config.toml` | `[session] resume_agents_on_restore = false`, edited line by line, checked by `herdr config check`, reloaded with `server reload-config`. |
| Session server | `<session>-herdr.service` (`overdeck-herdr.service` for the default home) | systemd user unit with `OOMPolicy=continue` and `ManagedOOMPreference=avoid`, else a detached `herdr --session <session> server` logging to `~/.overdeck/logs/herdr-<session>.log`. |
| Integrations | pilot set `pi`, `omp`, `kimi` (≥ 0.14.0), `opencode` | Installed only when the harness binary resolves. `claude`, `codex`, `hermes` are never installed or removed. |

Nothing ever stops or restarts a running session server — a restart closes every agent pane.

Every pane runs in the unit's cgroup. Under systemd's default `OOMPolicy=stop`, the kernel OOM-killing any
one pane process stopped the whole unit, and `KillMode=control-group` then killed every pane (2026-11-06:
one 660 MB OBS browser process took down every conversation). The unit sets `OOMPolicy=continue`, so only
the killed process dies. `pan install`/`pan sync` rewrite the unit and run `daemon-reload`, which applies
the policy to a running server without restarting it.

`pan doctor` reports `Terminal backend`, `Herdr binary`, `Herdr server`, `Herdr config`, and one
`Herdr integration: <target>` row per target.

See [After a session-server restart (PAN-5091)](#after-a-session-server-restart-pan-5091) for what
Overdeck does when one restarts anyway.

### After a session-server restart (PAN-5091)

A Herdr session server can still go down: a crash, an OOM stop on a unit without
`OOMPolicy=continue`, a unit restart. Because
`resume_agents_on_restore = false`, no harness comes back, and every agent and conversation pane is
gone. By default Overdeck does not resume them by itself: relaunching about 40 harnesses into a host that
just ran out of memory can cause the same OOM again. Resuming by itself when memory allows is not built
yet. It offers a supervised resume of the conversations
and work agents instead (`src/dashboard/server/services/backend-restart-recovery.ts`, primary
dashboard only). The same offer serves a safe shutdown (`pan shutdown`, PAN-5342) and an unclean
restart of Overdeck itself (step 5):

1. **Lost.** `backend-inventory.ts` fires `lost` (`onBackendConnectionChange`) when an event stream
   that was open ends. The service records the operator conversations this machine owns (`conv-`
   sessions, not the backfilled `agent-*` rows, Session Vault copies or released rows) whose row is
   `active`, or ended within the last 60 s (`RESTART_EXIT_WINDOW_MS`). The window covers a harness that
   died moments before the server went down, whose row the conversation lifecycle poll ended in
   between: on a unit still on the default `OOMPolicy=stop`, the kernel OOM-kills one pane process and
   then systemd stops the whole unit. The poll ends no row while the backend is unreadable, so the
   rows still say which conversations were live. The incident opens even when no conversation was
   live: the service also scans, in the background, for work agents (`agent-*` sessions whose
   `state.json` has `role: 'work'`) whose activity time falls in the 10 minutes before the loss
   (step 5 defines activity time). Those agents join the offer when the scan ends; one whose pane is
   live after the restore drops out.
2. **Restored.** `restored` fires once per `lost`, on the first fresh, non-degraded snapshot taken
   while a stream is open again: at the re-open, or at a later refresh when the re-open's snapshot was
   degraded. The service keeps only the recorded conversations whose harness
   `listLiveConversationSessions` does not report, so a stream blip offers nothing, and records each
   ended row's `ended_at`. The list only shrinks after this, so a conversation that dies later is never
   offered as a restart casualty. A second loss starts a new incident: a fresh loss time and fresh
   `ended_at` baselines, carrying over only the names the last offer still held, so a conversation
   resumed after the first restart is offered again when the second one stops it. Answers (step 4)
   stay with what is only carried over. A conversation or agent that the second loss stops, or that
   worked again since the loss before, is asked about again (PAN-7512). A shutdown and an unclean
   restart follow the same rule.
3. **Offer.** `GET /api/backend-restart-recovery` (`read:conversations`) serves the list as one
   Needs-you row (`BackendRestartCard`). Each read drops conversations that are live again, archived,
   released to another machine, paused (`pan pause`), holding a `--hold` kickoff, settled, or stopped
   on purpose. An interrupted conversation counts as settled when a person or a merge settled it, not
   when only the idle sweep did (PAN-7512): that sweep settles what nobody touched for days, and the
   offer must not vanish unseen. An idle conversation leaves on any settle. Stopped on purpose is either a deliberate stop recorded since a minute before the loss
   (`handleConversationStop`, lane stop and lane reap write `conversations.stopped_on_purpose_at`
   through `conversation-stop-marks.ts`, from any process, including `pan flywheel pause` in a CLI
   process; a dashboard restart keeps it) or a row ended again after the offer first saw it ended.
   A failed resume's own later `ended_at` change is not a stop. A successful resume or restart
   clears the stop mark.
4. **Resume all.** `POST /api/backend-restart-recovery/resume-all` (`operate`) resumes them one at a
   time through `handleConversationResume` with resume cause `system`, so the resume contract says the
   process ended unexpectedly, and each harness takes a turn to re-arm its timers and loops.
   `conv-flywheel` goes through `resumeFlywheel` instead, as `pan flywheel resume` does: no resume
   contract, then `/pan-flywheel` re-sent. Before each one it waits while `assessMemoryPressure`
   (MemAvailable, PSI and CPU saturation) is not `ok` or cannot answer (`PRESSURE_WAIT_MS`, 15 s
   between checks) and re-checks the skip rules. This service only starts in a peer
   (`OVERDECK_DISABLE_DEACON=1`) when `OVERDECK_RESTART_RECOVERY_IN_PEER=1` also opts it in
   (`main.ts`); a peer test server started with both of those plus
   `OVERDECK_RESTART_RECOVERY_ADMIT_ALL=1` also skips that wait, so its Playwright test does not
   depend on the runner's load. A primary dashboard ignores the admit-all switch and logs a
   warning (PAN-5836). The run is reserved before the offer is read, so a
   second request answers 409. Agents resume after the conversations, through `resumeAgent`, with
   resume cause `system` (`operator` after a shutdown).
   An optional JSON body `{ "conversations"?: string[], "agents"?: string[] }` resumes only the
   offered items it names; the rest stay offered, and a malformed body answers 400
   `invalid-selection`. `POST /api/backend-restart-recovery/later` (`operate`, PAN-7512) records that
   a person answered for the interrupted sessions the body names (all of them without a body) and
   keeps the offer; 200 `{ "answered": boolean }`, false when there is no offer. A started run records
   an answer for every interrupted session offered at that moment, also the unselected ones; a refused
   one records nothing. The snapshot has `answered: true` while every interrupted session in it is
   answered, so no browser asks again. `POST /api/backend-restart-recovery/stop` (`operate`, PAN-5803) stops a
   running Resume all before its next item and keeps the offer (200, or 409 `not-running`). `POST
   /api/backend-restart-recovery/dismiss` drops the offer and stops a running Resume all before its
   next item; the one in flight finishes.
   After a safe shutdown the snapshot also has `stopped` (the counts: total, interrupted, idle,
   settled) and `idle`, the open conversations the drain stopped between turns (PAN-6884). They resume
   only when the body names them under `"idle"?: string[]`, after everything else, with
   `sendResumeContract: false`, so no turn starts. Kimi still gets its mandatory managed context.
   A request without a body, or one that names them under `conversations`, leaves them offered.
5. **Unclean restart (PAN-5803, PAN-6465).** The primary dashboard keeps a run marker,
   `<OVERDECK_HOME>/dashboard-run.json` (`services/restart-recovery/run-marker.ts`): its pid, start
   time, the host boot time, `aliveAt` (refreshed by a 60 s heartbeat), `cleanExitAt`, stamped as
   the first step of the SIGTERM/SIGINT/SIGHUP handler, before anything that could outlast the 5 s
   grace `pan down` allows, and `cleanExitCause` (`operator` when a stop door — `pan down`, `pan
   shutdown`, `pan reload`, `pan restart`, the supervisor's restart route — wrote
   `<OVERDECK_HOME>/dashboard-stop-intent.json` for this run in the 60 s before the stamp; `signal`
   otherwise, such as an OS shutdown). At the next boot the marker the last run left gives one of
   four verdicts:
   - `no-marker`: no file (also the first boot after upgrading). No offer.
   - `clean-exit`: the same host boot and a clean stamp (`pan reload`, `pan restart`, `pan down`), or
     a host reboot more than 10 minutes after a clean stamp whose cause is `operator` or missing (a
     marker from before PAN-6465). No offer.
   - `host-rebooted`: the host booted again since the marker, with no clean stamp, or a clean stamp
     at most 10 minutes before the new boot (an OS shutdown stops the dashboard moments before it
     reboots), or a clean stamp with cause `signal` at any gap: an OS shutdown, then a machine that
     stayed frozen or off. Its activity window ends 90 s after the stamp.
   - `no-clean-exit`: the same host boot and no clean stamp (the dashboard was SIGKILLed, OOM-killed or
     crashed).

   After `host-rebooted` or `no-clean-exit`, and with no `shutdown.json` (a shutdown seeds its own
   offer, so a `pan shutdown --reboot` is never offered twice), the boot scans in the background,
   never before the HTTP bind (`services/restart-recovery/candidates.ts`). A session's **activity
   time** is the newer of the mtime of `~/.overdeck/agents/<session>/sessions.json` and the mtime of
   the transcript that index names last; the scan reads only the index's last 64 KiB, at most 8 at a
   time. A local conversation or work agent is a candidate when its activity time falls in the
   10 minutes before the run ended (30 minutes for `conv-flywheel`, whose loop sleeps between ticks)
   and not after the run's end: activity after it means the session was resumed since. Candidates
   that are live once the backend answers drop out (the Flywheel watchdog may already have resumed
   `conv-flywheel`). The rest form an offer with cause `reboot`, resumed with cause `system`. An
   in-window session that is paused, held, stopped on purpose, or ended more than 60 s before the run
   ended is **not listed**: the dialog shows it, with the reason, under "N not listed". An unclean
   boot that finds nothing the offer does not already hold adds nothing, so the saved offer keeps
   its loss time. A candidate the offer holds already ran until the host went down, so its answer is
   removed and it is asked about again (PAN-7512). When the backend does not answer yet, the offer is saved unsettled and shows nothing
   (PAN-7052). The first read the backend answers drops the sessions that are live and shows the rest,
   however late that is, also after another dashboard restart.

The offer (never the run) is saved to `<OVERDECK_HOME>/restart-recovery-offer.json` on every change
and loaded at primary boot, so a dashboard restart such as the Flywheel's `pan reload` keeps it. A
restart ends a run in progress; its unstarted items stay offered. The file also holds the answered
sessions (`answered`), so an answer survives the restart. Dismiss deletes the file. tmux hosts
never fire the edges, because the tmux adapter has no event stream, but the unclean-restart offer
works on every backend.

**The dialog.** The Needs-you row (`BackendRestartCard`) shows the cause (Unclean restart, Herdr
restarted, pan shutdown), the time and the first stopped names, with one **Review…** button. It
opens `RestartRecoveryDialog`, and the top bar's **Resume N** control (shown while interrupted work is
offered or a run is in progress) and the command palette's **Review restart recovery…** action also
open it; with idle conversations alone, only the palette does. It opens by itself only while
interrupted work is offered that nobody answered for (PAN-7512). A dialog that opened by itself also
closes by itself when that reason goes: answered in another browser, resumed by hand, or the issue
turned out to be closed. One a person opened, or in which they checked something, stays open. **Later**
writes `localStorage['overdeck.restartRecovery.seenIncident']` (`cause:lostAt`) first, posts `later`
with the interrupted items, and removes the mark once the snapshot says `answered`, so a reload in
between, or a device that may read but not write, does not ask again. The dialog groups the items by
project, every item checked to start. Idle conversations a shutdown stopped are one group after the
projects, unchecked to start; the selection bar and Resume all leave them out. **Resume N selected**
(Enter) posts the selection, **Resume all** posts no body, **Later** (or X, Escape, a scrim click)
closes the dialog, keeps the offer, and keeps the operator's unchecked items for the next open until a
resume or Resume none acts on them, and **Resume none** dismisses the offer. During a run it offers
**Stop after current** and **Hide, keep running**; after a run, **Retry failed** and **Close**.
Resuming by itself is not built yet.

A single agent resumes with `pan resume <id>`. A single conversation resumes with `pan conversations
resume <name>` or the MCP `resume_conversation` tool, over `POST /api/conversations/:name/resume`.

## Detection policy per harness (PAN-3917 W12)

Herdr's agent detector reads the pane's **foreground process** and matches it against its own agent
manifest. That decides how a launch is made, per harness, in `detectionPolicyFor`
(`src/lib/terminal-backends/launch.ts`) — the launcher puts the answer on the start spec
(`StartAgentSpec.detection`) and the Herdr adapter branches on it.

| Harness | Pane foreground process | Detection | How `startAgent` ends |
| --- | --- | --- | --- |
| `claude-code` | `claude` (the real CLI; the PTY supervisor is refused on Herdr) | **required** | waits for detection (~2s live), `agent.rename` binds the Overdeck agent id |
| `codex` | `node dist/codex-app-server-host.js` (or the codex TUI under `codex.transport: tui`) | not required | **pane-bound**: stamp, send the launcher, return |
| `acp` / `opencode` | `node dist/acp-host.js` | not required | pane-bound |
| `kimi-code` | the kimi launcher/supervisor | not required | pane-bound |
| `ohmypi` / `muse` | `omp` / the muse TUI, both under Overdeck's wrapper | not required | pane-bound |

A **pane-bound** launch opens a new tab for the agent (PAN-4582 — splitting a pane out of the
workspace's shared tab halved the remaining rows on every launch), sizes its PTY to the tab's
layout rect, stamps `pane.report_metadata` (the four tokens plus `agentId`, and `title` /
`display_agent` so the Herdr UI still names it), sends the launcher, and returns the pane reference
immediately. Herdr's agent state for that pane stays `unknown`, which is the truth. Nothing waits
for a detection that cannot happen — waiting for it is what killed `agent-pan-3705-review` (codex,
gpt-5.6-sol) 61s after launch on 2026-09-19 while its app-server host was already connected and
writing `appserver-events.jsonl`.

Everything downstream follows the pane instead of the agent record:

- **Inventory** (`listHerdrAgents`) reads `agent.list` *and* the session snapshot's panes, keyed by
  the `agentId` token, so a token-stamped pane with no detected agent is a live agent and a pane
  Herdr later detects is not counted twice. It deliberately stops at "the pane exists" — a census
  must not fan out one `pane.process_info` per pane; `isAlive` is the oracle that asks.
- **Liveness** (`probeHerdrAgentLiveness`, used by `isAlive`) falls back to the same token scan when
  `agent.get` says "no such agent", and then asks the pane's **foreground process**, because a Herdr
  pane OUTLIVES the process typed into it: the launcher is a child of the pane's shell, so a harness
  that exits leaves the pane sitting at `$`. Verified live — an idle pane reports its own shell
  (`foreground_processes = [bash]`, `pid === shell_pid`), a working one reports the harness or its
  host with a different pid. So: `absent` when the snapshot no longer lists the pane, `exited` when
  only the shell is left (a confirmed death, `pane-dead`), `alive` while a process of its own runs,
  `indeterminate` whenever a probe itself failed. This is the Herdr analog of the tmux oracle's
  process-subtree walk, and it is what keeps a claude-code agent whose name Herdr released from
  reading alive forever. `findHerdrAgent` applies the same check, so a dead-shell pane neither
  blocks a respawn (`agentPaneExists`) nor receives a message.
- **Delivery** — see "Message delivery routing" below.
- **Close** is by pane reference (`AgentState.paneId`, recorded the moment `startAgent` returns), so
  a spawn failure cleans up its own pane on either policy.

## Stopping an agent (PAN-3947)

Every stop path terminates the agent **through the terminal backend** — never by rewriting state
alone, and never by assuming a tmux session exists. Before PAN-3947, `stopAgent` ran only
`tmux kill-session`; on a Herdr host there is no such session, so `pan kill`, dashboard Stop and the
post-merge lifecycle wrote `stopped` while the pane and the idle harness in it stayed alive. Every
liveness reader still saw the agent, the next start was refused as "already running", and
close-out's DoD row 5 failed on "running agents" until the panes were closed by hand.

The primitives live in `src/lib/terminal-backends/launch.ts` and go through the adapter's `close`:

| Primitive | Herdr | tmux |
| --- | --- | --- |
| `closeAgentPane(agentId)` | `pane.close` on every pane the agent occupies: the live agent's pane, every pane stamped with its `agentId` token, and the pane its `state.json` recorded (`backend: herdr`, `paneId`), per `herdr-agent-terminals.ts` — **with no liveness check**, so a residue pane whose shell is back at `$` closes too. The recorded pane is the fallback once a Herdr restore has dropped every pane's tokens (PAN-3966); it is skipped when another agent's `agentId` token, or a detected harness under another name, sits in it. A workspace the agent owns alone (its label or `issue` token is the agent id: a role run such as `sequencer-<projectKey>`, for example `sequencer-overdeck`) closes whole with `workspace.close`, root shell included. An issue workspace is shared by the issue's agents (`launchAgentPane` opens every role its own tab in it, PAN-4582), so closing one agent's pane closes only its tab — never the workspace — and a stop never closes the workspace either. Closing a workspace's last pane closes the workspace itself. A same-name tmux session left from before the host moved to Herdr is killed as well. | `kill-session` through the tmux adapter, when the session exists. |
| `closeIssuePanes(issueId, { roles? })` | `pane.close` on every inventory pane whose `issue` token matches, optionally filtered by `role` — never an operator conversation pane (`conv-*`). Without `roles` (close-out) the issue's workspaces close whole with `workspace.close`, root shell and untagged residue included. They are found by `issue` token, or by label once a Herdr restore has dropped the token (#4096). A workspace holding a pane that names another owner (another issue's token, or a `conv-*` agent) is not closed whole; only the issue's and untagged panes in it are closed. With `roles`, an untagged pane is left alone. | No-op — the callers' session-name scans already reach every tmux session, and a tmux pane carries no tokens. |

Both never throw; a Herdr socket failure closes nothing and the stop still completes.

Who uses them:

- **`stopAgent`** (async, `src/lib/agents/termination.ts`) — calls `closeAgentPane` after capturing
  output and before the orphan-launcher sweep. Every async caller inherits it: the dashboard
  Stop/Delete routes, recovery and restart, preemption, the closed-issue reaper, spawn-failure
  cleanup.
- **`pan kill` / `pan stop` / `pan pause`** — use the async `stopAgent`, and decide "running" and "live
  sibling" with `agentPaneExists`, not `sessionExistsSync`.
- **`killAllReviewerSessions`** (`pan review abort`, forced review re-dispatch, merge, reset;
  `src/lib/cloister/review-agent.ts`) — closes each of the issue's reviewers (its `agent-<id>-review*`
  rows plus any matching tmux session) with `closeAgentPaneDetailed`, then writes `stopped` through
  `stopAgent` for every reviewer it closed or whose row still claims `running`/`starting`. A failed close
  is returned in `failed` and that reviewer's row is left alone. It used to list tmux sessions only, so on
  Herdr it closed nothing and wrote no row (PAN-3939).
- **`killAllReviewSessions`** (`pan down`; `src/lib/cloister/review-agent.ts`) — the shutdown sweep across
  every issue. Candidates are tmux sessions with a reviewer name (legacy `review-coordinator-*` and friends
  included), `agent-<id>-review[-<lane>]` rows that still claim `running`/`starting`, and on Herdr the live
  panes stamped with a reviewer `agentId` and role `review`; a stopped row is not probed. A candidate whose
  row names another role is skipped, and `conv-*` panes never match. Each is closed with
  `closeAgentPaneDetailed` and marked `stopped` through `stopAgent`, and a failed close is returned in
  `failed` with its row left alone. It used to list and kill tmux sessions only, so on Herdr `pan down`
  reported no review sessions while their panes survived (#4182).
- **The failed review spawn teardown** (`teardownFailedReviewSpawn`, PAN-3674) — when a review dispatch
  throws after creating its runtime, the reviewer this dispatch started is closed with
  `closeAgentPaneDetailed` and marked `stopped` through `stopAgent`. A failed close is appended to the
  dispatch error and the row is left alone. It used to kill the tmux session only, so on Herdr the
  half-started pane stayed up (#4182).
- **The review synthesis dispatch guard** (`spawnReviewRoleForIssue`) — asks `isAlive` for
  `agent-<id>-review`. A live harness is the review in progress (subject to the run-id and finished-report
  checks); a confirmed death with a pane left behind (`pane-dead`, `runtime-missing`) is closed and
  re-dispatched; `runtime-indeterminate` holds the dispatch rather than launch a duplicate. It used to read
  tmux's session list and `#{pane_dead}`, so a bare shell after the harness exited blocked every later
  dispatch on tmux, and on Herdr the guard never matched (PAN-3939).
- **`spawnRun`'s warm-idle reap** (PAN-2579, `reapWarmIdleRoleRun` in `src/lib/agents/warm-idle-reap.ts`) — when
  a role run's pane is still there at dispatch, it asks `isAlive` and reaps through `stopAgent` when
  `isFinishedRoleRun` says the previous run finished. It used to read tmux's `#{pane_dead}`, which a
  Herdr host always answered "not dead", so every re-dispatch was refused as "already running"
  (PAN-3966). A role run's harness is interactive and never exits on its own, so a finished run is
  usually a live harness idle at its prompt, not a dead pane (PAN-3923). Role runs do not close their
  own pane when they finish, on either backend: sessions stay warm (PAN-2579), and the next dispatch
  reaps the leftover here. The rule:

  | Liveness verdict | Previous run's `state.json` | Result |
  | --- | --- | --- |
  | any | missing, no status, or `starting` | refused |
  | `pane-dead`, `runtime-missing`, `no-session` (no live harness in the pane) | status past `starting` | reaped |
  | alive, Herdr `idle` or `done` on two probes 5 s apart, work activity older than 60 s | one-shot role (`sequencer`), `running` | reaped |
  | alive, Herdr `idle` or `done` | any other role, fresh activity, or a second probe that no longer reads idle/done | refused |
  | alive, Herdr `unknown`, transcript says the newest turn ended, on two probes 5 s apart, work activity older than 60 s | one-shot role (`sequencer`), `running`, transcript written since the run started | reaped |
  | alive, Herdr `unknown` | any other role, fresh activity, a turn still running, no readable transcript, or a Claude Code or Muse transcript | refused |
  | alive, Herdr `working` or `blocked` | any | refused |
  | alive on tmux (no per-pane agent state) | any | refused |
  | `runtime-indeterminate`, or the probe threw | any | refused |

  A run that is `starting`, or has no state, may be booting: `launcher.sh` runs its prologue before the
  harness execs, so the pane reads `runtime-missing`, and `resumeAgent` and `restartAgent` both hold
  `starting` while they relaunch. `spawnRun` marks a run `running` only after its prompt is delivered.

  Herdr's `idle`/`done` means "waiting for input", not "done for good": Claude Code also sits at its
  prompt while it waits on a background task or a usage limit. So the idle branch applies only to roles
  whose prompt is a single turn that ends the run (`ONE_SHOT_ROLES` in `warm-idle-reap.ts`: the
  sequencer), and only when work activity is stale by the `liveness.ts` rule (`idleAgeMs`, never the
  label alone) on two probes. The review synthesis parent waits idle in STANDBY for its reviewers, and
  the tier supervisor stays resident between commit deliveries; a re-dispatch of either is refused.
  Work, plan, test, knowledge, worker and review-lane runs are refused too.

  After a reap, `spawnRun` waits (up to 3 s) for the backend to drop the pane before it relaunches under
  the same name, because Herdr drops the record asynchronously. On Herdr, `isAlive` carries the pane's
  `agent_status` as `backendState` on an alive verdict; tmux verdicts carry none.

  **Non-Claude harnesses on Herdr (#4169).** Herdr tracks `agent_status` only for Claude Code panes
  (`detectionPolicyFor` in `src/lib/terminal-backends/launch.ts`). Codex, kimi-code, pi, opencode and
  ACP panes are pane-bound and read `unknown`. For those, the run's own transcript stands in for the
  label: `roleRunTurnFinished` (`warm-idle-reap.ts`) resolves the transcript through
  `resolveAgentTranscriptCandidate` and `transcriptTurnFinished` (`src/lib/agents/transcript-turn.ts`)
  reads its tail for the newest record that starts or ends a turn:

  | Harness | Transcript | Finished when the newest turn record is |
  | --- | --- | --- |
  | codex | rollout JSONL | `task_complete` or `turn_aborted` (not `task_started`) |
  | kimi-code | `wire.jsonl` | a `step.end` with `finishReason: end_turn` (not `turn.prompt`, `step.begin`, or a `step.end` for a tool call) |
  | pi, ohmypi | session JSONL | an assistant `message` with `stopReason` `stop` or `aborted` (not `toolUse`, and not `error`, which Pi may retry) |
  | acp, opencode | ACP host transcript | `turn_completed` or `prompt_failed` (not a user prompt or `prompt_queued`; `prompt_stalled` is skipped) |

  Every #4162 guard still applies: only a one-shot role that is `running`, work activity older than
  60 s, and a second probe 5 s later that re-reads the transcript. The transcript must also have been
  written since the run's `startedAt`, so an earlier run's finished transcript never counts. A missing
  or unreadable transcript, a Claude Code pane that reads `unknown`, and Muse panes stay refused until
  the process exits and the pane reads confirmed dead. The signal is consulted only for Herdr's
  `unknown`; tmux panes are unchanged. `getSequencerRunStatus` uses the same reader.
- **tmux `has-session` errors** — on the tmux path, `isAlive` re-asks a false `sessionExists` through the
  three-part `queryTmuxSession` (`src/lib/agents/tmux-session-query.ts`). Only a clean "no such
  session" is `no-session`; a tmux error or timeout is `runtime-indeterminate`, never a confirmed death.
  A missing tmux binary is `runtime-indeterminate` on a tmux host, which requires it, and `no-session` for
  the legacy check on a Herdr host, which does not. The other `sessionExists` callers outside the
  liveness door still read a failure as false.
- **Dashboard Pause and Suspend** — probe with `agentPaneExists` and close with `closeAgentPane`.
- **Post-merge lifecycle** (`postMergeLifecycle` in `src/lib/cloister/merge-agent.ts`) —
  `closeAgentPane` for the work, planning and strike agents; `closeIssuePanes` with roles
  `review`, `test`, `uat` for the specialists.
- **Close-out teardown** (`teardown-workspace.ts`) and the closed-issue residue reaper
  (`reap-issue-residue.ts`) — `closeIssuePanes(issueId)` for every pane of the issue, after the
  tmux session-name sweep.

`stopAgentSync` is **tmux-only**: Herdr is an async socket, so the sync variant can kill a tmux
session but cannot close a Herdr pane. Its remaining callers are sync internals (`health.ts`
force-kill, the `concurrency.ts` emergency brake, `handoff.ts`, the memory governor's hard-band
shed); a new stop path must use `stopAgent`.

Stopping does not infer lifecycle state: supervisor-launched agents still write `stopped` from the
supervisor's own `exited` event, and liveness stays with `src/lib/agents/liveness.ts`, which now
sees the pane gone.

## Pane metadata (FR-5)

Every launcher stamps four tokens on its pane: `issue`, `role`, `harness`, `model`, plus `agentId` —
the Overdeck agent id. `role` is one of
`work`, `worker`, `review`, `test`, `uat`, `strike`, `plan`, `conversation`. An operator conversation
carries role `conversation` and **no** `issue` token — that absence is also how the prompt guard
recognizes an operator sender. Overdeck's own `ship` role maps to the `uat` token role (`toPaneRole`).

A pane with no `role` token (a restored shell, a workspace's root shell) has no `role` in
`BackendPane`; UI text shows `terminal` for it. It is not an agent: `isAgentPane` (a pane with an
`agentId`, `packages/contracts/src/backend-pane.ts`) is false for it, so it is left out of agent
counts, the work-agent ceiling and the Resources agent list (PAN-5842).

**Conversations and handoffs (PAN-3921).** Every conversation — dashboard, `pan fork`,
`pan handoff`, `pan flywheel start` — launches through `launchAgentPane` with the live agent name
`conv-<name>` and role `conversation` by default; an issue-scoped conversation also carries the
`issue` token. `pan handoff --issue X --role review` stamps role `review` and issue `X`, so the
handoff renders as X's Review row. The role is persisted in
`~/.overdeck/conversations/conv-<name>/pane-role` and re-stamped on every respawn, resume and
restart-all of that conversation. With `--issue` and no `--cwd`, the handoff starts in
`workspaces/feature-<issue>` when it exists. On Herdr the PTY supervisor is refused only for
Claude Code, the one conversation harness Herdr must detect; kimi-code, muse and the codex TUI are
pane-bound (no Herdr agent record, so `agent.prompt` cannot reach them) and keep the supervisor as
their delivery path (`conversationUsesSupervisor`). The launcher exports `OVERDECK_AGENT_ID` on Herdr (the hooks have no `$TMUX` to read the name
from), and the keep-alive sleep loop is tmux-only, as for planners. Every non-remote launcher also
writes the `pan` shim to `~/.overdeck/cli-bin` and puts that directory first on PATH (PAN-2630). On
Herdr the launcher `exec`s
Claude Code, so the pane's foreground process is `claude` and Herdr's detection sees it (see
"supervisor vs direct exec" below); on tmux Claude Code still runs as the launcher's child.

An issue workspace is created with `label: <issueId>` and stamped with the `issue` token. A Herdr
session restore drops every workspace and pane token and keeps the labels (seen live on 2026-09-24:
16 of 17 workspaces untagged, all 17 labels intact). `workspaceFor` therefore looks up the `issue`
token first, then the label of a workspace that carries no `issue` token, and re-stamps the token on
the workspace it re-adopts (`herdr-workspaces.ts`, #4096). A token-only lookup created a duplicate
workspace on every launch after a restore.

A restore also strands the panes it dropped tokens from. Herdr recreates every saved pane as a
fresh shell with no tokens, a few seconds after its session server starts, and nothing else closes
them. The hygiene scheduler's residue reaper (`herdr-residue-reaper.ts`, PAN-4582, PAN-5842) closes
them. A candidate (no `agentId` token, not detected, process back at its shell prompt) is closed
only once it has been seen on two consecutive sweeps — a pane mid-launch looks identical to a
residue shell for the few seconds before Overdeck stamps its tokens, and a single sweep cannot tell
them apart. A pane whose shell has a child process is never a candidate.

The reaper treats a pane as **restored** when its shell started within 120 s
(`RESTORE_WINDOW_MS`) of its parent, the Herdr session server. `readPaneShellOrigin`
(`herdr-pane-shell.ts`) reads both start times from `/proc/<pid>/stat`, and the shell's children
from `/proc/<pid>/task/<pid>/children`; any read failure answers "unknown", and an unknown pane is
never closed by this rule (so the rule does nothing on macOS). A restored pane with no tokens at
all, no detected agent, its shell at the prompt and no child process is closed in **any**
workspace, and a workspace of only such panes closes whole — a restore also drops the workspace's
`issue` token. Any other residue pane is closed only in an owned workspace (one with an `issue`
token), and that workspace's last pane is kept as its root shell, since closing it would close the
workspace. When a sweep first sights a restored pane, it schedules one confirm sweep 60 s later, so
the restored shells close about a minute after the sweep that found them. The reaper runs from
`hygiene-scheduler.ts` at Deacon startup and every 10 minutes, and honors the global Deacon
pause/freeze like every other hygiene routine.

Because the reaper can close a restored workspace between `workspaceFor` adopting it by label and
the agent starting, `launchAgentPane` places an agent again once when Herdr answers
`workspace_not_found`. herdr 0.9.1 has no setting that skips the layout restore (its only
`[session]` key is `resume_agents_on_restore`), so Overdeck restores and then closes, and
`pan doctor` checks only `resume_agents_on_restore`.

`BackendPane.agentId` (PAN-3920) carries the Overdeck agent id into the dashboard's pane
inventory: on Herdr it is the pane's `agentId` token, else Herdr's live agent name — but only on
a pane that carries Overdeck tokens, because Herdr names every agent it detects (`codex-1`,
`claude-1`), the operator's own panes included; on tmux it is the session name of an Overdeck
session (agent state, or an `agent-`/`planning-`/`strike-`/`conv-` name). On Herdr `pane.id` is the
backend handle (`w1:p1`), not the agent name, so any join from an agent to its pane — the
Agents Directory's first of all — must go through `indexPanesByAgentKey`
(`packages/contracts/src/backend-pane.ts`, PAN-4320), never `pane.id`. The Herdr `pane-created`
and `metadata` events carry `agentId` (the same `agentIdOf` rule the adapter's `list()` uses)
and `pane-created` carries the pane's real `terminalId`, so an event-created pane answers for
its agent at once, not on the next inventory refresh.

## Spawn paths (PAN-3960)

Every path that starts an agent or a planner goes through `launchAgentPane`, so each one lands on
the backend the host selects **now** and stamps the same four tokens. None of them calls tmux
`createSession` directly; tmux lives only inside the tmux adapter.

| Path | Code | `role` token |
| --- | --- | --- |
| Work agents (`pan start`, `pan strike`) | `spawnAgent` in `src/lib/agents/spawn.ts` | `work`, `strike` |
| Specialists (review, test, ship, plan) and `pan review spawn-reviewer` | `spawnRun` in `src/lib/agents/spawn.ts` | `review`, `test`, `uat`, `plan` |
| Registered workers (`pan worker run`, PAN-3920) | `startWorker` in `src/lib/agents/worker/start.ts` → `spawnRun` | `worker` (plus a `parent` token when the worker has a parent) |
| Planning (`pan plan`, the plan phase of `pan start`, dashboard Start Planning) | `spawnPlanningSession` in `src/lib/planning/spawn-planning-session.ts` | `plan` |
| Planning continuation (a user message to a dead planner) | `POST /api/planning/:issueId/message` in `src/dashboard/server/routes/misc/planning.ts` | `plan` |
| Resume (`pan resume`, dashboard Resume, auto-resume) | `resumeAgent` in `src/lib/agents/resume.ts` | the agent's role |
| Restart (dashboard Restart and restart-all) | `restartAgent` in `src/lib/agents/recovery.ts` | the agent's role |
| Crash recovery (`pan recover`, dashboard Recover, the health force-kill path) | `recoverAgent` in `src/lib/agents/recovery.ts` | the agent's role |
| Message-triggered fallback relaunch (only while `ALLOW_SESSION_ROTATION_ON_RESUME` is on; it is off) | `messageAgent` in `src/lib/agents/messaging.ts` | the agent's role |
| Conversations (dashboard, `pan fork`, `pan handoff`, `pan flywheel start`; resume, switch-model, restart-all) | `spawnConversationSession` in `src/lib/overdeck/conversation-runtime.ts` | `conversation`, or the `pan handoff --role` value |

**Resume, restart and recovery relaunch on the host's backend, not the old pane's.** An agent that
last ran in a tmux session is relaunched as a Herdr pane on a Herdr host, and the other way round.
Before the relaunch, `closeAgentPane` closes whatever is left of the old one — on Herdr that
includes a same-name tmux session from before the host moved. Recorded `backend` / `paneId` on the
agent state are overwritten from the pane `launchAgentPane` returns; nothing reads them to choose a
backend.

Liveness on these paths comes from `src/lib/agents/liveness.ts` (`isAlive`), like every other
reader: resume treats a confirmed death as a crash, recovery leaves an `alive` agent alone, and a
`runtime-indeterminate` probe is never a death, so neither reaps on it.

Two tmux-only behaviors the planning path always had are kept, and are no-ops on Herdr
(`src/lib/terminal-backends/launch.ts`):

- `prepareTmuxServer(backend, vars)` starts the tmux server with a parked `overdeck-init` session
  and removes leaked variables (`GITHUB_TOKEN`, `LINEAR_API_KEY`, `CLAUDECODE`, provider keys) from
  its global environment — `-e` can set a variable but never unset one.
- `keepTmuxSessionOpen(pane)` sets `destroy-unattached off` and `remain-on-exit on`.

The planner's launcher keeps its `while true; do sleep 60; done` keep-alive tail on tmux only: in a
Herdr pane that loop is a non-shell foreground process, so the Herdr liveness probe would read a
finished planner as alive forever. A Herdr pane already outlives its process.

The planner's stop and status paths follow the same backend: finalize (`planning-promotion.ts`)
and abort (`planning-sessions.ts`) use `closeAgentPane` rather than tmux calls, and the dashboard's
planning status and message routes both ask the liveness oracle (`isAlive`) rather than reading a
pane. The two routes answer an indeterminate probe differently (PAN-6316): the message route's
relaunch guard treats it as a live planner — it delivers the message and never relaunches, since a
probe outage must not double-launch a possibly-live session — while the status route counts it as
a session only when the planner's own agent record says `starting` or `running`, so an issue with
no planner opens the Plan dialog on its start screen instead of a fake live session. A planner
inside its 60 s launch window (`PLANNER_LAUNCH_GRACE_MS`) counts as live on both routes. The Stop
route uses `closeAgentPaneDetailed` to tell "nothing was running" apart from "the close failed".

The runtime-class `spawnAgent` of the muse and kimi-code runtimes, reached only from Cloister's
session rotation and crash respawn (`session-rotation.ts`, `service-crash.ts`), launches through
`launchRuntimePane` (`src/lib/runtimes/runtime-pane-launch.ts`, #3936): `launchAgentPane` on the
host's backend with the same four tokens and the pane recorded on the agent state. Both keep the
PTY supervisor on Herdr too (`runtimeUsesSupervisor`, the rule conversations follow): they are
pane-bound, so Herdr holds no agent record `agent.prompt` could reach and tmux `send-keys` cannot
reach a Herdr pane — the supervisor socket is their delivery path. A failed start closes the Herdr pane with `closeBackendPane`. kimi-code's
readiness is the new session directory under the kimi home, which does not depend on pane text.
muse's is its prompt scan; on Herdr, where a TUI on the alternate screen reads back empty, a pane
that is still present and has written its session log counts as started once the 60 s scan ends.

**Not yet routed** (tracked elsewhere): the
runtime-class `spawnAgent` of the codex, acp, ohmypi and pi runtimes — the claude-code runtime
delegates to `spawnAgent` and is routed. Remote Fly agents run tmux on the remote VM, not the local backend. Workspace run
commands, plain dashboard terminals and the codex auth login are not agents.

`GET /api/agents/:id/output` reads the pane through `readAgentPaneText` (Herdr `pane.read`, tmux
`capture-pane`). On a Herdr host a miss tries the legacy tmux session once, then the saved
`output.log` (#4097).

`pan status` reports each agent's `alive` from `isAlive` (`src/lib/agents/liveness.ts`), plus
`livenessReason` when it is not alive; `runtime-indeterminate` prints as `unknown`, not `stopped`.
`pan status --json` still carries `tmuxActive` for compatibility, but it is deprecated: it is tmux
session presence only and is always `false` for a Herdr agent (#4097).

A graceful restart's 60-second warning reaches a Herdr agent through `deliverAgentMessage`; on tmux
it is still Escape twice and a tmux paste (`src/lib/graceful-restart.ts`).

**Every runtime's `isRunning` asks `isAlive`, and Cloister's pokes and crash handling never act on
unknown liveness** (#4116). Runtime modules cannot import `liveness.ts` directly, because that closes
an import cycle through `agents.ts`. Instead, `src/lib/runtimes/index.ts` registers the oracle in
`src/lib/runtimes/runtime-liveness.ts`, and every runtime's `isRunning` asks it. `isRunning` is `true`
only when the oracle confirms the agent alive.

In `src/lib/cloister/service-crash.ts`:

- `pokeAgentWithEscalation` asks `isAlive` itself. It pokes only a confirmed-alive agent. When the
  backend does not answer (`runtime-indeterminate`), it neither pokes nor changes the no-progress
  streak.
- `progressFingerprint`, which judges whether a poke did anything, reads the pane with
  `readAgentPaneText` (#4121). It combines the workspace HEAD, the pane tail, and the runtime
  heartbeat (the transcript mtime for claude-code). When the pane read throws or returns no text, the
  fingerprint is unknown, and the poke is skipped without changing the streak. A fingerprint that
  moved since the last poke counts as progress, so that agent is not poked either. Only an unchanged
  fingerprint counts toward the tier-3 `idle-alive` pause.
- `handleAgentCrash` counts a crash and emits `agent.heartbeat_dead` only when `isConfirmedDead`
  holds.

`getAgentHealth` (`src/lib/cloister/health.ts`) is synchronous. It treats only a synchronous `false`
as a dead agent, never a pending answer, and the health loop decides which agents are live.

**Crash detection and the start conflict check ask `isAlive`** (#4105). `detectCrashedAgents`
(`pan recover`, `pan recover --all`, `autoRecoverAgents`) lists a `running` agent as crashed only
when `isConfirmedDead` holds, so a live Herdr agent is not crashed and a `runtime-indeterminate`
answer (backend unreachable) is never a crash. `findConflictingWorkAgents` (the `pan start` "other
work sessions are still live" refusal) counts every other work agent for the issue that is not
confirmed dead, so an unanswered probe blocks the start. Neither reads the tmux-only `tmuxActive`.
`GET /api/agents` reports pane liveness as `hasLivePane`; `hasLiveTmuxSession` is a deprecated
alias with the same value, true for a live pane on either backend. The same pair rides on the
read-model `AgentSnapshot`, the `agent.status_changed` payload and the work-agent lifecycle
object. The shared reducer fills whichever name an event omits, so stored events that carry only
`hasLiveTmuxSession` still set `hasLivePane`. Readers use `hasLivePane`.

**No new agent check asks tmux `sessionExists`** (PAN-5652). `sessionExists` and
`sessionExistsSync` in `src/lib/tmux.ts` run `tmux has-session`, which is false for every Herdr
agent. Ask agent liveness with `isAlive` (`src/lib/agents/liveness.ts`) and pane presence with
`agentPaneExists` or `probeAgentPane` (`src/lib/terminal-backends/`). `scripts/lint-liveness.sh`
counts each `src/` file that imports the tmux probe against
`scripts/tmux-session-exists-baseline.txt`; a new file or a higher count fails, and raising a row
needs an issue reference. The remaining rows are tmux-only sessions (upgrade, login, Run and
terminal attach), the tmux backend adapter, and known agent-check debt (`overdeck/agents.ts`,
`agents/termination.ts`, `agents/pending-decision-gate.ts`).

**No reader filters on `tmuxActive`** (#4109). `listRunningAgents()` still returns the flag, but it
is tmux session presence only, so it is `false` for every Herdr agent. The former readers now read
the selected backend's live inventory (`listLiveAgentIds` / `listLiveAgentPanes` in
`src/lib/terminal-backends/inventory.ts`) or await `isAlive`, and `scripts/lint-liveness.sh` bans
`.tmuxActive` reads in them. What each does when the inventory is unreadable (`null`) depends on
whether it acts:

- **Does not act on unknown:** the memory governor pauses only agents the inventory lists, and
  none when it is unreadable. The Cloister health loop skips a round whose inventory is
  unreadable and keeps its previous running set. An agent missing from a readable inventory is a
  crash only when `isConfirmedDead(await isAlive(id))` holds; otherwise it is re-checked next round.
  `POST /api/agents/restart-all` answers 503 and restarts nothing, and the
  restart-with-current-config list is empty.
- **Treats unknown as live:** the governor still sheds merged stacks, but any agent for the issue
  that the inventory lists or that has a `running` row protects its stack. `pan workspace update`
  (`findLiveAgentInWorkspace`, via `isAlive`) refuses to run under a probe that did not answer.
  `pan show --health ping|check` (`lib/health.ts`) reports an unanswered probe as a `warning` that
  neither increments nor resets the force-kill counter. Its last-activity age comes from the
  transcript heartbeat: `lib/health.ts` loads the runtime registry, which registers the heartbeat
  lookup with `liveness.ts`. A CLI process has no runtime mirror and a Herdr pane has no tmux
  `window_activity`, so without the heartbeat every Herdr agent older than 30 minutes would read
  `stuck` (PAN-4595). `pingAgent` reports an agent with no state or runtime record at all as
  `absent`, unless liveness itself answers `alive: true` (then it classifies normally instead);
  either way its ping writes no health.json for that record-less id. `pan show --health` with no
  work-agent record prints `no work agent record — …` about the planning agent instead of pinging
  one (PAN-6414).
  Cloister `emergencyStop` stops every agent the inventory lists plus every
  `running` row, through `stopAgent` (which closes Herdr panes), and reports a stop whose pane is
  not confirmed gone as `unconfirmedAgents`, apart from `killedAgents`.

The tmux adapter's inventory reports a failed ps probe (`runtime-indeterminate`) as
`unknown`, never `exited`, so a live agent does not drop out of a readable inventory.

**Inventory cost (PAN-6441).** The tmux adapter's `list()` runs two subprocesses whatever the
session count: one `tmux -u list-panes -a` for every pane, then one
`ps -eo pid=,ppid=,comm=,args=` (`readProcessTreeSnapshot`, no shell) for every process. It walks
each pane's subtree in memory with `evaluateTmuxSessionPanes`, which applies `isAliveOnTmux`'s
rules. Panes are read before the process table, so a pane created mid-sweep never reads as dead.
No tmux server (or no tmux binary) is an empty list; any other `list-panes` failure fails `list()`,
so the inventory is unreadable (`null`), never empty. Both subprocesses are killed after 10 s with
SIGKILL (PAN-6476): a killed `list-panes` fails `list()`, and a killed `ps` reads as no process
table, so every pane is `unknown`, not exited. The dashboard inventory's tmux fallback probe
(`probeTmuxPanes`) bounds its `list-sessions` and `list-panes` the same way and rejects on a kill.
`liveAgentInventory()` shares one read across
concurrent callers and keeps a readable result for 2.5 s (`OVERDECK_INVENTORY_CACHE_MS`; `0` turns
it off). An unreadable result is never kept. The cache lives in the import-free
`src/lib/terminal-backends/inventory-cache.ts`: `createSession`, `killSession`,
`launchAgentPane`, the backend `close` path, and `TmuxBackend.startAgent` and `TmuxBackend.close`
themselves (PAN-6482, for direct backend callers) invalidate it, which also discards a read already
in flight. The cache is per process, so a spawn in another process shows within 2.5 s.
- **Displays and read-only feeds fall back to the `running` rows** (`isListedOrRunning`): the
  Cloister agent-health lists, the memory transcript sources and the boot telemetry count. The
  all-output feed discovers nothing and still captures explicit subscriptions; it reads panes
  through `captureLiveAgentPaneText`. `GET /api/health/agents` combines the inventory with the tmux
  census and answers unavailable when the inventory is unreadable; its snapshots carry
  `hasLivePane`, with `tmuxActive` kept as a deprecated alias.

**Known gaps on Herdr** (readers, not spawners): the pane half of `detectPendingOperatorDecision`
reads the tmux pane, so on Herdr it sees no menu and falls through (the AskUserQuestion transcript
check still runs).

### Conversation liveness (PAN-3921)

A conversation on a Herdr host has no tmux session, so every conversation liveness read goes
through one door, `src/lib/overdeck/conversation-liveness.ts`:

| Function | Herdr | tmux |
| --- | --- | --- |
| `conversationSessionAlive(name)` | `probeHerdrAgentLiveness`: `alive` or `indeterminate` is alive, `exited` is dead, `absent` asks tmux | `has-session` |
| `conversationHarnessAlive(name)` | the same probe; `absent` asks tmux for the session and its harness process, with `has-session` when the session list could not be read | `isHarnessProcessAlive`: `list-panes`, then `ps`; only a clear answer is a death (below) |
| `listLiveConversationSessions()` | `listHerdrAgents` names not `exited`, plus every tmux session; `null` when Herdr does not answer | `list-sessions` |
| `waitForConversationSession(name)` | polls `conversationSessionAlive` | same |

`indeterminate` (the socket did not answer) reads as alive, the rule `isAlive` applies to agents:
a Herdr outage must never end every conversation at once. `absent` falls back to tmux because a
conversation launched before the host moved to Herdr still runs in its tmux session. A caller that
gets `null` from the inventory treats liveness as unknown: the conversation list keeps each row's
stored status, and restart-all refuses rather than restarting nothing.

**A look without an answer is not a death (PAN-8358).** A restart replaces the running session, so
`conversationHarnessAlive` reads a tmux conversation as dead only on a clear answer. These count as a
death:

- `tmux list-panes` says `can't find session`, `no current target` or `no server running on`, or
  `error connecting to … (No such file or directory)`;
- the tmux program is missing (`ENOENT`);
- the pane holds only shells and `sleep`.

Every other failure reads as alive: tmux cannot be started (`EAGAIN`), is killed after 10 s or ends
during the call, lists no pane pid, or `ps` fails or returns an empty table. On a Herdr host, when the
shared session list could not be read, `has-session` asks about the one session. If that fails too,
the session reads as dead: a tmux that never answers (another version after an upgrade) would
otherwise block every Resume.

The lifecycle poller (`pollConversations`) reads `listHerdrAgents` once per tick on a Herdr host,
with a 90 s spawn grace (Herdr's 60 s detection window plus the 30 s tmux grace), and consults the
tmux census only for a conversation Herdr does not hold. When Herdr does not answer it marks
nothing. This loop sees conversation rows only; agent rows (`agent-`, `planning-`, `specialist-`)
are ended and revived by the agent pass, described in the next section. Readiness reads the pane through `readAgentPaneText` (Herdr `pane.read` with
`source: visible`, or tmux `capture-pane`): `recent` is empty while a full-screen TUI (omp, kimi,
muse, the codex TUI) draws on the alternate screen, so the agent TUI waiters read `visible` too. Numbered choice menus (PAN-3113) are parsed from the screen the polled permission read already took, on either backend, and answered through `resolveAgentPaneIo` (Herdr `pane.send_keys`, or tmux `send-keys`) after the signature check (PAN-5681). Agent pane detection (`detectAwaitingInputForAgent`) is backend-aware (PAN-5685): a polled call on a
Herdr host reads `pane.read` (`source: visible`) of an agent the live inventory lists, and never falls
back to tmux, so a legacy tmux agent on a Herdr host is not polled for menus. Uncached reads — the
destructive-recovery guard, the Codex approval answer — go through `resolveAgentPaneIo`, which keeps
the tmux fallback. The command-deck and projects issue trees call detection when the row's backend
pane is live, not only when tmux lists the session.

Four doors press keys through `resolveAgentPaneIo`, with the tmux fallback (PAN-8345): **Stop** of a
Pi or Oh My Pi conversation, the plan answer, the Pi question (Oh My Pi's `ask`), and the dialog for
development channels. Text for a menu goes through its `pasteText`, which pastes in one bracketed
paste and presses no key, because Herdr refuses a message to an agent that is at a menu. The plan
answer picks its row by the label on the screen, never by a digit. Two traps:

- Herdr refuses `C-m` (`invalid_key`). Press `Enter`, which both backends accept.
- `tmux send-keys` into a dead pane (`remain-on-exit`) exits 0, so no error does not prove that
  somebody got the key. Stop asks `conversationHarnessAlive` before it presses `Escape`, and answers
  409 `no-terminal` when nobody is there, or 503 `key-not-sent` when the press throws.

The polled conversation pane reads — the input target, the needs-terminal check and the pane
permission prompt — call `resolveAgentPaneIo` with `legacyTmuxFallback: false` (PAN-5169). On a
Herdr host they read only Herdr and never fall back to tmux: a conversation Herdr does not hold
reads `inputTarget: 'unknown'`, `needsTerminal: false` and no pane permission. On a tmux host
they read tmux as before. Liveness keeps its legacy tmux fallback.

Claude Code readiness (`waitForClaudeReady`) does not count a `❯` while a known blocking startup dialog
title is on screen (today: "Make auto mode your default permission mode?"); if the dialog is
still there at the 30 s deadline, the conversation start fails with a spawn error naming the
dialog instead of sending the first message into it (PAN-4738).

**Resume surface wait (PAN-6224).** Resuming a conversation no longer types its resume notice
into whatever the host backend reads immediately after spawn: `waitForClaudeResumeSurface`
(`src/lib/overdeck/claude-readiness.ts`) polls the pane every 250 ms, for up to 20 s, through
the same host-aware read, for a settled composer (two consecutive reads) or a blocking choice
menu (returned at once, in guard mode, so every menu shape — the resume-summary gate, folder
trust, the account dialog — counts). A blocking menu makes resume delivery return
`skipped-gated`; a surface that never settles in 20 s returns `skipped-unsettled`; either way
nothing is typed and a held kickoff stays held. Harness liveness is probed every 4th read, or
after a failed read; two consecutive `session-gone`/`harness-gone` probes throw
`ClaudeResumeExitError`, which `handleConversationResume` reports as a 500 instead of marking
the row active. After a settled delivery, `confirmClaudeSurvivedResume` polls the same probe
every 500 ms for 2 s and throws the same error if the harness exits right after. On Herdr,
`pasteAndSubmitHerdrPane` also refuses to paste at all when a menu is already on screen before
the write (`menu-before-paste`, mapped to `{ refused: true, reason: 'agent_blocked' }`), so a
steer or supervisor delivery never types into a dialog's focused row either.

An agent resume (`resumeAgent`) uses the same wait before its one look, for a harness that reports
readiness through the Claude `SessionStart` hook (PAN-8357). That hook can fire before Claude Code
draws anything, and Claude Code draws its question how to resume an old, large session after it.
`prepareAutonomousAgentResumePane` takes the wait as `settle`, reads the same pane, and answers only
that question, for the `work`, `review`, `test` and `strike` roles, with **Resume from summary**.
`resumeSummaryChoiceIndex` (`src/lib/pane-choice-menu.ts`) knows the question by its two options,
"Resume from summary", marked as recommended, and "Resume full session", so the other words of the
screen may change. A screen that does not settle in 20 s goes on to the look and the delivery.

That answer runs `/compact`. Claude Code takes no time when it can use its stored summary, and half
a minute or more when it compacts from scratch, for example after the `PreCompact` hook command
changed. A message typed meanwhile is only queued, so no record confirms it and the delivery types
it again or gives up. After the answer the resume therefore waits until the "Compacting
conversation…" line is gone, at most five minutes.

A question that still comes later meets the delivery. `deliverPastResumeQuestion`
(`src/lib/agents/resume-pane-choice.ts`) wraps the delivery call of that one resume: after a Herdr
refusal before typing, or a `MessageDeliveryFailed` of the tmux paste, it looks once, answers the
question once and delivers again. A PTY supervisor error can follow its Enter, so it ends the resume
with no key and no second delivery. A failed resume says what stopped it:
`Could not resume <agent id>: <reason>`, with the title and choices of a menu that Overdeck does not
answer.

The poller's census verdict ("session gone" or "keep-alive corpse") is a candidate, not the
decision (PAN-4739). Before it ends a row it asks `conversationHarnessAlive`, the door the
conversation list's repair uses. When the door reports the harness alive, the row stays
`active` and the poller logs one `WARNING (PAN-4739)` line per episode, naming the session,
the census verdict and the census health (`available`, `stale`, `error`, pane count, up to 20
session names). The warning repeats only after the census and the door have agreed again. This
check runs only for a row about to be ended, so a tick with nothing to end adds no subprocess.
Without it, the poller (reading the census) and the list route (reading `list-sessions`) flapped
a Fly machine's live conversation between `ended` and `active` on every tick. The census
disagreed there because tmux, run without a UTF-8 locale, prints `-F` tabs as `_`; the pane
readers that parse tab-separated records now pass `-u`.

**On a tmux host the door still asks Herdr** when its socket answers, and only a Herdr `alive`
counts there (an unreachable Herdr is the normal state of a tmux host). The poller does the same
with `listHerdrAgents`. Stop, respawn, restart-all and `pan flywheel start --fresh` close a
conversation through `closeConversationPane`, which closes its Herdr pane and its tmux session
whichever backend is selected. Without this, a conversation launched on Herdr would read as dead
after a flip to tmux while `claude` kept running in its pane, and a Resume would start a second
harness on the same transcript.

**Rolling conversations back to tmux.** Close the Herdr conversation panes first, then flip:

1. `herdr --session overdeck agent list` and note the pane id of every `conv-*` agent.
2. `herdr --session overdeck pane close <pane_id>` for each of them.
3. Set `terminal.backend: tmux` in `~/.overdeck/config.yaml` (or revert the release) and run
   `pan reload`.
4. Resume the affected conversations from the dashboard; they relaunch as tmux sessions.

Messages cannot reach a Herdr-hosted Claude Code conversation from a tmux host (it has no PTY
supervisor), which is why step 2 comes before the flip rather than after it.

### Ending conversation and agent rows (PAN-5804)

Every row in the `conversations` table ends when its session ends. Before PAN-5804, agent rows
had no writer that ended them, and a Herdr host's conversation poll could not end anything, so
thousands of rows read `active` for sessions that died weeks ago. Each poll tick now runs three
steps on one liveness view (`src/dashboard/server/services/conversation-liveness-view.ts`).

**A zero-session tmux server is an empty census.** On a running tmux server with no sessions,
`tmux list-panes -a` exits 1 with `no current target`. `listHostTmuxPanes`
(`src/lib/runtime-census.ts`) answers no panes for that error, so the census stays available. A
timeout or a connect failure keeps it unavailable. The view also reports `legacyKnown`: whether
it can vouch for legacy tmux sessions. It can when the census answered, or when tmux is provably
absent: no server on the socket, a missing or refused socket, or no tmux binary on PATH
(`spawn tmux ENOENT`). Any other census failure, such as `Permission denied`, makes a name Herdr
does not list unknown, and an unknown name is never ended.

**Revival needs positive evidence.** The view's `listedAlive(name)` names the backend whose
inventory this tick lists the session alive. The conversation poll flips an `ended` row back to
`active` only when `listedAlive` is not null and the conversation-liveness door agrees. A name the
view cannot vouch for, plus a Herdr probe that timed out, no longer revives a dead row.

**The boot repair runs once per dashboard process** (`conversation-row-repair.ts`), at the first
tick whose backend reads succeed. It ends every unarchived active row, agent or conversation,
whose session or harness is gone in a fresh view, all in one SQLite transaction. It dates
`ended_at` from the transcript's last write (the newest mtime of the transcripts the row's
`sessions.json` names), clamped to `[created_at, now]`. Without a transcript it uses
`max(created_at, last_attached_at)`, never `now`, so the activity feed's 24 h window does not
fill with old rows. It skips rows inside the 90 s spawn grace (agent rows also by their
`state.json` `startedAt`/`lastResumeAt`), rows mid-respawn, rows with an in-flight fork, rows
released to another machine, and Session Vault rows. It also skips `conv-flywheel`: the Flywheel
watchdog reads an `ended_at` before boot as "stopped before the reboot" and refuses to resume, so
the conversation poll ends that row in the same tick with `ended_at = now`. When the view is null
or does not vouch for legacy tmux, the repair ends nothing and the tick ends and revives nothing;
the next tick retries and the poller logs `skipped tick` at most once per 5 minutes with Herdr's
error, when Herdr is the backend that did not answer, and the census error. A Herdr server that
`probeHerdrServer` proves dead counts as an answer for the repair (PAN-7053): its panes died with it,
so after a host reboot the rows end and offer Resume even when Herdr cannot start. The poll itself
never uses that rule: a crashed server is back in seconds, and the restart offer needs the rows. The repair is idempotent, so after the first run a boot finds only the rows the
last shutdown killed.

**The agent pass runs every tick after the repair** (`agent-row-lifecycle.ts`). It ends an active
agent row that the view does not list alive, that is past the spawn grace, and that the liveness
oracle confirms dead: `isConfirmedDead(await isAlive(id))`, so `runtime-indeterminate` never ends
a row. It closes the row's companion terminal first. It revives an `ended` agent row the view
lists alive once `isAlive(id, { backend })` on the listing backend confirms it, so an agent still
running in a Herdr pane after a switch to tmux is confirmed on Herdr. Both halves share a budget
of 50 `isAlive` probes per tick, oldest rows first. Steady-state endings use `ended_at = now`.

**Relaunching revives the row at once.** `reactivateConversationForSpawn` sets `status = 'active'`
and `ended_at = NULL`, and a successful `resumeAgent` calls `markConversationRunning`.

## CPU classes and priority (PAN-4311)

Every agent pane runs inside one cgroup: the Herdr server unit
(`overdeck-herdr.service`) or the tmux server's. Inside a cgroup the kernel
shares CPU per thread, so nothing ordered an operator conversation ahead of a
batch agent or a gauntlet lane. `launchAgentPane` now applies a **CPU class**
to every launch (`src/lib/terminal-backends/cpu-class.ts`):

| Class | Who | argv |
| --- | --- | --- |
| `interactive` | operator conversations (`tokens.role === 'conversation'`) | unchanged (nice 0) |
| `batch` | work, worker, review, test, uat, strike and plan agents | `nice -n <resources.agent_nice> -- …` (default 10) |
| `lane` | gauntlet lane conversations | `nice -n <resources.lane_nice> -- …` (default 15) |

The class defaults from the role token. `spawnConversationSession` derives
`lane` from the conversation row's `laneRole` (read with
`getConversationByTmuxSession`), so a resumed lane keeps its class. win32
launches are never wrapped; macOS has `nice` and gets it.

**Why `nice` works with Herdr detection.** `nice` execs its command, so the
pane's foreground process is still the launcher and then the harness, and
Herdr's agent detection sees the same process it always did. A wrapper that
forks (a shell function, `systemd-run --scope` without exec) would put itself
in the foreground and break detection. Herdr types the argv into the pane
shell unquoted for safe words, so a batch launch reads
`nice -n 10 -- bash /…/launcher.sh`.

**Unit weights.** The dashboard's transient unit (`systemd-run --user`, in
`src/cli/commands/restart.ts`) and the supervisor unit
(`renderSupervisorUnit`, `src/lib/systemd.ts`) set
`CPUWeight=<resources.dashboard_cpu_weight>` (default 1000). A weight on any
unit makes systemd enable the `cpu` controller in `app.slice`, so CPU is then
split between sibling units by weight. The split is work-conserving: an idle
host still gives every unit all the CPU. Verification-worker scopes
(`buildVerificationWorkerLaunch`) run at
`CPUWeight=<resources.verification_cpu_weight>` (default 20); the gates
inside them also run at `nice -n 19`.

**Not used.** `ionice` has no effect on this host class: NVMe devices use the
`none` I/O scheduler. `IOWeight=` needs the `io` controller delegated to the
user manager, which takes a root drop-in on `user@.service`
(`Delegate=cpu memory pids io`); that is an operator choice, not something
Overdeck installs. `renderHerdrUnit` stays unweighted: raising the Herdr
unit's weight would lift every agent with it. Per-agent scopes with their own
weights are a follow-up.

## The prompt guard (FR-17)

`src/lib/terminal-backends/prompt-guard.ts`, run by **both** adapters inside `prompt`, and by
`deliverAgentMessage` before the tmux delivery cascade:

1. **Idempotence.** Every prompt carries a message id. A repeat of the same id for the same target
   within the window (10 minutes, a 64-entry ring per target) returns `{ dropped: true, reason }`.
   The ring is in memory and per process: it de-duplicates inside the long-lived dashboard server,
   which is where the repeated deliveries came from. A retry of a *failed* delivery must use a new
   id — the guard records an id when it admits it.
2. **Authority.** A pane whose tokens say issue X and role `worker` accepts prompts only from the
   pane whose tokens say issue X and role `work`, from the sender whose id equals the pane's
   `parent` token (the agent or conversation that ran `pan worker run`, PAN-3920), or from an
   operator conversation (a `conv-` id with no `issue` token). Anything else gets
   `{ refused: true, reason }`. Other roles keep today's open delivery. On tmux the `parent` token
   comes from `state.json`'s `parentId`.

Sender identity: the Herdr adapter reads the target's tokens from `agent.get`; on tmux the sender is
`OVERDECK_AGENT_ID` and the target's tokens come from the agent's launch metadata
(`getAgentState`), because a tmux pane carries no tokens.

**A message over HTTP speaks for its credential (PAN-6286).** The dashboard process has no
`OVERDECK_AGENT_ID`, so a route that passed no sender would speak as the operator. Every HTTP message
door (`/api/agents/:id/message`, `/tell`, `/send-now`, `/poke`, `/api/conversations/:name/message` and
`/send-now`, and the teammate message route) builds its sender with
`src/dashboard/server/message-caller.ts`:

| Credential | Sender | Answers an open `pan ask` |
| --- | --- | --- |
| none (a trusted local caller), internal token, dashboard session, paired device or phone | the operator | yes |
| `odk_` token with `admin`, operator on a linked machine | the operator | no |
| agent token | that agent, with its issue and role | no |
| conversation or Flywheel token | that conversation (`conv-…`), with its issue if linked | no |
| agent on a linked machine | `machine:<environment>/<agent>` | no |
| scoped token, OAuth client, connector, teammate | `token:`, `oauth:`, `connector:`, `member:` id | no |

An agent or conversation token gets the identity a forwarded `pan tell` has, so both doors give the
same answer. A token whose agent is gone is refused (404 `agent-gone`), never treated as the operator.
`messageAgent` checks a passed sender before it resumes the target or writes mail, and `/send-now`
before it presses a key (`promptAuthorityRefusal`, which records no message id). A refused sender gets
403 `sender-refused`, and the target gets nothing. Overdeck's own deliveries (review feedback, CI
failures, nudges) run in the dashboard process and pass no sender. So do scheduled messages, recurring
schedules and triggers: Overdeck delivers them later, only to a conversation, and they answer no
decision. The route's scope and the isolation fence judge who may queue one; the sender is not stored.

Who sent a message is stored when it is delivered (`message_origins`, PAN-7204): the operator or a
teammate as `typed`, any other sender as `agent` with its name at that moment. A delivery without a
sender is `system`, unless its caller passes on what a person or a review agent wrote
(`src/lib/agents/message-origin.ts`), so it never looks like the operator.

`pan tell` answers an open `pan ask` only from an operator shell or a conversation that holds the
operator credential (the operator's own and the Flywheel's), never from an agent or a lane.

`deliverAgentMessage` returns the drop or refusal in `DeliveryResult.failure` (`refused: …` /
`dropped: …`); a refusal is `ok: false`, so `pan tell` exits non-zero.

## Message delivery routing

`deliverAgentMessage` (`src/lib/agents/delivery.ts`) resolves the host's backend once per process,
then asks it whether the target is a **live Herdr agent** (`findHerdrAgent`, a bounded 2 s probe on
its own real timer, so a wedged socket can never hold up a message; it answers for a pane-bound
agent too, through its `agentId` token).

For a **detected** agent the whole delivery is `backend.prompt`. For a **pane-bound** agent Herdr
cannot prompt the pane at all, so `prompt` answers `unsupported` — before the guard, since the
target's metadata is perfectly well known — and delivery falls through to the harness's own
transport, which is how those harnesses were always reached: app-server socket, ACP socket, PTY
supervisor, Channels, tmux paste buffer (PAN-3879 routes them by harness). A tmux host, or a tmux
session that predates the cut, takes the same cascade. The prompt guard runs in front of every path:
on the fall-through it is `checkPrompt` with the target's launch tokens and the real sender, so an
`unsupported` answer never becomes an ungated delivery.

A THROW from the Herdr prompt stays a Herdr failure (`ok: false, path: 'herdr'`); only a returned
`unsupported` falls through. The two are different facts and must not be folded together.

The dashboard terminal follows the same rule: `/ws/terminal` resolves the session name to a Herdr
terminal id first (`resolveHerdrTerminalId`) and serves that client from `observe` plus a lazily
opened `control`; a null answer means the PTY hub path, exactly as before.
When Herdr gives no answer, the attach target is `backend-down` and the socket closes with `4504`: the
terminal names Herdr and keeps retrying. `4404` (no such session) stays an answer, and ends it with
"This session has ended" (PAN-7053). The RPC
`TerminalService` uses the same bridge, wearing the PTY interface (`HerdrTerminalProcess`). A Herdr
full frame repaints the grid but carries no DEC private modes, and Herdr exposes none. So
`serveHerdrTerminal` prefixes the snapshot with `\x1b[?2004h` (PAN-4557). This is safe because
Herdr's attach input re-wraps a complete bracketed paste to the pane's live mode. Mouse and focus
modes are not forced (drag-select, `5d2dafcf16d`).

Shared Sessions (PAN-4477) reads the same two sources for a viewer's read-only terminal, through
`src/dashboard/server/sharing/terminal-bridge.ts`. On Herdr it opens one `observe` stream per
watching viewer, without dimensions and without the bracketed-paste prefix, because a viewer never
writes. On tmux it consumes the session's PTY hub as a listener (`addHubListener` in `pty-hub.ts`,
`subscribeToTmuxHub` in `pty-hub-attach.ts`); a listener never writes, and a hub the bridge starts
spawns its PTY at the window's client size so the host window keeps its size. See "Read-only
terminal" in [SHARED-SESSIONS.md](SHARED-SESSIONS.md).

A prompt whose `wait` stalls or times out is reported **delivered**, not failed: Herdr writes the
text and Enter before it starts watching for activity, so a stalled wait is no proof the prompt never
landed, and its own guide says never to re-send on one. `agent_blocked` is a refusal, `{ refused: true,
reason: 'agent_blocked' }`: Herdr refuses a blocked agent before writing any input, so the same text
may be sent again. Every other Herdr error stays an error, because the text may have been typed. The kickoff retry's "is the terminal still there"
check is backend-aware for the same reason: without it a Herdr spawn would look like a session that
exited before kickoff.

**The tmux tier on a Herdr host (PAN-7053)** serves only a legacy agent whose tmux session still
exists. Without that session, `failMissingTmuxTargetOnHerdr` (`src/lib/agents/delivery-herdr-host.ts`)
fails the delivery with `MessageDeliveryFailed` and Herdr's own answer: it did not answer, or the
agent is not running and needs a resume. It types nothing into tmux, which may not be installed.

Spawn guards are backend-aware too: "is this agent already running" is `agentPaneExists`, a live
tmux session or a live Herdr agent of that name, and the tmux-only session options
(`destroy-unattached`, `remain-on-exit`) are applied only when the pane really is a tmux session.

### One start per agent at a time (PAN-5243)

`agentPaneExists` cannot see a launch that is still in progress: a Herdr pane takes its agent name
(`agent.rename`) and its `agentId` token only at the end of `startAgent`, after the harness is
detected. Two starts inside that window both passed the guard, and the loser's failure cleanup then
stopped the agent by name and closed the winner's pane. Three rules close this:

- **A shared start claim.** `spawnAgent` takes `<agent dir>/start.claim` (`src/lib/agents/start-claim.ts`)
  before it checks for a pane or writes anything into the agent dir. The file is created with
  O_EXCL and records the claiming pid, the time and a per-attempt token. Every `spawnAgent` call takes it:
  a CLI `pan start`, the dashboard route's `pan start --local` child, and the in-process callers
  (`pan strike`, merge preparation, model handoff). A second start that finds a live
  claim throws `AgentAlreadyRunningError` at once, without waiting. A claim whose pid is dead, or that
  is older than 30 minutes, is reclaimed. The claim is held until the spawn returns, kickoff
  included, so a second start during kickoff still reads "starting" while the first agent's record
  is not yet `running`. The dashboard's in-memory `claimAgentStart` set still answers its own
  concurrent requests with `AGENT_START_IN_FLIGHT`. That claim lasts as long as its request or the
  `pan start` child it spawned, whichever ends later (`AgentStartLease` in
  `routes/agents/spawn-helpers.ts`, PAN-5983). A client that gives up interrupts the request fiber,
  and the lease still releases the claim when the child exits.
- **Cleanup owns only its own pane.** A failed launch stops the agent by name only when this attempt's
  pane already holds the name. When `HerdrBackend.startAgent` fails to rename or stamp its new pane,
  it closes that pane itself, as it already did after a detection timeout. A name collision
  (`agent_name_taken` on Herdr, `duplicate session` on tmux) reaches `spawnAgent` as
  `AgentNameTakenError`, which becomes `AgentAlreadyRunningError`. Nothing is stopped and no spawn
  failure is recorded.
- **"Already running" is a success for `pan start`.** When the claim is held, or the pane's agent
  record is `starting` or `running`, `pan start` reports the live pane, how to message it and how to
  attach, and exits 0. The dashboard's planning auto-handoff and the Flywheel therefore read a lost
  race as "agent is live", never as `spawn-failed`. A leftover pane on a `stopped` record is still
  refused with exit 1.

Resume, restart and crash recovery do not take the claim yet; they keep their own pane checks.

### Submit verification on Claude Code panes (PAN-4492)

For a Herdr-detected agent whose `agent` is `claude` (and any steer), `prompt` does not call
`agent.prompt`: Herdr's own "type the text and press Enter" call types and submits in the same
breath, so a large paste that is still rendering into Claude Code's composer can swallow the Enter,
leaving the message sitting in the input box while delivery still reports it sent. Instead, `prompt`
types the text with `pane.send_text` in bracketed paste, waits until the composer shows it (or a
`[Pasted text #N` placeholder) plus the usual 600 ms–3 s settle, presses Enter with `pane.send_keys`,
then watches the composer for up to 2 s and presses Enter once more only when the payload is still
there, the agent is not `blocked`, and no choice menu or permission prompt is on screen. The routine
lives in `src/lib/terminal-backends/herdr-submit.ts` (`pasteAndSubmitHerdrPane`). Every other
Herdr-detected harness, and any Claude Code prompt that carries `options.wait`, still goes through
`agent.prompt` unchanged.

**Submit confirmation (PAN-7006).** A submit counts as confirmed only on positive evidence: the
composer was seen holding the payload (or Claude Code's `[Pasted text #N` placeholder) and then seen
without it, or Herdr reports the agent `working` when it was not `working` just before the Enter (a
mid-turn agent's status proves nothing). A composer that never showed the payload and reads
empty proves nothing, so that delivery is `unconfirmed`, never `submitted`. The one resubmit is
confirmed the same way. The outcomes and what `prompt` returns for each:

| Outcome | Meaning | `prompt` returns |
| --- | --- | --- |
| `submitted` | Cleared after the first Enter, or the agent started working | delivered |
| `resubmitted` | Cleared, or started working, after the one resubmit | delivered |
| `unconfirmed` | The screen never proved either way; no second Enter is pressed blind | delivered |
| `unsubmitted` | Still in the composer after Enter twice | refused, `message_unsubmitted` |
| `held` | Still in the composer, and a menu or `blocked` agent appeared after Enter | refused, `agent_blocked_after_paste` |
| `blocked` | A menu or `blocked` agent before Enter; nothing pressed | refused, `agent_blocked_after_paste` |
| `menu-before-paste` | A menu before the paste; nothing typed | refused, `agent_blocked` |

The text is never pasted a second time. `textLeftInComposer` (`agent-pane-io.ts`) is true for `message_unsubmitted` and
`agent_blocked_after_paste`, and `refusedBeforeTyping` is false for them. The two redelivery loops
in `src/lib/agents/delivery.ts` (`deliverMessageWithTranscriptConfirmation`,
`deliverInitialPromptWithRetry`) stop on such a failure, so nothing redelivers text that is
already in the composer.
Every outcome logs one line prefixed `[herdr-submit] <pane>: <outcome>` (`console.log` for the two
delivered outcomes, `console.warn` for the rest), so a lost Enter can be traced in `dashboard.log`.

A new conversation's first message also leaves a fact behind. `startConversationRuntime` logs the
delivery result and writes `<agents>/<conv-session>/first-message.json` (`at`, `sessionId`, `ok`,
`path`, `failure`); a failed delivery is not thrown, because the session is alive and one Enter can send
the text. The conversation list and the conversation read derive `firstMessageUnsent` from it
(`src/lib/overdeck/conversation-first-message-delivery.ts`). The flag is true for a live Claude Code
conversation that has no transcript yet, whose Claude session id matches the record's (a `/clear`
successor shares the terminal session but not the id), when the delivery failed or was made at
least 30 s ago (`FIRST_MESSAGE_START_GRACE_MS`). Claude Code writes the transcript when a turn starts, so the
flag clears itself, even when the operator presses Enter by hand. The row then shows the `unsent`
status, "First message not sent: open the terminal", instead of Idle, and
`list_conversations` returns the field.

Message text is sanitized before it reaches a pane on either backend (`sanitizePanePasteText` in
`src/lib/terminal-backends/pane-paste-text.ts`, PAN-6231): `\r\n` and a lone `\r` become `\n`, and
every other control character except tab and newline becomes U+FFFD. The tmux paste (`sendKeys`,
`sendKeysDedup`), `pasteAndSubmitHerdrPane`, `agent.prompt`, the PTY supervisor, the remote tmux
paste and the Pi ask modal's free-text answer all apply it; the Codex notify hook applies the same
rule to queued mail. Single keys (Enter, Escape, the steer chord) use their own key sends.

### Steer submit (`PromptOptions.submit`, PAN-4292)

`prompt()` takes `submit: 'enter' | 'steer'` (default `enter`). `steer` finishes the prompt with
Claude Code's send-now chord, **Ctrl+X Ctrl+S** (`chat:sendNow`), which interrupts the running turn
and sends the message at once. Every spelling of the chord lives in
`src/lib/terminal-backends/steer-keys.ts`:

| Path | Steer submit |
| --- | --- |
| tmux (`sendKeys`) | paste, then `send-keys C-x C-s` (also for the resend chaser) |
| Herdr | Goes through the same paste-verify-submit routine as a plain Claude Code submit (`pasteAndSubmitHerdrPane`, PAN-4492): `pane.send_text` with the text in bracketed-paste markers, a 600 ms–3 s settle (not a fixed 300 ms), then `pane.send_keys ctrl+x ctrl+s`. `agent.prompt` always ends with Enter, so a steer bypasses it; a `blocked` agent is refused before anything is typed. If the chord doesn't clear the composer within 2 s, it resubmits once with `ctrl+x ctrl+s` — never Enter. |
| PTY supervisor | writes `\x18\x13` instead of `\r` and answers `{"ok":true,"submit":"steer"}` |

On tmux, the paste and every submit or raw key go to `=<session>:`, so a session that is gone fails
with `TmuxError` instead of matching another name by prefix.

`AgentPaneIo.pressSendNow()` / `pressSendNowChord(agentId)` (`agent-pane-io.ts`, PAN-5353) presses
the chord with no text — tmux one `send-keys C-x C-s`, Herdr one `pane.send_keys ctrl+x ctrl+s` —
for the dashboard's Send now action (`POST /api/conversations/:name/send-now`,
`POST /api/agents/:id/send-now`).

Claude Code also binds Ctrl+Enter to send-now, but no multiplexer carries it. A byte probe showed
that tmux `send-keys C-Enter` emits no bytes, and Herdr `send-keys ctrl+enter` emits `\r` (a plain
submit). So Overdeck never sends Ctrl+Enter. Claude Code runs its tty in raw mode, so the `0x13`
(XOFF) byte reaches it. The app-server, ACP/Prime host and Channels tiers cannot carry a steer, so
they answer `steer-unsupported: <tier>` instead of delivering a plain submit. A keyed (`dedupKey`)
steer is rejected.

## Reaching an agent from a shell (PAN-3928)

| Backend | Command |
| --- | --- |
| Herdr | `herdr --session <instance> terminal attach <terminal-id>` (agents launched before PAN-3928: `herdr --session <instance> agent attach <agent-id>`) |
| tmux | `tmux -L <instance> attach -t <agent-id>` |

`pan start` (including its already-running exit), `pan strike` and `pan recover` print these as the
`Backend:` / `Attach:` lines of their `Commands:` block (`src/lib/terminal-backends/attach-hint.ts`).
The backend is the one the agent state recorded at launch (`backend`, `paneId`, `terminalId`, stamped
by `spawn.ts` and by recovery's relaunch); a state with no `backend` falls back to the host selection
(`hostTerminalBackendName`). The Herdr form uses the terminal id because `agent attach` resolves
only detected agents: a pane-bound harness (codex, ACP, kimi) has no Herdr agent record.
`--session` is required on every Herdr command, since Herdr's own default session is `default`.

## Ad-hoc terminals

The terminal drawer's ad-hoc shells (started from the Home composer, a deck
Launcher, or the drawer's own "+") always run over tmux, whatever the host
terminal backend is (Herdr or tmux) — they are plain shells, not agent panes,
so they never route through the host backend's agent/session model.
`POST /api/terminals` creates one: `{ cwd?, command? }`. With no `cwd` it
starts in `getDefaultCwd()` (`~/Projects` if it exists, else the home
directory); an optional single-line `command` (at most 2000 characters) is
typed into the fresh shell with `send-keys -l` then Enter once the session
exists, and the response reports whether that send succeeded
(`commandSent`). Because ad-hoc terminals stay on tmux regardless of the
`terminal.backend` setting, tmux remains a soft dependency under Herdr even
when you never launch an agent pane directly through it — only skip it
entirely if you never open a plain terminal either. Moving the drawer onto
the host terminal backend is tracked as a separate issue.

## Companion terminals (PAN-3974)

A **companion terminal** is a second terminal session next to a conversation's own (owner)
session, running a harness's native client attached to the owner's live runtime and exact
session. It exists only so the operator can use the native CLI from the conversation TERMINAL
view; dashboard delivery never goes through it (the composer keeps the ACP socket, app-server
socket, and so on). Adapters: OpenCode `opencode attach` (PAN-3974) and Codex
`codex resume --remote` (PAN-3835).

| Piece | Where |
| --- | --- |
| Shared vocabulary (`CompanionTerminalKind`, `CompanionTerminalState`, `companionTerminalKindFor`, body whitelists) | `packages/contracts/src/companion-terminal.ts` |
| Lifecycle (open / close / owner teardown, per-owner lock, generation checks) | `src/lib/overdeck/companion-terminal/lifecycle.ts` |
| Host port + tmux implementation (async `tmuxExecAsync` / `createSession`, no keystrokes) | `src/lib/overdeck/companion-terminal/host.ts` |
| Herdr host implementation | `src/lib/overdeck/companion-terminal/herdr-host.ts` |
| Host selection by terminal backend | `src/lib/overdeck/companion-terminal/select-host.ts` |
| OpenCode adapter | `src/lib/overdeck/companion-terminal/opencode-adapter.ts` |
| Codex adapter; host native endpoint and `prepare-terminal` | `src/lib/overdeck/companion-terminal/codex-adapter.ts`; `src/lib/codex/app-server-host.ts`, `app-server-transport.ts`, `native-endpoint.ts` |
| Wiring + `closeCompanionTerminalForOwner` | `src/lib/overdeck/companion-terminal/index.ts` |
| Routes | `src/dashboard/server/routes/conversation-companion-terminal.ts` |
| UI | `src/dashboard/frontend/src/components/chat/ConversationTerminalView.tsx` |

**Session.** One companion per owner, named `companion-<ownerSession>`. The companion terminal
works on both terminal backends (PAN-5122); the host is chosen per call from
`hostTerminalBackendName()` (`select-host.ts`). On a tmux host it is the tmux session
`companion-<ownerSession>` on the managed tmux socket; the prefix is ignored by the backend
inventory, `isAgentSessionName`, and every reaper, and the pane runs `exec <absolute binary> …`,
so the session ends when the native client exits. On a Herdr host it is a pane in its own tab of
the `conversations` workspace (`herdr-host.ts`), stamped only with the `companion` and
`companionGeneration` tokens and **no** agent tokens (`agentId`, `role`, `issue`, `harness`,
`model`), so it never appears in `listHerdrAgents()` or Herdr `list()`; its text is
`<quoted argv> ; exit` (never `exec`, so `paneProcessLiveness` reads it as running while the
client runs, and the pane closes itself when `exit` runs). The dashboard streams it through the
ordinary `/ws/terminal?session=` path — on Herdr, `resolveHerdrTerminalId` resolves it by the
`companion` token when no agent answers to the name — and a browser disconnect only drops the PTY
client, so the companion survives.

**Generation.** `sha256(ownerSession, owner stamp, adapter fingerprint)`, 24 hex. The owner stamp
is tmux `#{session_created}` on a tmux host and `herdr:<paneId>` on a Herdr host (Herdr pane ids
are never reused, so a respawned owner always gets a new stamp). The OpenCode fingerprint is
`<port>:<sessionId>`, so any owner respawn (new session, new port) changes it. On tmux the
generation is stamped on the companion at creation as the session env var
`OVERDECK_COMPANION_GENERATION` (`new-session -e`, atomic) and read back with `show-environment`;
on Herdr it is stamped as the `companionGeneration` pane token (also exported into the pane's env
as `OVERDECK_COMPANION_GENERATION`) and read back from that token. Either way the terminal session
itself is the authority and nothing else is stored. Rules:

- Every operation on one owner runs through a per-owner promise lock, so concurrent opens create
  one companion.
- Open reuses a companion only when its stamp equals the current generation; any other session
  under that name is killed and replaced. When unsure, kill and recreate: the companion holds no
  state, the harness session does.
- After creating, open resolves the generation again. If the owner changed meanwhile, it kills the
  companion it created (only if the stamp is still its own) and answers `owner-changed` (409).
- Close must carry the generation the browser was given; a mismatch answers `stale-generation`
  (409) and kills nothing.
- An owner whose session or pane is gone makes open reap any companion (`owner-not-running`). On a
  Herdr host, an owner probe that is `exited` means not running, `absent` falls back to the tmux
  host's stamp (an owner still running in tmux from before the host moved to Herdr), and Herdr not
  answering (`indeterminate`) fails the open with an error instead of reaping anything.

**Owner teardown.** `closeCompanionTerminalForOwner(ownerSession)` never throws and is called from
`stopConversationRuntime` (stop, delete, archive, resume/restart failure, flywheel archive; after
the shared-session early return, so a runtime another conversation still owns keeps its companion),
from `spawnConversationSession` right before it kills the owner
session (every resume and restart-all), and for owners that exited on their own from both the
conversation lifecycle poll and the PTY supervisor's `exited` event (`agent-projection.ts`). Those
two close the companion before marking the row ended, because later writers skip ended rows.

**OpenCode adapter.** Reads `~/.overdeck/agents/<ownerSession>/opencode-port` and `acp-session-id`
(PAN-3937), the cwd from the conversation record, and the binary from `resolveHarnessBinary`, then
asks `GET http://127.0.0.1:<port>/session/<id>` (2 s timeout) before handing out
`opencode attach http://127.0.0.1:<port> --session <id> --dir <cwd>`. Attach only; never `--fork`,
`--continue`, `serve`, or a second `acp`. The probe and the client authenticate with the password the
ACP host recorded in `~/.overdeck/agent-tokens/opencode-server/<ownerSession>` (PAN-6256): the pane runs
a small `/bin/sh -c` wrapper that reads that file into the client's environment, because the tmux host
passes pane environment as arguments. With no file (a host launched before PAN-6256) both go without.

| owner session | `opencode-port` | `acp-session-id` | `GET /session/<id>` | result |
| --- | --- | --- | --- | --- |
| gone | – | – | – | `owner-not-running` |
| alive | any | missing | – | `owner-starting` |
| alive | missing, `opencode-version` present | present | – | `cli-cannot-attach`: OpenCode 2.x has no `attach` and keeps its server private (PAN-7028) |
| alive | missing | present | – | `restart-required` (pre-PAN-3937 host) |
| alive | malformed | or malformed | – | `restart-required` |
| alive | present | present | 401, or a malformed password file | `restart-required` |
| alive | present | present | error / other non-2xx | `owner-starting` |
| alive | present | present | 404 | `session-missing` |
| alive | present | present | 2xx | attach |

**Routes.** `POST /api/conversations/:name/companion-terminal/open` (body `{}`) and
`…/close` (body `{ generation }`), both behind `rejectUnsafeDashboardMutationRequest`. Any other
body key or any query parameter is a 400: the browser can never name a URL, command, session id,
cwd, binary, or terminal target. Responses are `CompanionTerminalState` bodies; `unsupported` is
400, `owner-changed` / `stale-generation` are 409, everything else 200.

**Codex adapter (PAN-3835).** Kind `codex-resume-remote`, for every `harness: codex` conversation.
The conversation's app-server host runs with `--native-endpoint`: `codex app-server --listen
unix://~/.overdeck/agents/<ownerSession>/codex-native/app.sock`, with the host itself as the
first WebSocket client, and the URL recorded in `codex-native-endpoint`. The adapter's health
check is the host's token-authenticated `prepare-terminal` op over
`~/.overdeck/sockets/appserver-<ownerSession>.sock` (async client
`src/lib/codex/app-server-client.ts`, 25 s bound). The op never creates a thread or starts a turn.
It strictly resumes a saved thread the host has not loaded yet and answers only once the pinned
thread's rollout exists. The adapter then hands out
`codex resume -c check_for_update_on_startup=false --remote <endpoint> <threadId>`, with
`CODEX_HOME` set to the conversation's `codex-home-v2` through the new optional `env` field on the
target and `CompanionCreateSpec`. The generation stamp and `TERM` always override that env. The
endpoint must equal the socket Overdeck derives for that owner and the recorded file. The
fingerprint is `<host generation>:<threadId>:<navigationEpoch>`, so a host restart or a TUI that
navigated away (`/new`, `/resume`, `/fork`) gets a fresh companion on the conversation's thread at
the next open. The remote TUI keeps retrying when its app-server dies instead of exiting. The
owner-teardown hooks above reap it when the owner stops; when the app-server dies but the host's
pane (and so the owner session) stays alive, the host itself removes `codex-native-endpoint` and
calls `closeCompanionTerminalForOwner`. The host kills its app-server on every exit path, and the
manager reaps an app-server orphaned by a SIGKILLed host (recorded in `codex-native/app.pid`,
matched by `/proc/<pid>/cmdline`) before reusing the socket.

| owner session | host answer | result |
| --- | --- | --- |
| gone | – | `owner-not-running` |
| alive | no token, `codex.transport: tui` | `unsupported` (the owner pane is the native TUI) |
| alive | unreachable / timeout | `owner-starting` |
| alive | `400 unsupported app-server op` (pre-PAN-3835 host) | `restart-required` |
| alive | `422 native-unavailable`: `not-requested` / `connect-failed` | `restart-required` |
| alive | `422 native-unavailable`: `cli-unsupported` (below 0.153.4) | `cli-unsupported` |
| alive | `422 native-unavailable`: `socket-path-too-long` | `unsupported` |
| alive | `409 no-thread` (no thread, or no saved turn yet) | `session-not-started` |
| alive | `409 resume-failed` | `session-missing` |
| alive | `200`, endpoint not this owner's socket or not the recorded one | `restart-required` |
| alive | `200` | attach |

**Adding a harness.** Add a kind to `CompanionTerminalKind`, map it in
`companionTerminalKindFor`, write an adapter whose `resolveTarget` returns argv, cwd, optional env,
and a fingerprint from server-side records, and register it in `defaultAdapters()` in `index.ts`.
The lifecycle, routes, and UI need no change.

## Herdr wire facts (v0.9.1, protocol 22)

Verified live on 2026-09-18 against the running `overdeck` session.

- **One request per connection.** Connect, write one `{"id","method","params"}` line, read one
  `{"id","result"}` or `{"id","error"}` line — the server then closes. Pipelining a second request
  is answered with a reset. `herdr-api.ts` therefore opens a connection per call.
- A request the server cannot parse is answered with an **empty id**: `{"id":"","error":{…}}`.
- `events.subscribe` is the exception: the connection stays open, the first line is
  `{"result":{"type":"subscription_started"}}`, and every later line is `{"event":"<kind>","data":{…}}`.
- A disconnect after a **mutating** request was written but before a response is **ambiguous**:
  the error carries `ambiguous: true` and is never retried. Inspect live state instead.
- Terminal streams are NDJSON `terminal.frame` records
  (`{bytes: base64, encoding:"ansi", full, width, height, seq}`) ending in `terminal.closed`;
  `control` takes `{"type":"terminal.input","text":…}` and `{"type":"terminal.resize","cols","rows"}`
  on stdin. An EOF without a close record synthesizes an `exit` frame so no viewer hangs.
  `bytes` is base64 of UTF-8 terminal output (`encoding: "ansi"` names escape sequences, not a
  charset). `herdr-stream.ts` decodes it with one streaming `StringDecoder` (from Node's
  `string_decoder`) per stream, so a character split across two frames decodes whole; a `full`
  frame starts a fresh decoder, and an incremental frame that decodes to nothing emits no output
  frame. Invalid bytes become U+FFFD. Decoding as Latin-1 (`'binary'`) was the PAN-4310 mojibake
  bug. (`TextDecoder` was tried first but `tsconfig.evals.json` restricts `types` to `["node"]`,
  which does not expose it as a type; `StringDecoder` has the same streaming-buffer semantics.)
- A stream that cannot spawn `herdr` (`ENOENT`) ends before its first frame, which the dashboard
  reads as a refused `control` attach and serves read-only; the `observe` fallback then fails too
  and the viewer loops on "Connection lost". `startStream` prevents this by spawning with
  `herdrSearchDirs()` as `PATH` (PAN-4630).
- **Only a `control` attach sets the PTY size** (PAN-4582). `observe --cols/--rows` never resizes
  anything — an observe stream stays at the size it opened with for its whole life, even across a
  later resize. A `control` attach's `--cols`/`--rows`, or a `terminal.resize` command on its
  stdin, resizes the PTY; control frames follow it. Herdr allows one controller per terminal: a
  second `control` attach is refused on stderr with `already has an attached client` and exits 0.
  A brand-new PTY copies the size of the session's FOCUSED pane (any workspace, not the new pane's
  own tab), and the headless server never pushes a pane's own layout rect to its PTY — a launch has
  to size it explicitly.
- Lifecycle events arrive as `pane_updated` records carrying the pane's `agent_status`: the
  `pane.agent_status_changed` subscription is per-pane (it requires a `pane_id`), so the
  workspace-wide stream reports state transitions through `pane_updated`. Verified live —
  `unknown → idle` arrived that way when a harness finished starting.
- `probe()` compares the live `ping` protocol against the committed fixture
  (`src/lib/terminal-backends/__fixtures__/herdr-v0.9.1/schema.json`, protocol 22, schema_version 1).
  A mismatch is a typed error — never a reason to stop or update a server.
- **Request text must be well-formed UTF-16.** A lone surrogate in a request string (e.g. a
  truncated review summary that split an emoji) makes `JSON.stringify` emit an unpaired
  `\udXXX` escape, and Herdr's `serde_json` rejects the whole request with
  `invalid_request: … unexpected end of hex escape` (PAN-4506) — the kickoff never lands.
  `herdr-api.ts` replaces every lone surrogate with U+FFFD (`src/lib/well-formed-text.ts`,
  `toWellFormedText`) before writing `call` and `stream` requests to the wire.
- **`call()` returns `result` unchanged, so readers must use the per-method key.** `pane.read`
  answers `{"type":"pane_read","read":{…,"text":…}}`, so the text is `result.read.text`. Every
  reader goes through `herdrPaneReadText` (`src/lib/terminal-backends/herdr-pane-read.ts`), which
  also accepts a legacy `{text}` and returns `''` with one warning for anything else. Until
  PAN-5232, three readers took `result.text` and every Herdr pane read was empty.

  Audit of every `api.call` in `herdr*.ts`, `herdr-residue-reaper.ts`, `herdr-host.ts` and
  `agent-pane-io.ts` (verified live and against the schema fixture, 2026-11-14):

  | Method | Key the code reads | Schema variant (`result.type`) → key | Verified |
  |--------|--------------------|----------------------|----------|
  | `pane.read` | `result.read.text` (via `herdrPaneReadText`) | `pane_read` → `read.text` | live + schema |
  | `agent.get` | `agent` | `agent_info` → `agent` | live + schema |
  | `agent.list` | `agents` | `agent_list` → `agents` | live + schema |
  | `agent.wait` | `agent` | `agent_info` → `agent` | live + schema |
  | `agent.prompt` | `agent` | `agent_prompted` → `agent` | schema only (mutating) |
  | `pane.get` | `pane` | `pane_info` → `pane` | live + schema |
  | `pane.process_info` | `process_info.{shell_pid,foreground_processes}` | `pane_process_info` → `process_info` | live + schema |
  | `pane.layout` | `layout.panes` | `pane_layout` → `layout.panes` | live + schema |
  | `session.snapshot` | `snapshot.panes` | `session_snapshot` → `snapshot.panes` | live + schema |
  | `workspace.list` | `workspaces` | `workspace_list` → `workspaces` | live + schema |
  | `workspace.create` | `workspace` | `workspace_created` → `workspace` | schema only (mutating) |
  | `tab.create` | `root_pane` | `tab_created` → `root_pane` | schema only (mutating) |
  | `ping` | `version`, `protocol` | `pong` → `version`, `protocol` | live + schema |
  | `pane.send_*`, `pane.close`, `pane.report_metadata`, `agent.rename`, `workspace.report_metadata`, `workspace.close` | result not read | — | — |

### Why `startAgent` does not call `agent.start`

`agent.start {kind}` builds the command line itself from Herdr's agent manifest, so it cannot run
Overdeck's generated launcher script — the script that carries the provider exports, the
system-prompt files, the session id, and every harness-specific launch field. The adapter therefore
opens a tab with the launch env (`openAgentTab`, PAN-4582), sizes its PTY to the tab's layout rect,
runs the launcher with `pane.send_input` (text plus Enter in one ordered submission), waits for
Herdr's own agent detection, and binds the Overdeck agent id as the live agent name with
`agent.rename`. Herdr then treats the pane as a first-class agent: `agent.prompt`,
`agent.wait` and the `idle|working|blocked|done` states all work, and both backends run the identical
launcher. This deviates from the PRD sketch for W8 step 2 on purpose.

### The PTY supervisor is tmux-only (PAN-3917 W12)

**Herdr's agent detector reads the pane's foreground process.** The PTY supervisor
(`node dist/pty-supervisor.js claude …`) allocates a *second* pseudo-terminal for the harness with
node-pty, so the pane's own foreground process stays `node`, and Herdr never sees `claude` — the
60 s detection wait then times out and `startAgent` closes the pane. That is exactly how
`pan start PAN-3705` failed on 2026-09-19.

So `decideSupervisorForWorkAgent` refuses the supervisor whenever the selected backend is Herdr
(`supervisor:ineligible:herdr-backend`) and the generated launcher execs the harness directly. Both
the fresh-launch and the relaunch/resume paths re-derive the backend, so a resume cannot re-wrap a
Herdr agent. Herdr needs nothing the supervisor provided: `agent.prompt` delivers (`delivery.ts`
routes the whole delivery through the backend, with no socket to find), `agent.get`/`agent.list`
answer liveness, and `terminal.session.observe|control` serves the terminal.

`isAlive` (`src/lib/agents/liveness.ts`) is backend-aware for the same reason: a Herdr agent has no
tmux session, so the tmux three-check probe would answer `no-session` for every healthy agent and
the remediators would reap the fleet. On Herdr the oracle is `probeHerdrAgentLiveness`, which keeps
"the server says there is no such agent" (`no-session`, a confirmed death) apart from "the socket
did not answer" (`runtime-indeterminate`, never a death). `isAliveOnTmux` is exported so the tmux
adapter's own inventory keeps probing tmux on either host.

There is no synchronous liveness door (PAN-3926). Herdr answers over an async socket, so a sync
probe could only ask tmux, and it read every live Herdr agent as `no-session`. The lifecycle
classifier (`getWorkAgentLifecycleState`, and the `assertCanStartFresh` / `assertCanResumeSession`
guards behind `pan start`, `pan resume`, `pan unpause`, `pan reset-session` and the merge-strike
route) and the parked sweeper (`parked/resolver.ts`) all await `isAlive`. The swarm counters in
`cloister/concurrency.ts` (per-issue slot capacity, the emergency brake) read `listLiveAgentIds()`
the same way `countRunningAgents` does. An unreadable inventory (`null`) fails open and every
`running` row counts. The brake stops agents through the async `stopAgent`, so on Herdr it closes
the pane.

The muse and kimi-code runtime adapters decide the supervisor with `runtimeUsesSupervisor` (#3936)
and conversations with `conversationUsesSupervisor` (PAN-3921), the same rule: those harnesses are
launched pane-bound, so nothing waits for a detection the supervisor's second pty would have hidden,
and their delivery already goes through the supervisor socket, so they keep it. Only `claude-code` needs the supervisor
refused on Herdr: `decideSupervisorForWorkAgent` does that for work agents, `conversationUsesSupervisor` for conversations.

A detection failure now carries the pane's foreground process and its last 20 lines of output, so
the next one names its own cause. (A full-screen harness renders on the alternate screen, where
`pane.read` returns nothing — the output is there for the launcher-died-early case.)

## Live verification record (AC-8)

Host: herdr 0.9.1, server protocol 22, socket `~/.config/herdr/sessions/overdeck/herdr.sock` (the
default home owns the `overdeck` instance).
Date: 2026-09-18. Throwaway workspace `pan-3917-verify`, closed at the end. JSON trimmed.

**Probe**

```json
→ {"id":"1","method":"ping","params":{}}
← {"id":"1","result":{"type":"pong","version":"0.9.1","protocol":22,
     "capabilities":{"live_handoff":true,"detached_server_daemon":true,
     "endpoint_protocol_generation":1,"surface_interest":true,"health_check":true}}}
```

**Workspace for the issue** (`workspaceFor`)

```json
→ {"method":"workspace.create","params":{"cwd":"…/verify","label":"pan-3917-verify","focus":false}}
← {"result":{"type":"workspace_created","workspace":{"workspace_id":"w1","label":"pan-3917-verify"},
     "tab":{"tab_id":"w1:t1"},"root_pane":{"pane_id":"w1:p1","terminal_id":"term_65bc93a0c4ef81"}}}
→ {"method":"workspace.report_metadata","params":{"workspace_id":"w1","source":"overdeck","tokens":{"issue":"PAN-3917"}}}
← {"result":{"type":"ok"}}
```

**Plain shell pane** — the root pane, driven through `control`:

```
$ printf '%s\n' '{"type":"terminal.resize","cols":100,"rows":30}' \
    '{"type":"terminal.input","text":"echo herdr-control-ok\r"}' \
  | herdr --session overdeck terminal session control term_65bc93a0c4ef81
{"type":"terminal.frame","full":true,"width":100,"height":30,"seq":1,"bytes":"…"}
{"type":"terminal.frame","full":false,"width":100,"height":30,"seq":2,"bytes":"…"}
{"type":"terminal.closed"}
$ herdr --session overdeck pane read w1:p1 …
eltmon@…:…/verify$ echo herdr-control-ok
herdr-control-ok
```

**Start an agent** (`startAgent`) — a real `claude` harness launched through a launcher script,
exactly as `spawn.ts` does it:

```json
→ {"method":"pane.split","params":{"workspace_id":"w1","direction":"right","target_pane_id":"w1:p1",
     "cwd":"…/verify","focus":false,"env":{"OVERDECK_AGENT_ID":"agent-pan-3917-verify","OVERDECK_ISSUE_ID":"PAN-3917"}}}
← {"result":{"type":"pane_info","pane":{"pane_id":"w1:p2","terminal_id":"term_65bc93acb59ea2"}}}
→ {"method":"pane.send_input","params":{"pane_id":"w1:p2","text":"bash …/verify/launcher.sh","keys":["enter"]}}
← {"result":{"type":"ok"}}
… ~9s later, on the events subscription:
← {"event":"pane_agent_detected","data":{"agent":"claude","pane_id":"w1:p2","workspace_id":"w1"}}
→ {"method":"agent.rename","params":{"target":"w1:p2","name":"agent-pan-3917-verify"}}
← {"result":{"type":"agent_info","agent":{"name":"agent-pan-3917-verify","agent":"claude","agent_status":"idle"}}}
→ {"method":"pane.report_metadata","params":{"pane_id":"w1:p2","source":"overdeck",
     "tokens":{"issue":"PAN-3917","role":"work","harness":"claude-code","model":"claude-opus-5"}}}
← {"result":{"type":"ok"}}
```

**Prompt and wait to idle** (`prompt` with `wait`) — 3.3 s, settled `idle`, and the harness renamed
its own terminal title from the answer:

```json
→ {"method":"agent.prompt","params":{"target":"agent-pan-3917-verify",
     "text":"Reply with exactly: PAN-3917 W8 VERIFIED","wait":{"timeout_ms":180000}}}
← {"result":{"type":"agent_prompted","agent":{"agent_status":"idle","state_change_seq":3,
     "terminal_title_stripped":"PAN-3917 W8 verified"}}}
```

A prompt sent while the harness was still painting its first screen returned
`{"error":{"code":"agent_prompt_stalled","message":"agent prompt produced no observed working or
blocked state within 5000 ms; current status is idle"}}` — the adapter surfaces that as a typed
error; the text was never re-sent.

**Blocked on an interactive prompt** — `/effort` opens Claude Code's picker:

```json
→ {"method":"agent.get","params":{"target":"agent-pan-3917-verify"}}
← {"result":{"type":"agent_info","agent":{"agent_status":"blocked"}}}
→ {"method":"agent.prompt","params":{"target":"agent-pan-3917-verify","text":"hello"}}
← {"error":{"code":"agent_blocked","message":"agent agent-pan-3917-verify is blocked and requires interactive input"}}
→ {"method":"agent.wait","params":{"target":"agent-pan-3917-verify","until":["blocked"],"timeout_ms":10000}}
← {"result":{"type":"agent_info","agent":{"agent_status":"blocked"}}}
→ {"method":"agent.send_keys","params":{"target":"agent-pan-3917-verify","keys":["esc"]}}   → back to "idle"
```

Herdr refuses to type into a blocked agent before writing any input — the behavior FR-17 wants from
the backend, underneath Overdeck's own guard.

**Observe streaming** — first frame full (a snapshot), then incrementals while the agent answered a
prompt:

```
$ herdr --session overdeck terminal session observe term_65bc93acb59ea2
{"type":"terminal.frame","encoding":"ansi","full":true,"width":100,"height":30,"seq":1,"bytes":"G1s/MjAyNmgb…"}
… 27 further frames with "full":false during one prompt …
```

The full frame's bytes hold no `?2004h`/mouse modes (see the paragraph above); the dashboard
client prefixes the snapshot it builds from that frame with `\x1b[?2004h` itself.

**Inventory and events** (`list`, `events`)

```json
→ {"method":"agent.list","params":{}}
← {"result":{"type":"agent_list","agents":[{"name":"agent-pan-3917-verify","pane_id":"w1:p2",
     "terminal_id":"term_65bc93acb59ea2","agent_status":"idle",
     "tokens":{"issue":"PAN-3917","role":"work","harness":"claude-code","model":"claude-opus-5"}}]}}
→ {"method":"session.snapshot","params":{}}   ← 2 panes, workspace w1 with tokens {"issue":"PAN-3917"}
subscription frames seen: workspace_created, pane_created (×2), pane_agent_detected, workspace_closed
```

**Teardown**

```json
→ {"method":"workspace.close","params":{"workspace_id":"w1"}}   ← {"result":{"type":"ok"}}
→ {"method":"workspace.list","params":{}}                       ← {"workspaces":[]}
```

**Not exercised.** *Resume after a server restart*: protocol 22 exposes no agent-resume method and
this verification was barred from stopping or restarting the live server, so `resume` returns
`unsupported` with that reason on both adapters; Overdeck resumes by relaunching the harness with
its own resume flag, which is `startAgent` again.

## Live verification record — supervisor vs direct exec (PAN-3917 W12)

Host: herdr 0.9.1, server protocol 22, socket `~/.config/herdr/sessions/overdeck/herdr.sock`.
Date: 2026-09-19. Throwaway workspace `fix11-verify` (`wF`), closed at the end. Both runs used the
*same* on-disk launcher from the failed `pan start PAN-3705`, copied to a scratch path with a fresh
session id and a throwaway agent id; the only difference was the exec line.

**Run A — `exec node …/pty-supervisor.js claude …` (as shipped)**

```
pane.get wF:p2 polled every 7s for 56s:
  agent = None   agent_status = unknown   terminal_title = '✳ agent-fix11-sup'   (unchanged, all 8 polls)
pane.process_info wF:p2:
  foreground_processes[0].name    = "node"
  foreground_processes[0].cmdline = "node /home/eltmon/.overdeck/deployments/dashboard/
      .pan-reload-generation-b/dist/pty-supervisor.js claude --permission-mode bypassPermissions
      --effort high --model claude-sonnet-5 --name agent-fix11-sup --session-id … "
agent.list: the pane is absent — 3 pre-existing agents only.
```

**Run B — `exec claude …` (supervisor removed, nothing else changed)**

```
pane.get wF:p3 polled every 2.5s:
  t=2s  agent = claude   → DETECTED
  t=10s agent = claude   agent_status = idle   terminal_title = '✳ agent-fix11-dir'
pane.process_info wF:p3:
  foreground_processes[0].name = "claude"
agent.rename wF:p3 agent-fix11-dir → {"type":"agent_info","agent":{"name":"agent-fix11-dir",
  "agent":"claude","agent_status":"idle"}}
agent.list: the pane is listed as a first-class agent.
```

**What this settles.** The terminal title was correct in *both* runs, so Herdr does not detect on the
title and stamping a pane title would not have helped. Detection follows the pane's foreground
process, which the supervisor's node-pty replaces with `node`. Every agent Herdr had already
detected on the live session (`flywheel-orchestrator`, `agent-pan-2468-knowledge`,
`sequencer-runner`, the legacy id of what is now `sequencer-<projectKey>`) also runs `claude`
directly — none is supervisor-wrapped.

Teardown: `workspace.close wF` → `{"result":{"type":"ok"}}`; no `fix11-*` processes survived.

## Live verification record — pane-bound codex launch (PAN-3917 W12)

Host: herdr 0.9.1, session `overdeck`, 2026-09-19. The subject is the launcher of the agent that
failed the day before, run unchanged: `bash ~/.overdeck/agents/agent-pan-3705-review/launcher.sh`
(codex app-server host, gpt-5.6-sol) in `workspaces/feature-pan-3705`, through
`startAgent` with `detection: 'not-required'`, in a throwaway workspace.

```
workspace.create → wH            (label fix14-throwaway)
startAgent       → {"paneId":"wH:p2","terminalId":"term_65bd520ce2a45148",
                    "agentName":"agent-pan-3705-review"}   — returned at once, no detection wait

herdr --session overdeck pane get wH:p2:
  agent_status  = "unknown"        (Herdr detects nothing: the foreground process is the host)
  title         = "agent-pan-3705-review"
  display_agent = "codex"
  tokens        = {agentId: agent-pan-3705-review, issue: PAN-3705, role: review,
                   harness: codex, model: gpt-5.6-sol}

~/.overdeck/agents/agent-pan-3705-review/appserver-events.jsonl: 259 → 518 bytes
  (new remoteControl/status/changed record at 12:26:37Z — the host connected)
~/.overdeck/sockets/appserver-agent-pan-3705-review.sock: created
process: node …/dist/codex-app-server-host.js --effort high --model gpt-5.6-sol

probeHerdrAgentLiveness → {"kind":"alive","paneId":"wH:p2","state":"unknown"}
listHerdrAgents         → the agent is listed: agentId agent-pan-3705-review, paneBound true
HerdrBackend.prompt     → {"unsupported":true,"reason":"herdr has no detected agent in pane wH:p2
                           (codex runs through a host process); deliver through the harness
                           transport instead"}
```

Teardown: `pane.close wH:p2` + `workspace.close wH` → `{ok:true}` twice; the workspace is gone from
`workspace list` and no `gpt-5.6-sol` app-server host process survived.

**What this settles.** A codex (and by the same mechanism ACP, kimi-code, ohmypi/muse) agent now
starts on Herdr: the pane stays open, carries its identity, runs its real transport, and reads as a
live agent everywhere Overdeck asks. The kickoff prompt is unaffected by the instant return —
`deliverInitialPromptWithRetry` waits for `waitForCodexAppServerReady` (the socket plus token) before
it delivers, exactly as on tmux.

**Second run (final code), same session:** the same launcher in workspace `wK` alongside a
deliberately exiting pane (`true`, agent id `agent-fix14-exits`):

```
agent-pan-3705-review  liveness {"kind":"alive","paneId":"wK:p2","state":"unknown"}
                       findHerdrAgent → paneBound true
agent-fix14-exits      liveness {"kind":"exited","paneId":"wK:p3"}   ← shell back at its prompt
                       findHerdrAgent → null                          ← a respawn is not blocked
                       inventory      → still listed (census stops at pane existence, by design)
```

Teardown: both panes closed, `workspace.close wK` → `{ok:true}`, no app-server host survived.

## Live verification record — OpenCode companion terminal (PAN-3974)

2026-09-23, OpenCode 1.18.31, tmux 3.4. Everything ran on a private socket (`tmux -L pan3974-test`)
against a throwaway owner: `opencode acp --hostname 127.0.0.1 --port 54333` in a scratch directory,
with an ACP session created over stdio (`ses_f31392699ffePn4CdhKK6zUR0E`). The real lifecycle,
OpenCode adapter, and tmux host drove it, with the host's `exec`/`createSession` bound to that socket.
No live conversation or dashboard was touched.

```
GET /session/<ACP session id>           → 200 (an ACP-created session is visible over HTTP)
open ×2 concurrently                    → one companion created, second answer reused:true
pane command                            → opencode "exec '<abs>/opencode' 'attach' 'http://127.0.0.1:54333'
                                            '--session' 'ses_…' '--dir' '<scratch>/oc-acp'"
OVERDECK_COMPANION_GENERATION           → 9bd653f22a0eef0992eb340f
capture-pane -e                         → native OpenCode TUI (prompt box, "Build · <model> · xhigh",
                                            "tab agents / ctrl+p commands"), 162 ANSI escape runs, truecolor
OpenCode sessions before/after attach   → 13 → 13 (no second session)
PTY tmux client attached, then killed   → companion still alive (browser disconnect)
reopen                                  → reused:true
close with a stale generation           → stale-generation; companion still alive
close with the current generation       → closed; companion gone; owner alive; GET /session/<id> 200
owner teardown after reopening          → companion gone
opencode-port removed                   → restart-required; no companion created
```

Teardown: `tmux -L pan3974-test kill-server`; port 54333 no longer answers.

## Live verification record — companion terminal on Herdr (PAN-5122)

2026-11-11, Herdr the host terminal backend (default, no tmux session involved). Driven against a
real, idle Codex conversation on this host (`conv-20261110-b6d6`, harness `codex`, cwd
`~/Projects/dfai`) through a one-off `npx tsx` script calling the real
`getCompanionTerminalLifecycle()` and `resolveHerdrTerminalId` from the workspace build — never
`stop`, `resume`, or `pan tell` against the owner. No OpenCode conversation was live on this host
at verification time, so only the Codex path was exercised end to end; every operation it
exercises (`ownerStamp`, `create`, `readGeneration`, `kill`, `resolveHerdrTerminalId`) is
harness-agnostic — only the adapter's `resolveTarget` differs by harness kind.

```
open(owner)                              → { status: 'attached', kind: 'codex-resume-remote',
                                              sessionName: 'companion-conv-20261110-b6d6',
                                              generation: '88cf5b329fb7aba5f42430cc', reused: false }
herdr pane list (companion row)          → tokens { companion: 'companion-conv-20261110-b6d6',
                                              companionGeneration: '88cf5b329fb7aba5f42430cc' } —
                                              no agentId/role/issue/harness/model token
resolveHerdrTerminalId('companion-…')    → term_65ffe384c666b2bc (non-null)
herdr pane read <companion pane>, 3s in  → the real Codex TUI, attached to the owner's own thread
                                              ("Working (31m 30s · esc to interrupt)",
                                              "GPT-6.1-Sol high · ~/Projects/dfai",
                                              the owner's own running turn, not a second session)
close(owner, generation)                 → { status: 'closed', kind: 'codex-resume-remote' }
resolveHerdrTerminalId('companion-…')     → null
herdr pane list                          → no pane titled companion-conv-20261110-b6d6
owner pane (conv-20261110-b6d6)          → unchanged: same pane_id, tokens, agent_status idle
```

The owner's own pane was never touched: before and after the run it is the same `w2:p8Q` with the
same `agentId`/`harness`/`model` tokens and `idle` status. The companion carried only the
`companion` and `companionGeneration` tokens, so it never appeared in `listHerdrAgents()` or as an
Overdeck agent anywhere in the inventory.

**Browser UAT, isolated Playwright profile.** The shared host dashboard (`:3011`) still ran
pre-fix code and could not be reloaded from this role, so the browser check ran against an
isolated dashboard instance built from this branch: `npm run build:dashboard`, then
`API_PORT=3091 HOST=127.0.0.1 OVERDECK_HOME=<scratch home> node dist/dashboard/server.js`, backed
by its own headless Herdr server (`herdr --session <scratch session> server`) — a second Herdr
session entirely, so nothing here touched the real operator session or its conversations. Two
throwaway conversations were created through the real UI (`Ask Codex: …`, and `Ask OpenCode: …`
via an OpenCode Zen model), both cwd `~/Projects`:

```
Codex conversation (20261111-7698), Terminal → Native CLI
  → "OpenAI Codex (v0.167.1)", "~/Projects", the sent prompt echoed, prompt box with
    "claude-sonnet-5-5 high · ~/Projects" — no "conversation is not running" notice.

OpenCode conversation (20261111-5776, Beam Free), Terminal → Native CLI
  → "Build · Beam Free OpenCode · high", "OpenCode 1.18.31", "~/Projects",
    "esc interrupt", "ctrl+p commands" — no "conversation is not running" notice.
```

Both Native CLI tabs attached at once, with no reload or retry needed. Teardown: both
conversations stopped from the dashboard's own "Stop all agents", then the isolated dashboard
server and its headless Herdr server were killed and the scratch `OVERDECK_HOME` and Herdr session
directory were deleted. The real host dashboard (`:3011`) and its Herdr session were never
restarted, stopped, or otherwise touched; `GET /api/health` against it before and after this check
shows the same long-running `pid`.

## Live verification record — Herdr pane reads (PAN-5232)

**Part 1, read-only, against the live `overdeck` session (2026-11-14).** A one-off
`npx tsx` script (session scratchpad, not committed) called the real `readHerdrPaneText`,
`findHerdrAgentPane` and `waitForClaudeReady` against the same idle Claude conversation
(`conv-20261111-2742`, pane `w2:p94`) the planning agent probed against the unfixed code. No
`pane.send_text`, `pane.send_keys` or `agent.prompt` call was made — every call in the script is a
read (`pane.read`, `agent.get`).

| | Before (unfixed, 2026-11-14) | After (this fix) |
|---|---|---|
| `readHerdrPaneText(pane, 3, 'recent')` | len 0 | len 117, last line `"  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent"` |
| `readHerdrPaneText(pane, 200, 'visible')` | len 0, has `❯` false | len 640, has `❯` true |
| `waitForClaudeReady(conv-20261111-2742)` | 30251 ms (timed out; logged "Timed out waiting for Claude Code prompt … harness probe: alive") | 751 ms (logged `[conversations] Claude Code ready in conv-20261111-2742`) |

**Part 2, isolated launch (2026-11-14).** Built this branch (`npm run build:dashboard`), started a
second, throwaway Herdr session (`herdr --session overdeck-156a1092 server`) and a second dashboard
instance against it (`API_PORT=3091 HOST=127.0.0.1 OVERDECK_HOME=<scratch home> node
dist/dashboard/server.js`) — entirely separate from the real `overdeck` session and the host
dashboard on `:3011`. Created two throwaway Claude conversations through `POST /api/conversations`
(harness defaults to `claude-code`); both reached readiness from a cold start:

```
conv-20261114-8234  → "[conversations] Claude Code ready in conv-20261114-8234"
conv-20261114-8961  → POST at 1794630814373 ms, ready at 1794630820197 ms → 5824 ms to ready
```

Both are well under the 30 s deadline `waitForClaudeReady` enforces. Both conversations were
stopped (`POST /api/conversations/<name>/stop`), then the scratch dashboard process, the scratch
`herdr --session overdeck-156a1092 server` process and its tmux helper were killed, and the scratch
`OVERDECK_HOME` directory and `~/.config/herdr/sessions/overdeck-156a1092` were deleted. The real
host dashboard (`:3011`) kept the same `pid` in `GET /api/health` before and after. **No
`pane.send_text`, `pane.send_keys` or `agent.prompt` call was made against any operator pane** —
every call against the live `overdeck` session in Part 1 was read-only, and Part 2's conversations
ran on their own isolated Herdr session.

### Degraded behaviour while Herdr pane reads returned `''` (now fixed)

| Caller | With `''` (before PAN-5232) | With real text (after) |
|--------|-------------------------------|----------------------------|
| `waitForClaudeReady` (`src/lib/overdeck/claude-readiness.ts`) | Never saw `❯`, waited the full 30 s, then logged a timeout and continued. The startup-dialog error and the early-exit throw could never fire. | Returns as soon as the prompt shows (751 ms and 5824 ms, above). A blocking startup dialog or an early harness exit now throws a spawn error. |
| `pasteAndSubmitHerdrPane` (`src/lib/terminal-backends/herdr-submit.ts`) | Composer never parsed; every delivery polled, pressed Enter, polled again, and returned `unconfirmed`. The menu guard was blind; only `agent_status === 'blocked'` protected it, and a visible paste used to skip even that check. | Returns `submitted` once the composer is seen holding the payload and then clearing, or the agent starts working (PAN-7006); never presses a keystroke while the agent is `blocked` or a menu is on screen, paste seen or not. |
| `prepareAutonomousAgentResumePane` (`src/lib/agents/resume-pane-choice.ts`) | `paneChoiceFromText('')` found no menu and returned `{ready: true, action: 'clear'}`, typing the continuation into whatever screen was there, including the resume-summary gate. A permission menu the card parser drops was invisible. | Detects the resume-summary gate and selects it; a permission prompt and every other guard-mode menu, one the card parser drops too, return `ready: false` instead of being typed into. |
| `ensureMainInputTarget` (`src/lib/agents/input-target.ts`) | Empty state, `rows.length === 0`, returned `{ok: true, check: 'no-selector'}`. The selector check never ran. | Parses Claude Code's agent selector and may press keys to move input back to `main`, or refuse delivery when the prompt holds unsent text. |
| `progressFingerprint` (`src/lib/cloister/service-crash.ts`) | `!pane.trim()` → `null` (unknown) on every check; pane-based progress detection never contributed. | A real fingerprint; an unchanged pane can now count toward the stall tiers. |
| `checkApiErrorAgents` (`src/lib/cloister/deacon-api-recovery.ts`) | Skipped every Herdr agent (`!paneOutput?.trim()`). | Nudges an idle agent whose pane shows an API-error pattern at the prompt. |
