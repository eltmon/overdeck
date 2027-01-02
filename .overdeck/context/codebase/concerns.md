# Concerns / hazards

Live landmines a change in this repo can step on. Verified 2026-09-26 (Fly, linked-machine pooling and feature-branch-push bullets 2026-11-01/02).

- **ToS policy gate** — `canUseHarness()` (`src/lib/harness-policy.ts`) blocks
  ohmypi/prime-agent + Anthropic + subscription auth (plus the model/harness pairing
  rules listed in its header). Every harness resolution path must end by passing its
  winner through this gate. In `resolveHarness` a denial throws `HarnessResolutionError`
  for an explicit pick or a non-claude-code provider default (PAN-1871); only an
  Anthropic-native model collapses to `claude-code`. Never bypass, never reorder around it.
- **Harness resolution is unified in `resolveHarness()`** (PAN-1787, landed
  3da6c9bc1) — `src/lib/harness-resolve.ts`. Precedence: explicit
  → providerHarnesses[provider] → built-in provider default → claude-code; the role is ignored. Any value
  passed as `explicit` wins the whole chain, so spawn entry points must pass
  `undefined` (not a coalesced `'claude-code'`) when the user made no choice.
  PAN-1826 found `src/cli/commands/start.ts:709` doing `options.harness ?? 'claude-code'`
  (provider default silently bypassed on every flagless `pan start`) and the
  conversations route (`routes/conversations.ts:411 resolveAllowedHarness`) hard-defaulting
  claude-code without consulting the resolver.
- **Legacy `specialist_harnesses`** (PAN-636) — `model_selection.specialist_harnesses`
  in `src/lib/cloister/config.ts:157-163` + `router.ts getSpecialistHarness` is a
  deprecated alias at role-tier precedence (PAN-1787). Its only consumer,
  `specialists.ts buildSpecialistBaseCommand`, is dead code (no callers) — not a
  live spawn path.
- **Every agent launch path must stamp `startedBy`** — the token identifies the immediate operator or autonomous path and must survive `state.json`, the agents-table `started_by` column, detached `pan start` environment propagation, and planning-agent state. `flywheelRunId` exposed both failure modes: launch code resolved it without persisting it, and state cleanup later dropped it. Treat any new provenance field as a no-loss audit across both state stores and every spawn/resume entry point. Flywheel provenance is the `flywheel:` prefix on `startedBy` (the `conv-flywheel` shell mints `flywheel:conv-flywheel`); PAN-3634 moves the operator-started reaping exemption onto it because `flywheelRunId` was fed only by the dead `flywheel.active_run_id` setting.
- **JSONL resume across model/harness change** — `spawnMode: 'resume'`
  (`src/lib/agents/resume.ts`, `resumeAgent`) emits `--resume <sessionId>`
  (`launcher-generator.ts:427,529`). Resuming a session created under a different
  model/harness corrupts/loses context; PAN-1787 adds a guard (fresh session +
  continue.json re-onboarding instead). Compact recovery (PAN-1781) already
  forces fresh sessions — keep that behavior.
- **`postMergeLifecycle` idempotency** — guarded by
  `src/lib/cloister/in-flight-guard.ts` + its test. Weakening it reopens the
  PAN-328 infinite-loop (24k tracker calls). Keep the test green.
- **A polyrepo project's root is a wrapper directory, not a git repo** (PAN-5789) —
  any code that reads PRs/MRs "for the project" (`glab`, `gh`, or a cached listing
  keyed by the project path) must read each writable member repo instead, never
  `config.path` itself: `src/lib/overdeck/project-pr-listing.ts`
  (`projectListingRepos`, `listProjectPullRequests`) is the shared reader. A
  listing call with the project root as `cwd` always failed silently (empty
  listing), which is how the merge-train board, approval refresher and Flywheel
  strike lookup each independently lost polyrepo PRs/MRs before this.
- **Polyrepo workspace roots have no `package.json`** (PAN-4929) — `createWorkspace`
  (`src/lib/workspace-manager/create.ts`) must never run a package manager in a directory
  without `package.json`: npm walks up to the nearest ancestor with `node_modules`, fails there,
  and writes a stray `package-lock.json` into that ancestor. Polyrepo per-repo deps belong to
  the repo's container or gates (`verification-runner.ts` skips polyrepo installs too); a
  host install in a repo is opt-in through `repos[].package_manager`.
- **Polyrepo UAT: never gate on `repos.length`** (PAN-3093) — every generation
  reads back with at least one `repos` entry because monorepo rows synthesize
  one, and a polyrepo project with a single contributing repo still needs the
  per-repo path. Gate on the injected per-repo deps instead (`polyrepoGit` in
  `uat-promote.ts`, `removeRepoArtifacts` in `uat-generation-engine.ts`).
- **UAT anchors are compared by string equality** (PAN-3093) — the reconciler
  decides staleness by comparing an anchor it computes now against what
  assembly stored, so both sides must build anchors with the shared helpers in
  `src/lib/cloister/uat-polyrepo-engine.ts`. Member anchors order by `repoKey`
  because `mergeOrderInRepo` is knowable only to assembly; ordering on it makes
  every generation read stale and reassemble forever.
- **Polyrepo promote is resumable, not transactional** — phase A trial-merges
  every repo before anything is pushed, but a phase-B failure leaves earlier
  repos landed on purpose. Recovery is retry-with-skip via `promoted_at`; never
  force-push or rewind a member repo's main (one-way door). A retry that finds
  every repo landed must FINALIZE, not error — that is the crash window between
  the last push and finalization.
- **Read-only member repos are never UAT targets** (PAN-3093) — `required ===
  false` (from `readonly: true`) is enforced in the ready set, in
  `buildPolyrepoGitDeps`/`buildPolyrepoCleanupGit`, and re-checked against
  current config at promote time. Assembly pushes branches, promote pushes
  merges, and cleanup deletes remote branches, so every one of those is a write
  boundary.
- **Feature contributions carry the LOGICAL branch** (`feature/<issue>`), never
  `origin/…` — `GenerationGitDeps` validates with `safeBranchName(…, 'feature')`
  and resolves origin-first itself. Passing a remote-qualified ref makes every
  merge throw and every feature get held out.
- **A ready-set branch probe must FETCH first** — `git rev-parse origin/<b>`
  reads a local tracking ref and never contacts the remote, so a branch pushed
  from another machine reads as absent and its project never assembles.
- **`promoted_at` is not proof of "not landed"** — publish and stamp are two
  writes to two systems. Promote must ask git (`findLandedMerge`) whether a
  nominally pending repo is already contained in its target before classifying
  it, or a crash between the two wedges the batch as stale-base forever.
- **Stale `node_modules/.vitest-cache`** (vitest `fsModuleCache:
  true`, root config only) serves PRE-FIX transforms: a fix appears not to work, and an inert
  comment "fixes" it. If a change seems to have no effect, purge that directory
  before debugging the code. It also masks unrelated failures.
- **Polyrepo assembly is feature-atomic** — a feature applies to all its repos
  or none, rolled back with `checkout -B` to a captured head. Do NOT reintroduce
  rebuild-and-replay: it is O(repos x features²) heavyweight git and can hold the
  project's single-flight reconcile slot for hours.
- **Single Deacon invariant** — never mount `~/.overdeck` into workspace
  containers; `OVERDECK_DISABLE_DEACON=1` belt-and-suspenders.
- **The Deacon freeze silences every deacon-lite routine** — `deacon.globally_paused`
  (overdeck.db `app_settings`, sidebar Snowflake toggle) makes `runDeaconLite()`
  return before any routine: no stuck nudges, stalled-review recovery,
  closed-issue reaping, or deferred hand-off retries. It persists across restarts
  and "Deacon-lite started" still logs. Check it first when a patrol "never ran"
  (PAN-4210). `CloisterService.isSpawnPaused()` / `cloister.spawns_paused` has no
  callers; that flag gates nothing.
- **`state.json` `status` is a spawn-time snapshot** — since PAN-3917,
  `saveAgentStateAndEmitEvent` (`dashboard/server/services/agent-projection.ts`)
  only appends an event, so complete-planning's "Marked planning-… as stopped"
  never reaches `state.json`. Never gate behavior on that label; use the live
  inventory (`liveness.ts` / `liveAgentInventory`) and `startedAt`/`stoppedAt`.
  Consequence: a dead agent stays in `listAgentStates({ status: 'running' })`
  forever, so any patrol that iterates it and emits per agent must dedupe per
  death — deacon-lite's `reconcileAgentLiveness` did not, and emitted ~50k
  events/day (PAN-4300).
  Close-out's DoD row 5 (`checkPostMergeRow`, `lifecycle/dod-gate.ts`) trusted
  the label and blocked every close-out on exited agents; PAN-4324 confirms
  claimed-live rows with `isAlive` (indeterminate still blocks).
- **Dashboard runtime** — Node 22 + built `dist/` only (node-pty native addon
  dies under Bun; circular ESM imports die under tsx/Node source mode).
- **`execSync` freezes the server** — anything reachable from the dashboard event
  loop must use async exec/spawn (PAN-70: ~70 calls cleaned up). Note doctor's
  `checkCommand` (`src/cli/commands/doctor.ts`) is execSync-based — CLI-only, do
  not import it into server-reachable code.
- **Long chains of sequential `await fs.*` stall under threadpool load** — every
  `fs/promises` call queues on libuv's 4-thread pool, which the server keeps busy
  (121 MB `parseTranscriptSnapshot` reads, cost sweeps). A loop that awaits one
  `readFile`/`lstat` per file pays the queue wait once per file: the skill catalog's
  ~3,900 serial calls took 66 s under synthetic saturation and 0.5 s on a quiet pool,
  consistent with a reported 37–77 s load (PAN-5238).
  Issue directory reads concurrently through `createPromiseConcurrencyLimiter`
  (`src/lib/concurrency.ts`), wrapping only leaf fs calls so a recursive walk cannot deadlock.
- **tmux sync primitives are legacy debt** — `capturePaneSync`/`killSessionSync` etc. exist but new
  callers must use async variants; raw `send-keys "text" C-m` drops Enter.
- **Dead UI code** — `components/Settings/Provider/` (ProviderCard, ProviderPanel,
  ThinkingLevelSlider) is entirely unimported (references the Material Symbols
  font removed in a37f8c890). Slated for deletion in PAN-1787.
- **`pipeline.updatedAt` conflates write-recency with verdict-truth** (PAN-3092) —
  `projectPipeline()` (`src/lib/pan-dir/records.ts:109`) stamps it on EVERY status
  write, verdict or not, and every newer-wins comparison (`pickNewerPipeline`,
  the verdict-fallback drain's supersede check) inherits the conflation: a
  newer-but-verdict-free write makes the drain DELETE a fallback unlanded and
  makes `pickNewerPipeline` silently drop a verdict fold while reporting success.
  Any change touching record merges must stay verdict-aware (terminal verdicts
  survive same-cycle verdict-free writes; only a newer `reviewSpawnedAt` or a
  newer terminal verdict supersedes).
- **Leftover per-workspace `.venv` / `.tldr/`** from the removed TLDR feature
  (PAN-4429) can be 1.5–7.5GB each. Overdeck no longer creates or deletes them
  (they may be the user's own); `.gitignore` keeps them untracked. Don't copy or
  back up old workspaces blindly.
- **`remote.enabled` lives only in config.toml** — `loadConfig()` reads `[remote] enabled`
  from `~/.overdeck/config.toml` and overlays only `resiliency_tier` / `max_concurrent_agents`
  from config.yaml's `remote:` section; an `enabled` key in config.yaml is ignored. Any
  "remote is off" message must name config.toml and the line `enabled = true` under `[remote]`
  (PAN-4905). The live setup verb is `pan admin remote setup`, not `pan remote setup`.
- **Fly Machine rootfs resets on every start** — the rootfs is rebuilt from the
  image on stop/start and on `restart.on-failure`. The ephemeral tier mitigates this
  with a VM-side continuous commit+push heartbeat daemon plus per-bead push
  instructions; the durable tier mitigates it by mounting a persistent Fly volume at
  `/workspace`. Never run durable work without verifying the volume mount
  (PAN-1845). The three host loops for Fly agents (PAN-4295): the heartbeat and
  credential refresh run in `hygiene-scheduler.ts` (not behind the deacon freeze,
  or every ephemeral watchdog would stop its machine); the reap runs in
  `deacon-lite.ts` via `remote-reap-routine.ts` (behind the freeze). The reap acts
  only on positive evidence: a failed exec is `indeterminate`, never a crash.
  The deacon child inherits the dashboard's stdout, so its `[deacon-lite]` and
  `[hygiene-scheduler]` lines land in `~/.overdeck/logs/dashboard.log`, not
  `deacon.log`. Verified live on the deployed build by PAN-4696 (2026-11-02):
  the reap and heartbeat loops both fired automatically with no operator
  command (FR-1, FR-3 passed); PAN-4696's deployed-build check found
  [#4847](https://github.com/eltmon/overdeck/issues/4847) (automatic reap
  skips the review request when an unrelated process leaves a tracked
  workspace file dirty at hand-off).
- **Remote tmux helpers resolve their target from remote-state** — `getRemoteAgentOutput`,
  `sendToRemoteAgent(Keyed)`, `killRemoteAgent`, `isRemoteAgentRunning` and the reap's
  `probeRemoteSession` address `remoteTmuxTarget(agentId)`: a linked work agent's
  `conv-<name>` on the VM's `overdeck` socket (PAN-4734), else the legacy `agent-<issue>` on
  home's `getManagedTmuxSocketName()` (`overdeck-<hash>` on a non-default `OVERDECK_HOME`).
  New code that runs commands in an agent's VM session must use the target, never the agent
  id. Linked remote-state is also skipped by the spend cap's agent count, the remote heartbeat
  and the credential refresh (its Fly machine record covers the VM), and the Fly idle sweep
  never removes a machine hosting a `starting`/`running` linked agent. The legacy VM still
  disagrees with its prompt about the continue file: `createRemoteWorkspace` writes
  `/workspace/.pan/continue.json` but the REMOTE prompt names
  `<workspace>/.overdeck/continue.json`.
- **Fresh Claude Code state shows startup dialogs that eat the first message** — every
  Fly VM starts with an empty `~/.claude.json` (exec shell `HOME=/`). Each dialog
  Claude Code can show at launch must be pre-answered in
  `FlyProvider.configureClaudeCode` (onboarding, `/workspace` trust,
  `bypassPermissionsModeAccepted`, and since PAN-4738 `hasSeenAutoDefaultNudge`).
  Verify a key in the image's `claude.exe` (`grep -a`), never in a host config. A
  dialog's select cursor is the same `❯` the composer shows, and unnumbered selects
  escape `paneHasBlockingChoiceMenu`, so `waitForClaudeReady` matches known
  dialog titles instead.
  With no `FLY_API_TOKEN` (or `remote.fly.api_token_env` variable), `createFlyApiClient()`
  sends flyctl's stored `~/.fly/config.yml` token through a `FlyTokenSource`
  (`src/lib/remote/fly-token.ts`, PAN-4748): `FlyApiClient.request()` re-reads the token
  per call and, on a 401/403, runs `flyctl auth token` once (process-wide single-flight,
  60s cooldown on failure) and retries. `pollUntil` rethrows a rejection that survives
  the retry as `FlyMachineError('fly-token-rejected')` instead of counting it as "not
  finished"; the heartbeat/sweep/Codex-sync loop lines, `pan machines unlink`/rollback,
  and `pan doctor`'s `Fly token` row all report it as `Fly token rejected`.
- **A pooled channel agent must set `timeout`, or Node ignores the peer's keep-alive hint** —
  `http.Agent.keepSocketAlive` applies `Keep-Alive: timeout=N` only when it is below a nonzero
  agent `timeout`; with none, a free socket never expires. The other dashboard's stock HTTP
  server closes idle channels after 5 s, and behind the Fly WebSocket proxy home may not see
  that close, so `LinkAgent` (`src/lib/anywhere/link-client.ts`) reused a dead channel and the
  first `linkFetch` after idle failed with `socket hang up` (PAN-4740). `ChannelSocket`'s idle
  timer was one-shot, unlike `net.Socket`, which also defeats pool expiry after one mid-request
  timeout. Any new pooled agent over channels needs both an explicit `timeout` and re-arming
  socket timeouts.
- **Issue feature branches track their same-named branch on `origin`** — standard
  creation uses `--no-track`, then writes `branch.<b>.remote = origin` and
  `branch.<b>.merge = refs/heads/<b>` for the monorepo or each writable polyrepo
  member. Agent launch repairs legacy base-branch upstreams only when the checkout
  is on its exact expected feature branch; detached, different and degraded roots
  are untouched. A plain first push can create the remote branch, while maintained
  explicit-refspec push paths remain deterministic and do not change `@{u}`.
  A planned issue's spec lives on that branch, not on the primary checkout, so
  "is it planned?" must check the workspace or the branch ref (PAN-4683).
- **Primary checkouts have a stale local `main`** — nobody pulls `main` in a project's
  primary repo checkouts (MYN sub-repos were weeks behind), so any merge check that compares
  with the bare local branch reports merged work as unmerged. Compare with a fetched
  `origin/<target>`. Known local-`main` readers: close-out row 4
  (`lifecycle/verify-merged.ts verifyConventionBranchMerged`, fixed in PAN-5209 by fetching
  `origin/<target>` before comparing), `close-out.ts
  isBranchMerged` (reaper) and `pipeline-membership-gather.ts
  resolveRepositoryDefaultBranch` (prefers local over `origin/`) — these last two are not fixed.
  `~/.overdeck/cli-bin/pan` is first on PATH and is rewritten by launchers, `pan install`,
  `pan sync` and (since PAN-5225) `pan reload` activation — before PAN-5225 a reload left the
  shell `pan` on the previous generation.
- **Close-out ceremony lives in `lifecycle/workflows.ts closeOut()`** — `pan close` and
  `POST /api/issues/:id/close-out` both call it. Row 4's merge verification lives in
  `lifecycle/verify-merged.ts` and compares against a fetched `origin/<target>`, not the
  local branch (PAN-5209). `src/lib/close-out.ts` now holds only
  merge detection (`isBranchMerged`, squash-aware via the merged PR). `closeOut()` reads
  only `close_out.remove_workspace` and `delete_feature_branch`; `close_out.auto` and
  `auto_delay_minutes` have had no consumer since PAN-3917 W4 (`94255f055fe`). The
  closed-issue reaper (`cloister/reap-issue-residue.ts`, a single-flight pass beside the 60 s deacon-lite patrol (PAN-6066)) removes the
  workspace and deletes local+remote branches of any closed, merged issue regardless of
  `[close_out]` (PAN-4283). Agent-directory cleanup at close-out must go through `pruneAgentStateDir`
  (keeps `state.json`/`sessions.json`); `removeAgentStateDir` is the destructive door
  for deep-wipe, `pan admin db gc-agents`, the startup legacy-row sweep
  (`dropLegacyAgentStatesMissingRoleAsync`), review-agent purge, and swarm reset
  (PAN-3950, PAN-3968).
- **`cleanAgentState` is a whitelist** (`src/lib/agents/agent-state-read.ts`) — every `state.json`
  read and write passes through it, so a field added only to `interface AgentState` is silently
  dropped on save. `foreman`, `modelSpawnKey` and `workspaceId` are dropped today (PAN-4487). Add
  new fields to `cleanAgentState` and cover them with a save→read round-trip test.
- **`spawnRun`/`spawnAgent` never resolve effort** (`src/lib/agents/spawn.ts`) — they persist and
  thread a caller-supplied `effort`/`effortSource` only (PAN-4253 D5). A new launch path must call
  `resolveEffort()` (`src/lib/agents/resolve-effort.ts`) itself or it silently launches at the role
  file's `effort: high` and ignores `roles.<role>.effort`. `pan spawn` builds its pane argv without a
  harness binary (#4511).
- **`tests/unit/lib/lifecycle/workflows.test.ts` has two agent roots** — it mocks
  `paths.js` `AGENTS_DIR` to `<tmpdir>/overdeck-wf-test-home/agents`, but
  `listAgentStatesSync`/`saveAgentStateSync` resolve `getOverdeckHome()` (per-worker
  `OVERDECK_HOME`). Seed agent-state fixtures under `getOverdeckHome()/agents/` or the
  test proves nothing.
- **OpenCode ACP drops permission asks from Task-subagent sessions** (PAN-3937) —
  opencode 1.18.31's `acp/permission.ts` `Handler.process()` looks up the asking
  session via `ACPSession.tryGet(sessionID)` and returns silently if it misses;
  a `mode=subagent` session spawned by the `task` tool is never registered as an
  ACP session, so any permission key opencode defaults to `ask`
  (`external_directory`, `doom_loop`, `read` for `*.env`/`*.env.*`) deadlocks that
  subagent — and the parent's `session/prompt` — forever, with no
  `permission_request` ever written to `acp-session.jsonl`. Subagents inherit the
  parent session's `external_directory` ruleset verbatim
  (`agent/subagent-permissions.ts` `deriveSubagentSessionPermission`), so
  Overdeck's launch-time permission policy (`OPENCODE_PERMISSION` env,
  `buildOpenCodeAcpSpawnInput`) is the only lever that reaches subagents; the
  ACP relay auto-approve path (`AcpHost.handlePermissionRequest`,
  `selectAutoPermissionOutcome`) never fires for them. `OPENCODE_PERMISSION`
  deep-merges last over the user's own `opencode.jsonc`, including any explicit
  `deny` — widening the pre-allow keys widens what a user's own denial can no
  longer block.

- **Unknown harness strings silently behave like Claude Code** — `getHarnessBehavior`
  (`packages/contracts/src/harness-behavior.ts`) and `getTranscriptAdapter`
  (`src/lib/conversations/transcript-adapter.ts`) fall back to Claude, and ~40
  hand-copied harness unions/guard chains (not imported from contracts) compile fine
  when a new literal is missing. Only 7 Records are type-forced (BEHAVIORS,
  POLICY_RUNTIME_NAMES, harness-policy `unlisted: never`, policy decisions,
  HARNESS_BINARY_BY_RUNTIME, HARNESS_MARKERS, frontend HARNESS_BRANDS/HARNESS_LABELS).
  Adding a harness needs a full grep, not typecheck (PAN-3668 PRD has the list).
- **`AcpRuntimeSync.spawnAgent`/`killAgent` are tmux-only** (`src/lib/runtimes/acp.ts`
  `tmuxCreateSession`, `tmux list-panes`) — Cloister crash respawn/kill miss ACP and
  OpenCode panes on a Herdr host. Host-backed harnesses are also hardcoded as
  `acp || opencode` pairs across delivery/messaging/recovery/conversation-runtime.
- **Prime Agent RPC mode spawns a detached per-user daemon** (verified 0.8.0) that
  outlives its client and is restarted by resident workers; managed launches must use
  a private `--daemon-socket` and reap its process group (PAN-3668 D2/D3).
- **The memory governor gates only automatic resumes** (PAN-4267) — the governor band
  (`assessMemoryPressure`, `cloister/memory-governor.ts`) is read by the
  memory-pressure patrol (activity feed), `crashed-work-resume.ts`, restart
  recovery's Resume all (`backend-restart-recovery.ts` `waitForPressure`) and
  `preemption.ts resumeYieldedAgents` (no production caller); `shed()` has no
  callers. Conversations and `POST /api/agents` never read it —
  agent starts are gated by `evaluateSpawnGuardrails` (`routes/agents/shared.ts`)
  against `memoryWarnGb`/`memoryBlockGb`, a separate threshold pair. On macOS the
  governor reader (`readProcMemoryDarwin`, `system-health-service.ts`) and the
  header collector (`system-health/darwin.ts`) measured available memory with
  different formulas until PAN-4267 unified them; since PAN-7076 both use only `vm_stat`'s free +
  file-backed + purgeable pages, and a failed reading is unknown (`null`), never `os.freemem()`.
- **Agent-memory RAG (not the RAM governor) needs a credentialed provider**
  (PAN-4370) — `memory.extraction.provider: anthropic` uses the Anthropic SDK,
  which needs `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` in the dashboard and hook
  env; a subscription-only host fails every extraction and query expansion (see
  `health.json` `last_failure_detail` under `~/.overdeck/memory/<project>/<ws>/`).
  `searchMemory` ANDs every quoted term (`buildMatchQuery`, `search.ts`), so a
  raw prompt or even 3-5 expanded terms return ~0 FTS hits; prompt-time injection
  must search in OR mode. Expansion calls share `recordHealth` with extraction, so
  `extractions_attempted` also counts expansion calls.
- **Per-turn memory for Claude comes from the global hook** (found planning
  PAN-5359) — `sync-sources/hooks/events/user-prompt-submit.ts`, registered in the
  user-global `~/.claude/settings.json`, posts every Claude prompt to
  `/api/memory/inject` in any cwd. It is the only caller: the workspace
  `overdeck-memory-hook.js` (`caveman/workspace.ts`) posts only `/api/memory/turn`,
  which no global hook does, and `pan sync` removes its old `prompt-inject` and
  `session-start` entries (PAN-7461). A conversation gets nothing when no memory identity resolves:
  `resolveMemoryIdentityFromConversation` (`routes/hooks.ts`) needs a workspace
  row, and projects imported before PAN-1990 (mind-your-now, lexerra,
  papers-please, …) have no `kind='main'` row (only `finishProjectSetup` creates
  one). Two identity keyings coexist: agents use folder names (`overdeck/feature-x`),
  conversations use workspace rows (`<projectKey>/<workspaceUuid>`), and
  `resolveWorkspaceForCwd` does not skip archived rows. Every inject call appends a
  `rag-decision` line to `rag-runs/<date>.jsonl`, so the logs show whether a
  conversation is reached.
  Claude Code passes a hook answer on whole up to 10,000 characters, per hook (measured
  on 2.1.358, SessionStart `additionalContext` too); a longer one becomes a 2 KB preview.
- **The memory hook routes pick identity from the body** (found planning PAN-6287,
  which fixes it) — `/api/memory/{inject,session/start,turn}` (`routes/hooks.ts`)
  authorize one body-named session, then read `identity`, `agentId`, `agent_id` and
  `conversation` for the memory scope. PAN-6287 derives both identity and transcript
  path from the agent token (`routes/memory-hook-subject.ts`); an internal token
  keeps the body rules. Route tests can drive `hooksRouteLayer` through
  `HttpRouter.toWebHandler`, but a 204 answer never settles there.
- **`pan memory` reads and writes different fact stores from a workspace** (found
  planning PAN-4940) — `add`/`edit`/`retire` write the cwd checkout, but `show`,
  `list` and the facts `search` prints read the primary checkout unless `--here`
  (`resolveFactTarget`, `src/cli/commands/memory-facts.ts`). Plain `search` omits
  facts from `--json` and searches observations of project `overdeck`
  (`DEFAULT_PROJECT_ID`, `src/lib/memory/cli.ts`) whatever the cwd; PAN-4940 adds
  `--facts` for a cwd-scoped `{ facts, observations }` envelope.

- **Hygiene-scheduler module state lives in the deacon child, not the dashboard**
  — `startHygieneScheduler()` runs from `cloister/service.ts`, which only
  `dashboard/server/deacon-main.ts` starts (a separate Node process). A module
  cache written by a hygiene routine (e.g. `setCachedMemoryVerdict`) is
  invisible to `/api/*` routes in the main process and to `pan` CLI processes;
  `getCachedMemoryVerdict()` is null there. Samplers that feed `/api/resources`
  must run in main (`main.ts` next to `startResourcesSnapshotService`), and
  gates must use a stateless read (PAN-4311). Likewise the runtime mirror behind
  `getAgentRuntimeStateSync`/`isIdle` is populated only in the main process.

- **`git log --all` is not "the repository's history" here.** Overdeck keeps
  tens of thousands of turn-checkpoint refs under `refs/pan/turn/*` (planning and
  work sessions snapshot their trees there). `--all` walks them, so any file a
  session ever drafted reads as "tracked", and the walk is slow. Ask history
  questions of `HEAD` (or a named branch) instead — PAN-4212.

- **Per-issue continue/spec writers target the issue's base workspace, never
  the primary checkout** (PAN-4225) — `resolveIssueWorkspacePlanHome(projectRoot,
  issueId)` in `xbrief/lifecycle-io.ts` is the one place that resolves
  `<project>/workspaces/feature-<issue>`'s plan home; every per-issue writer
  (feedback, session history, `transitionIssueXBrief`, the swarm slot ledger,
  the skip-plan `writeAutoStartXBrief` synthesis, which takes the workspace
  path itself and refuses any other target (PAN-5316)) routes through it and
  writes nothing once that workspace is gone. Readers
  (`readContinueStateForIssue`) check the workspace copy first, then the
  primary. Routine server writes leave `.pan/continues/`/`.pan/specs/` dirty
  and uncommitted in the workspace — `isOverdeckOwnedOnlyStatus`
  (`state-plane.ts`) already exempts both paths from the "uncommitted work"
  gate, so a server-dirtied file sitting there is expected, not a bug. The
  server is NOT lock-free of commits in a workspace, though:
  `commitPendingIssueArtifacts` (`overdeck/plan-artifact-commit.ts`) commits
  both paths at the two spots that would otherwise hit git's refusal to move
  a dirty tree — `pan done`'s update from the target branch, and the merge
  pipeline's in-place feature-branch rebase (`cloister/merge-rebase.ts`) —
  and `autoCommitWorkspaceChangesBeforeSync` (`merge-agent.ts`, pre-dating
  PAN-4225) already committed `.pan/continues/` before a sync-main rebase for
  the same reason. Don't add a writer that resolves the primary checkout
  directly; route it through `resolveIssueWorkspacePlanHome` like the rest.
- **A `verification.passed` journal tail is ambiguous** (PAN-4221) — quick
  review mode writes no `review.dispatched`, so the tail stays
  `verification.passed` while a healthy quick reviewer runs, AND when a
  dashboard restart killed the push-and-dispatch continuation. The merge gate
  (`merge-verify`) writes the same entry type. Any journal reader that acts on
  this tail must check the entry `source`, the live `agent-<issue>-review`
  parent (not only `-review-*` lanes), and the current primary head8.
  deacon-lite runs only in the deacon child, where
  `getRequestReviewStarter()` is always null — reach the review pipeline via
  `requestReviewThroughRoute`.
- **A live reviewer pane is not proof a review is running** (PAN-4433) — a
  dispatched reviewer can sit idle with no transcript and no report forever
  (PAN-4383, ~21 h). Both deacon-lite review recoveries skip a live pane.
  `reviewDeadlineAt` is write-only since the Cut deleted its reader
  (`deacon-review-signals.ts`, 94255f055fe); PAN-4433 adds
  `reviewDispatchedAt` and `recoverSilentReviewers`. Never write
  `review.redispatched` for a quick-mode issue: `recoverStalledReviews` then
  launches convoy lanes for it.
- **Claude Code's agent selector decides where typed input goes** (PAN-4268) —
  the `● main` / `◯ <type>  <description>` rows under the prompt box. Pasting
  into a pane whose `●` is on a subagent misroutes; with footer focus (`❯` on a
  row) text is swallowed and `x` stops a subagent. Only `Down/Up/Enter/Escape`.

- **Forge PR lookups: failure vs absence, and stale stored URLs** (PAN-4263) —
  `discoverArtifact` (`src/lib/forge.ts`) is called without `repository` by
  every production caller, so it always takes the `gh pr view` path, never the
  GitHub App path. Before PAN-4263 that path swallowed gh errors
  (`2>/dev/null || true`), so a rate limit read as "no PR". The merge path in
  `routes/workspaces/merge-ops.ts` preferred the persisted
  `merge_set_repos.artifact_url` over the freshly resolved PR, which can be a
  long-closed first PR. Treat stored artifact URLs as hints, never as the PR the
  gate judged.

- **New GitHub callers must go through the quota meter** (PAN-4264) — exec
  `gh` with `runGh` (`src/lib/github-quota/run-gh.ts`) and name the caller
  with `withGitHubCaller`, or its spend only shows up as `unattributed` and it
  keeps calling during a pause. The pause gate is per pool and bucket
  (`user`/`pat`/`app` × `graphql`/`rest`), and only the read-model pollers
  are paused. Agent `gh` calls are counted by a shim that lives beside the
  git guard (`launcher-git-guard.ts`), not by `runGh`.
- **REST `/rate_limit` misreports the GraphQL budget** (PAN-4291) — its
  `resources.graphql` said `used: 45` while GraphQL `rateLimit` said
  `used: 2424` at the same moment (2026-09-28), and its `reset` differs too.
  Read the GraphQL bucket with `rateLimit(dryRun: true)` (free). GitHub
  prices `gh pr list` per 100-row page: with `reviewRequests` +
  `statusCheckRollup` a full page costs 3 points, so `--limit 200` costs 6.
- **`statusCheckRollup` on closed PRs times out GitHub GraphQL** (PAN-5042) —
  a single `gh pr list --state all --limit 100 --json …,statusCheckRollup,…`
  measured an HTTP 504 from GitHub's GraphQL gateway past ~11s on a busy repo
  (closed PRs with the rollup measured 10.3s alone, vs. 0.75s for open PRs
  with every field and 2.1s for closed PRs without the rollup). Never request
  `statusCheckRollup` or `reviewRequests` for closed PRs in a listing — split
  into an open read (every field) and a closed read (without them), as
  `src/lib/overdeck/pr-listing.ts` does.

- **Two terminal-permission detectors coexist** (PAN-4278) — agents are
  detected by `src/lib/agent-input-detection.ts` (the `1. Yes / 2. Yes, and … /
  3. No` shape); Claude Code conversations use `src/lib/agents/permission-prompt.ts`
  (2- or 3-option prompts, the ` · from the <type> agent` subagent title, the
  `│` reason line). They were deliberately not unified; a Claude Code UI change
  must update both, and the 2.1.280 fixtures pin the second.
- **Check for a permission prompt before ensure-main** (PAN-4278) —
  `ensureMainInputTarget` sends `Down`/`Up`/`Enter`/`Escape`; with a permission
  menu up, `Down` moves the menu cursor and `Enter` answers it. Anything that
  keys a Claude Code pane before pasting must consult
  `conversationPendingPermission` (pane-confirmed `answerable`) first, as the
  composer route does. Never hold or block on a hook-registry entry alone: the
  hook is a best-effort `curl --max-time 1`, so entries can go stale.
- **Composer receipts cache every response for 24 h** (PAN-4278) —
  `withConversationMessageReceipt` replays any response, including a 409 or a
  502, for the same `(name, clientMessageId)`. A resend after a
  `permission-pending` hold or a `not-delivered` failure must mint a fresh
  `clientMessageId` and send no `retry` flag, like the not-found Resend.
  Receipts also hold the PAN-5237 cancel gate and tombstones: a cancel before
  the handler's `commit()` answers `cancelled`, after it `delivered`, and for an
  unseen id `unknown` (with a tombstone that refuses a late POST). The client
  must never abort a POST it cancelled: the cancelled handler may still be
  sending ensure-main keys, and the next queued POST would overlap them.
- **A write with no `Origin` and no `Referer` passes `validateOrigin` only with a
  credential** — an `odk_` bearer or a valid internal token (PAN-6087), so
  `callDashboard` callers need no hand-set `Origin`. A CLI write by raw `fetch`
  without either still answers 403 `Missing origin`. A present untrusted `Origin`
  (or, with none, `Referer`) is refused even with the token.
- **Origin checks never authenticate** — `validateOriginHeaders` passes a GET
  (so every WebSocket upgrade) that carries no `Origin`/`Referer`. Credentials
  are `hasDashboardAuthHeaders` (session cookie or internal token); peer trust
  (`isLoopbackPeer`, incl. Docker-bridge Traefik) belongs only in the session
  mint and the remote request gate (`isTrustedLocalRequest`,
  `remote-request-gate.ts`), never in `/ws/*`. PAN-1166 routes all `/ws/*`
  upgrades through `ws-auth.ts`. Every Traefik-forwarded request is a
  Docker-bridge peer, so a LAN-reachable Traefik used to make LAN clients look
  local. PAN-4299 binds Traefik to loopback and trusts a bridge peer only when
  its rightmost `X-Forwarded-For` entry is local.
- **Agent-to-pane joins must key by `agentId`** (PAN-4320) — on Herdr a
  `BackendPane`'s `id` (`wKZ:p3`) and `terminalId` (`term_…`) are backend
  handles, never agent ids. Six server sites joined by `terminalId ?? id` and
  served every Herdr agent as stopped. Use `indexPanesByAgentKey` /
  `paneAgentKey` from `@overdeck/contracts` (non-exited pane wins a key
  collision). Test fixtures must be Herdr-shaped; a tmux-shaped pane
  (`terminalId` = agent id) hides the bug. The reverse leak is as bad: a
  `terminalId` sent to the page as `SessionNode.tmuxSession` or `sessionId`
  leaves the terminal empty, because `/ws/terminal` takes the agent name
  (PAN-7454). Herdr work agents run without the
  PTY supervisor, so the enrichment poller's `agent.created` is the only way a
  post-boot agent enters the read model's `agentsById`.
- **Composer text reaches Claude Code as a paste** (PAN-4305) — Claude Code
  records a long paste as `<pasted_content id="N">…</pasted_content id="N">`
  in landed and queued records (closer carries the id). Any filter that drops
  user text starting with `<` (`isSystemInjection`, `summary-fork.ts`) hides
  the operator's own message; unwrap through `src/lib/pasted-content.ts` first.
- **Claude Code records a slash command as tags, not the typed text** (PAN-5690) —
  `<command-message>X</command-message>\n<command-name>/X</command-name>\n<command-args>ARGS</command-args>`
  (built-ins put `<command-name>` first, indented, with an always-present args tag;
  args are unescaped). The `<` filter hides it, so any text matcher (composer echo
  matching, `probeTranscriptSince()`) misses it and redelivery paths run it twice.
  Normalise through `src/lib/transcript-slash-commands.ts`; scheduled `/loop` fires
  carry `scheduledTaskId` and stay hidden.
- **The spec is immutable after planning** (PAN-1728) — the required
  `plan-integrity` verification check (`cloister/plan-integrity-run.ts`) fails
  any change to `.pan/specs/<…>-<ISSUE>-*.xbrief.json` beyond five lifecycle
  fields: top-level `status`, `plan.status`, `plan.updated`, `plan.sequence`,
  `xBRIEFInfo.updated`. A new spec writer that touches anything else must make
  a finalize commit with a valid `Plan-Finalized: <sha256>` trailer
  (`xbrief/plan-finalized.ts`) or every open branch fails verification. For a
  polyrepo `pan_records.repo` project, finalize makes that commit in the nested
  plan-home repo, not the wrapper.
- **The stall sweeper is not scheduled** — PAN-3917 W4 (`94255f055fe`) cut the
  only call site of `runStallSweeperPatrol` (`cloister/stall-sweeper.ts`); it
  runs only in tests. Live parked-row readers are `pan parked` and
  `/api/velocity` (both via `parked/resolver.ts`) and `/api/parked`
  (`routes/parked.ts`, its own derivation). Anything added to sweeper output
  has no live emitter until the sweeper is rescheduled (operator decision).

- **Session Vault WIP capture runs in the Stop hook** (PAN-4329) — `pan vault save --hook`
  now builds a temp-index commit, bundles and uploads per turn. Never touch the user's
  index/worktree/stash (temp `GIT_INDEX_FILE` seeded from a *copy* of the real index —
  an empty one drops force-added ignored files), async `execFile` only, and skip when the
  (base, tree) pair is unchanged.
- **The conversation transcript watch is per-viewer, not global** — `watchConversation`
  (`dashboard/server/services/conversation/watch.ts`) starts only inside a `/ws/rpc`
  `subscribeConversationMessages` subscription (`ws-rpc.ts` `streamClaudeTranscript`,
  `Effect.acquireRelease`). Background work that must react to transcript growth (Session Vault
  auto-settle, PAN-4307) needs its own poller; ended conversations never stream and load over
  HTTP `/messages`. An open stream also re-resolves its file on a timer (5 s for Claude,
  30 s for full-parse harnesses), so a session rotation without a write-door notice still
  switches the view (PAN-6558).
- **The first subagent listing after a restart is a cold full read** — `sharedHumanInputScanner`
  (`conversation/subagents.ts`) starts empty in each server process, so the first
  `listSubagentSummaries` for a transcript reads every subagent transcript from byte 0 on the
  main thread (3.29 GB for conversation 4130). `streamClaudeTranscript` does not await it
  (PAN-6467); anything else that awaits a first listing inherits the stall.
- **Vault git `casRefs` publishes every untracked object in the clone** — `casRefsSerialized`
  (`src/lib/vault/store/git.ts`) runs `git add -A -- .`, so objects left untracked by an
  earlier failed settle ride along with the next successful ref write. Anything that must
  not publish stale objects (key rotation, re-join after rotation, PAN-4333) has to drop
  them first with `discardUnpublished()`. Also: vault ref names are HMACs under the vault key, so a new key renames
  every ref, and `settle` mints a truncated record when an owned record's ref is absent.

- **The whole-document settings save is lossy** — `saveSettingsApi` →
  `writeYamlConfigPreservingComments` (`src/lib/settings-api.ts`) replaces
  `workhorses`/`roles` wholesale (API keys are masked on read and env-only keys are
  never written back, PAN-5695/5746), drops `tts.summarizer.batch_window_seconds`
  and `memory.features.knowledge_index`, and copies project `.pan.yaml` values into the
  global file. Writers that must touch only named keys use a path-scoped
  `parseDocument` + `setIn` edit instead (PAN-4400 model presets).

- **`Effect.forkChild` inside a request handler never runs** (PAN-4432) — in Effect
  4 (still in `4.2.2`) a `forkChild` child is scheduled, not started, and is
  interrupted when its parent fiber exits. A route handler that forks work and then
  returns its response kills that work before it starts, silently: no exit, no log.
  `routes/webhooks.ts` did this from the Effect 4 upgrade until PAN-4432, so no
  GitHub webhook handler ran (CI relay, review auto-start, post-merge, CI chip).
  Background work from a route uses `void work().catch((err) => console.error(...))`
  (`routes/hooks.ts`, `routes/resources/snapshot.ts`); use `Effect.forkDetach` only
  where the work must stay inside the Effect runtime.
- TanStack `rowVirtualizer.measure()` (virtual-core 3.17.11) clears cached sizes
  but re-reads no element; a row whose height did not change gets no
  ResizeObserver callback, and `resizeItem` caches only a changed size. So in
  `chat/messagesTimeline/MessagesTimeline.tsx` never call `measure()` or put
  volatile data (width) in `getItemKey`: rows fall back to estimates and overlap
  (PAN-4497). Re-read mounted rows with `resizeItem` over `elementsCache` instead.
- **Cost and session-index writers copy fields by explicit list** — a new
  field on a cost event or a `sessions.json` line is silently dropped unless it
  is added to every copy: `normalizeSessionEntry` (`session-history.ts`),
  `toCostArchiveEvent` (`overdeck/infra.ts`), `toCostEventRow` and
  `COST_EVENT_COLUMNS` (`overdeck/cost-batch.ts`, shared by `record()` and
  `recordAll()`), the `recent()` mapper (`overdeck/cost.ts`), `insertCostEvent`'s column list
  (`overdeck/cost-sync.ts`), and both `toOverdeckCostEvent` copies
  (`costs/reconciler.ts`, `costs/sync-wal.ts`). `cavemanVariant` was lost this
  way. A new `cost_events` column also needs the init SQL plus a
  `runSchemaTopUp` ALTER in `ensureRuntimeIndexesSync` (PAN-4259).
  `cost_events` inserts and updates are rolled up into `cost_issue_rollup` by
  the `cost_issue_rollup_*_v1` triggers (`overdeck/cost-issue-rollup.ts`,
  PAN-4724), so a new writer needs nothing there. A new *aggregated* column or a
  changed grain needs a `_v2` install. Deletes are rolled up too
  (`cost_issue_rollup_ad_v1`, PAN-7841): `costs/double-count-correction.ts` is the
  first code that deletes `cost_events` rows. The same writes are also rolled up into
  `cost_session_rollup` by the `cost_session_rollup_*_v1` triggers
  (`overdeck/cost-session-rollup.ts`, PAN-6436), which include a delete
  trigger. They are also rolled up into `cost_agent_rollup` by the
  `cost_agent_rollup_*_v1` triggers (`overdeck/cost-agent-rollup.ts`, PAN-6484),
  which include a delete trigger.
- **Every `cost_events` dedup lookup must hit an index** — `cost_request_id_idx`
  for `request_id`, `cost_source_file_idx` for `source_file`. An unindexed
  lookup scans about 1M rows inside `BEGIN IMMEDIATE` and starves the
  dashboard (PAN-6201).
- **The Claude Code cost hook appends to `events.jsonl` without archive dedup** —
  `appendCostEvent` (`costs/events.ts`) appends unconditionally, and
  `GET /api/costs/summary` sums usage-ledger rows without a request-id
  dedup, so a hook line for a request the backfill already archived is counted
  twice. Only `CostArchiveLive` (the `CostWriter` door) dedups the archive,
  through the on-disk archive key index `costs/archive-keys.db` (PAN-6437).
  `cost_events` has a UNIQUE partial
  index on `request_id` (`drizzle/overdeck/0000_overdeck_init.sql`), so an
  indexed `SELECT 1 … WHERE request_id = ?` is the cross-process check.
- **`cost_events.ts` is not always the time of the request** (PAN-7211) — the Claude Code hook stamps
  main-transcript rows with its own run time (measured: 16.8 % of output lands in another minute), and
  records a turn's last message only at the next tool call. Subagent, Codex and Pi rows carry the
  transcript time, but Codex and Pi rows arrive with the sweep, up to 5 minutes late.
- **Never load `~/.overdeck/costs/events.jsonl` with `readFileSync`** — it
  passed 500 MB in December 2026 and V8 cannot build a string over
  536,870,888 characters. Read it with `scanJsonlLinesSync`
  (`costs/jsonl-line-scan.ts`). Archive dedup keys live in `costs/archive-keys.db`
  (`createCostArchiveKeyIndex`, `overdeck/cost-archive-keys.ts`), derived only from
  `events.jsonl` and never seeded from `cost_events`, so the archive stays a superset
  of `cost_events`. Its watermark sits at the last newline-terminated line, and its
  identity (path, inode, hash of the first 4 KiB) resets it when the archive is
  deleted, truncated or replaced. No process holds every archive key in memory
  (PAN-6437). Month rotation was
  considered and rejected in PAN-6090: dedup must span every month, and
  byte-offset readers would all change.
- **`sessions.json` grows one line per tool call** — the PostToolUse hook calls
  `appendSessionIndex` on every tool call, so a long-lived conversation's index
  reaches 5–9 MB (32k lines, one session id). Readers must not re-parse it whole per call
  (PAN-5812 adds incremental readers); restart recovery reads the index's mtime as an
  activity signal, so any writer-side dedup must keep that signal.
- **`src/lib/cost.ts` still holds dead readers** (#5562) — `getDailySummary`,
  `getWeeklySummary`, `getMonthlySummary`, `generateReport` and `readIssueCosts` read
  `~/.overdeck/costs/costs-<date>.jsonl`, which nothing writes, so `pan cost
  today|week|month|report` print `$0`. Budgets in `costs/budgets.json` never get spend
  added, and `getCostsByIssue` always returns `budgetWarning: false`. Live cost reads go
  through `cost_events` (`overdeck/cost.ts` `CostResolver`, `overdeck/cost-sync.ts`) or the
  usage ledger's rows over the `events.jsonl` archive (`GET /api/costs/summary`,
  `services/cost-summary.ts`, PAN-6894). #5879 (Claude Code cost events missing from `cost_events`
  since 2026-09-19) closed on 2026-12-05 with PR #6078, so `cost_events` is again the spend source for new events.
  Every dollar figure is tokens times the API price table; nothing writes the
  `subscription-covered` marker its readers check.
- Reasoning effort resolves only through `resolveEffort` (`src/lib/agents/resolve-effort.ts`),
  which also clamps to model∩harness levels; `npm run lint:effort` ratchets new
  `?? 'high'` fallbacks and level-list copies. Clamping runs before Kimi K3
  translation (`src/lib/kimi-effort.ts`), so a Kimi model row must list canonical
  levels, not native ones, or `medium`/`xhigh` clamp wrongly (PAN-4260).
- A Claude Code transcript's modified time is not activity: Claude's
  `touchSessionTranscript` touches every running session's transcript at
  startup and then hourly, adding no record. PAN-4515 makes conversation `lastActivityAt`
  (`overdeck/conversation-list.ts`) take the last `user`/`assistant` record's
  timestamp for live rows, with the modified time only as a fallback.
  Never date conversation activity by transcript modified time.
- Claude Code writes `api-request-blob` transcript records: timestamp-less copies of
  past model requests whose `message.content` repeats old `tool_use`/`tool_result`
  blocks under `role: 'user'|'assistant'`. A reader that selects by `message.role`
  or reads any record's content sees old turns twice. Real tool calls live only in
  `type: 'assistant'` records and real results only in `type: 'user'` records; select
  by top-level `type` (PAN-5850 indexer, PAN-6640 pending-input scan, PAN-6641).
- AskUserQuestion modal = deny-reason markers: `isAskUserQuestionHookDenyToolResult`
  (`src/lib/ask-user-question-signals.ts`) treats an `is_error` AUQ tool_result as pending
  only if it contains `PAN-1520` or `surfaced to the operator`. Any hook deny that
  must NOT surface (the PAN-4514 junk guard) must omit both strings; any that must
  surface must keep one.
- A hook-denied AUQ resolves only on an operator turn: `isUserTextEntry`
  (`src/lib/ask-user-question-signals.ts`) counts `origin.kind: 'human'` records, and for
  origin-less records drops `isMeta`, `isCompactSummary` and
  `<task-notification>`/`<system-reminder>`/`<local-command` text (PAN-5802). A
  new injected-turn kind must not be `human`.
- State from before the 512 KB scan window needs its own carry: a hook-denied
  AskUserQuestion whose `tool_use` line falls before the window start can't be
  seen by the window loop at all, so `scanPendingInputs` can't resolve it by
  re-reading the window. `carriedAsksBefore` (`src/lib/pending-input-window.ts`,
  PAN-6682) runs a second, capped scan over the 16 MiB before the window and a
  per-`(path, ino, offset)` memo to avoid re-reading it every poll; a reader
  that only widens the window (instead of carrying) reintroduces the drop once
  the gap exceeds 16 MiB too.
- Text that reaches Herdr must be well-formed UTF-16 (PAN-4506) — a lone
  surrogate (e.g. from a naive `.slice(0, N)` cut through an emoji) makes
  `JSON.stringify` emit an unpaired `\udXXX` escape, and Herdr's `serde_json`
  rejects the whole request with `invalid_request: … unexpected end of hex
  escape`, silently killing a review kickoff. Use `truncateWellFormed` /
  `toWellFormedText` from `src/lib/well-formed-text.ts` for any text (a
  truncated preview, a paste payload) that is heading to a Herdr request.
- **Herdr full frames carry no terminal modes** (PAN-4557) — the first
  `terminal.frame` (`full: true`) from `terminal session observe` repaints the
  grid only; it never replays DEC private modes the app set earlier (`?2004h`
  bracketed paste, mouse, focus), and Herdr v0.9.1–0.9.5 exposes no mode state
  via `pane get`, `session.snapshot` or the stream. The browser's xterm is
  `reset()` before the snapshot, so it starts with every mode off. The fix
  forces `?2004h` into the Herdr snapshot: Herdr's attach input path
  (`apply_terminal_attach_input`) re-wraps a complete bracketed paste to the
  pane's live mode, so this is safe for panes that never enabled it. Mouse
  modes stay off on purpose (drag-select fix `5d2dafcf16d`).
- **Herdr PTY size is not the layout rect** (PAN-4582, probed on herdr 0.9.1)
  — the headless server never pushes a pane's layout rect to its PTY, and a new
  PTY copies the size of the session's FOCUSED pane (any workspace). A pane with
  a 40-row rect can run a 1-row harness. Only a `terminal session control`
  attach (`--cols/--rows`, or `terminal.resize` on stdin) sets the PTY;
  `observe --cols/--rows` never does, and observe frames stay at the observer's
  own size. One controller per terminal: a second gets `already has an attached
  client` on stderr and exits 0. `pane.split` into a shared tab halves the
  remaining rows per launch. `pane.read` nests its text under `result.read`
  (PAN-4586), not `result.text`. `HerdrApiClient.call()` returns `result`
  unchanged, so a reader must take `result.read.text`. As of 2026-11-14 three
  readers (`readHerdrPaneText` and `diagnoseDetectionFailure` in `herdr.ts`,
  `read()` in `herdr-submit.ts`) still take `result.text`, so every Herdr pane
  read is `''`; PAN-5232 tracks the fix.
- **Two runtime maps, neither replayed at boot before PAN-4522** — the read
  model's `agentRuntimeById` (`read-model.ts`, served in snapshots) booted `{}`,
  and `syncSnapshot` replaced the client's map wholesale, so a restart showed
  each agent's spawn-time `state.json` `lastActivity` until its next hook beat
  (God View drew busy issues `1h idle`). `AgentStateService` keeps a separate map
  seeded from pane `stateSince`, not from events. Its `RUNTIME_EVENT_TYPES` list
  omits `agent.channel_reply` and `agent.heartbeat_dead`, both of which write
  `agentRuntimeById` in the shared reducer. `state.json` `lastActivity` is live
  only for codex (`recordAgentActivity`, every 5 s); codex posts no
  `agent.activity_changed`, so the God View's row-stamp fallback is codex's only
  liveness signal.
- **Deploy boot preflight reads the entry bundle's text** (PAN-4541) —
  `pan reload` refuses to switch generations when `dashboardServerBootFailure`
  (`src/lib/deploy/dashboard-bundle-integrity.ts`) or `supervisorDeploymentFailure`
  report an unresolvable bare import, via `unresolvedBundleImports`
  (`src/lib/bundle-imports.ts`). Until PAN-4541 lands and the CLI running
  `pan reload` is rebuilt, that scanner is a regex that also matches comments:
  rolldown keeps JSDoc, so any comment reaching `dist/dashboard/server.js` that
  pairs from/import with a quoted word (PAN-4508's `from "custom"`) blocks every
  deploy. Even after the lexer fix, the first reload of a change runs the
  *installed* CLI, so never write that syntax in source comments.
- **`pan reload` holds the restart lock through its unbounded approval wait** (PAN-4888) —
  `src/cli/commands/reload.ts` takes `~/.overdeck/restart.lock` (`caller: 'pan reload'`),
  builds `origin/main`, activates the build (active-bundle record + primary `dist/` swap), then
  waits on the restart gate with no timeout. `pan restart` waits on the gate *before* taking the
  lock, so a waiting reload is the only lock holder that can sit for hours. A newer `pan reload`
  replaces a waiting one through per-newcomer markers (`src/lib/deploy/reload-supersede.ts`); the
  holder steps aside only after `POST /api/restart-gate/withdraw` succeeds. Holders written by an
  older CLI lack `supersedable: true` and still refuse newcomers with exit 2.
- **Most `main` commits are bookkeeping** (PAN-4618) — ~95% of commits on
  `main` are `chore(workspace)` commits touching only `.pan/**` or
  `.overdeck/memory/**`. Once PAN-4618 lands they run no `CI` workflow (only
  `no-planning-on-main`), and CI's concurrency group cancels superseded runs, so
  `main` HEAD usually has no CI run and recent runs may be `cancelled`. Main-CI
  readers decide from CI evidence, never from changed files (a mixed push runs CI
  at a bookkeeping tip): `ci-default-branch-tests.ts` skips commits without a
  decisive test run, DoD row 6 skips candidates missing a required check (or, with
  no list, a check that ran on the merge commit); its candidate list must follow
  descendants of the merge (`rev-list --ancestry-path`, PAN-6591), never only the
  first-parent line, or a merge-commit tip from `git pull --no-rebase` hides the
  green commit on its second parent; and the
  Command Deck chip uses `resolveCiHead` (`ci/project-ci-github.ts`, newest push
  run of `ci.yml`).
- **`git log --first-parent origin/main` does not list what landed on `main`** — a pushed
  `Merge remote-tracking branch 'origin/main' into <branch>` (the Flywheel's notes, a
  `git pull --no-rebase`) puts the real main line on the second parent, so every pull request
  before it disappears: 157 of 605 commits were left for the week to 2026-12-31. The readers
  `mergeCommitsSince` and `changesBetween` (`cloister/factory-release-git.ts`) and `red-main.ts`
  still read only that line. Dropping the flag is no repair either: it
  lists the inner commits of every pull request that lands as a merge commit.
- **`fetch-depth: 0` in CI fetches every branch, including `overdeck-state`** (PAN-4917) —
  `actions/checkout` with `fetch-depth: 0` pulls all ~716 heads and ~588 tags. The archived
  `overdeck-state` branch alone holds ~195k commits and ~391k trees not on `main` (main has
  ~20k commits), so a full checkout can take over 5 minutes, and `filter: blob:none` does not
  remove that cost. A job that needs history should fetch only the refs it reads. A job killed
  by its own `timeout-minutes` reports conclusion `CANCELLED`, the same as a superseded run.
  `lint-group (core)` still uses `fetch-depth: 0` (PAN-2227). On 2026-12-27 it took 38 to 62 s for
  about 1.26 GB; a `fetch-depth: 1` checkout is 391 MB, mostly media files, and takes about 12 s.
- **The transcript heartbeat exists only where `runtimes/index.ts` loaded** —
  `liveness.ts` cannot import the registry (cycle), so `registerLivenessHeartbeatLookup`
  runs as a side effect of `src/lib/runtimes/index.ts`. A process that never loads it
  (most CLI verbs) gets `null` heartbeats; on Herdr, with an empty runtime mirror and no
  tmux `window_activity`, activity then reads as the spawn time. PAN-4595 adds the import
  to `src/lib/health.ts`; `pan worker wait`/`pan lane wait` (`agents/worker/wait.ts`)
  still lack it. Verify with a Node `indexOf` scan of `dist/*.js`, not grep.
- **Herdr streams resolve `herdr` through the child's PATH** (PAN-4630) — the
  probe (`findHerdrBinary`) falls back to `~/.local/bin`, but `startStream` in
  `herdr-stream.ts` spawns the bare `herdr`. Under an `npx` dashboard PATH
  (no `~/.local/bin`) that spawn hit `ENOENT`, which reads as "controlled by
  another client; serving it read-only", then "Connection lost", plus
  `sizing attach refused` at launch. Streams now spawn with
  `herdrSearchDirs()` (exported from `select.ts`) as `PATH`. Any new `herdr`
  spawn must do the same or use the probe's resolved absolute path.
- **The internal token file wins over `OVERDECK_INTERNAL_TOKEN`** (PAN-4628) —
  Herdr and tmux servers are long-lived and every pane inherits their env, so
  an env token can be stale. Readers must read `<OVERDECK_HOME>/internal-token`
  first and use env only when no file exists; `ensureInternalToken()` seeds a
  missing file from env. PAN-4628 converts the seven readers
  (`src/lib/internal-token.ts`, `routes/agents/shared.ts`, the caveman hook
  script, the hooks). Never inject the token into a
  pane's env, and never add a reader that checks env first.
  Test consequence (PAN-4881): every test file in a Vitest pool slot shares
  `OVERDECK_HOME=<run root>/worker-<VITEST_POOL_ID>`, and mocking the
  `paths.js` `OVERDECK_HOME` constant does not move the token file
  (`getOverdeckHome()` reads env). A test that authenticates with an env token
  must `rmSync(join(getOverdeckHome(), 'internal-token'), { force: true })`
  before resetting the token cache, or a sibling file's token 401s it.
- **The idle-stack reaper's full-stack tier never matches** (found planning PAN-5621) —
  `listComposeContainers` (`cloister/idle-stack-reaper.ts`) JSON-parses `{{json .Labels}}`, which
  Docker prints as one comma-joined string, so `composeProject` is always undefined and the 2 h
  full-stack reap never runs (reported on #3050). Read labels with
  `{{.Label "com.docker.compose.project"}}` / `{{.Label "com.docker.compose.service"}}`. Also: the
  UI tier matches agents by substring (`pan-12` matches `pan-1234`); use `hasIssueToken`.
- **Docker's bridge pool caps networks without a subnet of their own** (PAN-4663) — the
  host fits ~31 of them (`DEFAULT_DOCKER_BRIDGE_POOL_LIMIT`, `docker-bridge-pool.ts`);
  past that Docker refuses "all predefined address pools have been fully subnetted".
  Every door that runs `docker compose up` for a new stack must call
  `prepareStackNetworks` (`workspace/stack-subnets.ts`, PAN-8174) first; it gives the
  stack a /26 outside the pool. Without that call the stack takes a pool slot. The daemon can refuse below that count (at 30 on the dev host,
  PAN-6748): it skips pool subnets that overlap host routes, so trust its refusal over
  the count. A stop gives a pool network back (`workspace/stack-network-release.ts`),
  which removes the containers, and the restore door creates the stack again; a stack
  on its own subnet keeps both. A compose service with neither `networks:` nor `network_mode:`
  makes Compose add an extra `<project>_default` network, so `init-perms` in
  `infra/.devcontainer-template/` sets `network_mode: none`. The renderer reads the
  template from the primary checkout (`devcontainer-renderer.ts`), so a branch's
  template edit reaches workspace stacks only after merge.
- **Bare service names collide on the shared overdeck network** (PAN-5330) —
  Compose registers a service's name on every network it joins, including the
  shared `overdeck` network, so the bare name `server` resolves to every
  running stack's server, not just this one's. The template gives `server` a
  `devnet`-scoped alias (`api-{{FEATURE_FOLDER}}`) for the frontend to proxy
  to instead.
- **The dashboard snapshot is the `current` cycle, not every issue** (PAN-4717) —
  the read model feeds `issuesRaw` from `IssueDataService.getIssues()` with
  default options, and `computeIssues` drops canonical `backlog` and `canceled`
  rows (Linear Backlog/Triage/Canceled, GitHub `backlog`/`icebox`/`canceled`
  labels). Closed issues older than `issues.closedWindowDays` are also absent.
  Opening the drawer fires `backfillIssue` (PAN-3659) through
  `subscribeIssueEvents`, which hydrates aged-out closed issues via `issues.delta`
  on the global stream, but it is a no-op for rows the poll holds and the cycle
  filter drops, and `resolveMissingIssue` memoizes failures for the process
  lifetime. A drawer for such an issue shows `Issue details` with no title.
  Never widen the snapshot to fix one view: about 14 frontend views read `issuesRaw`.
  Snapshot rows carry at most 512 description characters (`descriptionTruncated: true`, PAN-6485); read full text through `GET /api/issues/:id` (`useIssueRecord`).
- **`npx mint validate` and `npx mint broken-links` pass on `main`** (PAN-4779 and PAN-5483
  fixed both). What broke them: bare `<word>` tags in prose (MDX reads an unescaped `<word>` as
  a JSX open tag unless it is in backticks), unquoted frontmatter `description` values
  containing `: ` (invalid YAML), an `import ... from "react"` line in a snippet (Mintlify
  pre-injects React hooks, so the import itself is the parse error), and relative links to
  repo files that `.mintignore` excludes from the docs site. `mint validate` never checks
  `docs.json` keys: an unknown key passes silently. `npm run lint:docs` catches only `$` in
  prose and `<` before a digit, not `<word>` in prose or any of the others above.
- **Merge-train AC lookup roots** (PAN-1696, PAN-3165, PAN-4799) — batch members
  are unmerged, so their specs are never on `main`; `memberSpecRoots`
  (`services/uat-member-spec-roots.ts`) orders batch worktree → feature
  workspace → project root. Do not collapse it back to one root.
- **Two tmux oracles answer conversation liveness.** The lifecycle patrol reads the
  runtime census (`list-panes -a`, `src/lib/runtime-census.ts`); the conversation
  list's repair reads `list-sessions` + `conversationHarnessAlive`
  (`src/lib/overdeck/conversation-liveness.ts`), and home's
  `GET /api/machines/conversations` sync runs that repair on a linked machine. When
  they disagree a row flaps active/ended every tick (PAN-4739, Fly VM). Any new
  writer of conversation status must decide through the conversation-liveness door;
  the patrol now confirms through it before ending a row. On the Fly VM the census
  disagreed because tmux without a UTF-8 locale prints `-F` tabs as `_`: any new
  multi-field `-F` reader must pass `-u` (see `listAllPaneRecords` in `src/lib/tmux.ts`).
- **DoD gate: a failed forge read is not absence** (PAN-4821) — `fetchIssuePullRequest` returns
  `{ pr: null }` for "no PR" and `{ pr: null, error }` for a failed read. The DoD verdict rows must keep
  them apart: absence may be waived (tracker-closed settlement), a failed read may not. The strike path
  waives no missing review (PAN-8472).
  Never cache an `error` response in the PR-tab cache, and never collapse a read error to `null`.
- **The supervisor restarts any dashboard it watches** (PAN-4861) — `dist/supervisor/server.js`
  (port `dashboardApiPort + 1`) runs `pan restart --dashboard` after 3 failed `/api/health` polls
  and has no "stopped on purpose" state. Anything that stops a dashboard and wants it to stay
  stopped must stop the supervisor first, as `pan down` does (`stopSupervisorUnitIfActive()`,
  else `stopSupervisorProcess()`). The SSH helper's managed stop (`src/lib/anywhere/ssh/helper.ts`)
  follows this rule after PAN-4861.
- **One-host two-dashboard tests: pull adopts into the owner's checkout** (PAN-4774) — `resolveTarget`
  (`src/dashboard/server/services/vault-continue.ts`) prefers the record's saved `cwd` when it exists,
  and on one host the owner's checkout exists for the puller too, so a WIP bundle is never applied
  (`isWipPresent` is true). A test proving "pulled with uncommitted changes" must adopt elsewhere.
  Also keep test `OVERDECK_HOME`s short: `${OVERDECK_HOME}/sockets/pty-conv-<name>.sock` over ~107
  bytes makes the PTY supervisor exit and kills the harness.
- **werift reads one TURN URL** (PAN-4862) — werift 0.25.1 `parseIceServers` keeps only the first
  `turn:`/`turns:` URL, and a blocked UDP allocation falls back to TCP only after ~6.35 s, while
  `setLocalDescription` waits for gathering. Passing Cloudflare's list as-is (UDP first) makes the relay
  route miss its 10 s budget on UDP-blocked networks. The relay route's list goes through
  `relayIceServers` (`src/lib/anywhere/channel/relay-ice-servers.ts`: TLS 443 first, no STUN) on both ends.
  The Shared Sessions host hub (`src/dashboard/server/sharing/peer-hub.ts`) does not reorder: it passes the
  share Worker's TURN list to werift as-is, so its relay path has the same UDP-blocked exposure.
- **werift internals in `rtc-duplex.ts`** — `dropQueuedMessages` reads `channel.sctp.dataChannelQueue` of
  werift 0.25.1 (PAN-6220); a werift upgrade must keep the guard test in `rtc-duplex.test.ts` green or move
  the fix.
- **Fly VMs and SSH hosts must run home's exact `pan` version from npm** (PAN-4882) —
  `provisionFlyMachine` (`src/lib/anywhere/fly/provision.ts`) runs `npm install -g @overdeck/core@<home
  version>` and throws `version-mismatch` when that fails; the SSH-machine add answers 409
  `version-mismatch`. Both pin to home's version, not npm `latest`, so a newer `latest` is harmless (PAN-4882
  ran on home 0.73.0 with `latest` 0.73.1). Only a deployed version not yet on npm breaks both until it is
  published: `add-fly` (without `--image`) and `add-sprite` then refuse before they create anything
  (`askNpm`, PAN-8413), and the SSH texts say so. Live checks then need a branch image built from the
  deployed commit, given with `--image`.
- **`npx @overdeck/core <verb>` depends on bin aliasing** (PAN-4480) — npm's
  `get-bin-from-manifest.js` runs a multi-bin package only when every `bin` value is the same file
  (or one bin is named `core`). `package.json` maps `overdeck` and `pan` to `./dist/cli/index.js`, so
  the zero-install `npx @overdeck/core join <CODE>` on the share invite page works. A bin with a
  different target breaks it with "could not determine executable to run".
- **A PATH scan inside an `npx` process finds a `pan` the user's shell does not have** (PAN-7056) — npm
  puts `~/.npm/_npx/<hash>/node_modules/.bin` first on that process's PATH, and the dashboard it
  starts inherits it. Ignore segments that end in `node_modules/.bin` before you judge what the user's
  shell can run.
- **Fixture PIDs reach the real `process.kill`** (PAN-4925) — code such as `src/lib/smee.ts`
  `stopSmeeProcess()` probes and signals the PID it reads from a pidfile. A test that mocks
  `node:fs` to return a fixture PID (`'12345'`) but does not spy `process.kill` sends a real
  SIGTERM to whatever holds that PID on the host. On CI the vitest fork running the test held it,
  so the worker killed itself: "Worker exited unexpectedly", every test green, and the file
  missing from the `✓ root <file>` list. Spy `process.kill` in any test whose code under test
  signals a fixture PID. 39 test files carry literal PIDs without a `process.kill` spy; most only
  use the PID as data, but none were audited.
- **The access-token snapshot is per process** (PAN-4930 planning) — `verifyAccessToken` and
  `listActiveRecordsOfKind` (`src/lib/access-tokens.ts`) read an in-memory snapshot that only the dashboard
  fills (`startAccessTokenRefresh`, every 5 s). A CLI process (`pan kill`, `pan start`) sees zero records
  unless it calls `refreshAccessTokens()` first (as `pan mcp serve` does) or reads the file with
  `listAccessTokens()`. `verifyAccessToken` also writes `lastUsedAt`, and `mutate` serializes writes only
  within one process, so a CLI write and a dashboard `lastUsedAt` write can lose each other.
- **Self jobs see only the identity env they are given** (PAN-4937 planning) — a self route's `pan` job
  (`src/dashboard/server/services/self-jobs.ts` `selfJobEnv`) has no `$TMUX` and drops every inherited
  identity variable. `pan handoff self` finds its source through `OVERDECK_AGENT_ID` (`src/lib/conversations/current.ts`)
  and `pan task claim` records `OVERDECK_CLAIM_ID || OVERDECK_AGENT_ID || cli-<pid>` (`src/lib/xbrief/claim-check.ts`),
  so a job for a conversation needs `OVERDECK_AGENT_ID=<tmuxSession>` like the conversation's own launcher, or
  handoff fails and the claim is a `cli-<pid>` that `probeHolder` treats as dead. Work agents have no conversation
  row (only `*-review` role runs do), so `pan handoff self` refuses them.
- **MCP SDK clients require the advertised `resource` to share the origin they called** (PAN-4945
  planning) — `@modelcontextprotocol/sdk` 1.30.1 `selectResourceURL` (`client/auth.js:344-357`) throws
  unless `checkResourceAllowed` finds the protected-resource metadata's `resource` on the same origin as
  the `/mcp` URL the client used. Any OAuth issuer for `/mcp` must be derived from the request's host
  (checked against `getTrustedOrigins()`), never a fixed `127.0.0.1`. A stock SDK client also requests
  every `scopes_supported` value at once (`auth.js:229`) and may send no `state` (`auth.js:732`).
- **The MCP OAuth routes answer any direct caller, LAN included** (PAN-6283 planning) — `/oauth/mcp/*`
  is outside `/api/` (`isGatedPath`), and the dashboard binds `0.0.0.0`, so a LAN host can register and
  authorize without a trusted origin. `publicClientIp` answers `unknown` for every non-Funnel, non-relay
  request, so locality must come from `isTrustedLocalCaller`, never from `ingress === null`. On a
  dashboard that runs in a container even `isTrustedLocalCaller` accepts any attached-network peer,
  whichever client it forwards for (PAN-5810), so it does not prove "this machine" there (PAN-7030).
- **2026-07-28 MCP clients probe `/mcp` first and expect a 400 from us** (PAN-6291 planning) — claude.ai
  sends `server/discover` with `MCP-Protocol-Version: 2026-07-28`; SDK 1.x (1.30.1 to 1.32.2) supports
  only up to `2025-11-25`, so the transport answers 400 (-32000) and the client falls back to
  `initialize`. That 400 is correct, not a bug. Only SDK v2 (`@modelcontextprotocol/server`, PAN-5082)
  serves `server/discover`. Don't answer the probe 200 by hand.
- **One merge path per feature (PAN-4970)** — the UAT reconciler drops features
  `mergePathOwner` (`src/dashboard/server/services/merge-path-owner.ts`) assigns to the
  per-PR train from its ready set before it ever assembles a batch; any new merge path
  must ask the same function, or batches churn (30 generations invalidated in a day was
  the original symptom, caused by the per-PR scheduler and the batch reconciler both
  claiming the same unheld, gate-approved PR).
- **Single-repo GitLab projects never auto-merge** (PAN-5965 planning; split to PAN-6075) — the
  per-PR scheduler skips them (`auto-merge-scheduler.ts`) because a GitLab approval is not bound
  to a head. Polyrepo projects auto-merge through `merge-set-gate.ts` (PAN-6070) only when their
  config sets `auto_merge_polyrepo: true`, keyed by the merge-set head `sha1(reviewed anchor)`; `batchWindowAppliesToProject` still excludes GitLab and
  polyrepo from auto-promote, so their batches wait for the operator; `OVERDECK_DISABLE_AUTO_MERGE=1`
  stops all of it server-wide.
  `perPrTrainActiveForProject` (`merge-path-owner.ts`) is the project-level answer; any
  UI copy that promises automatic merges must ask it, not the project's `mode`.
- **Claude Code variadic flags swallow a positional prompt** (PAN-4932 planning, Claude Code 2.1.293) —
  `--allowedTools <x> "prompt"` reads the prompt as another tool name (`claude -p` then fails with
  "Input must be provided"); `--mcp-config <configs...>` is declared variadic the same way in `claude --help`. Launchers that end with `"$prompt"` must
  emit the equals form (`--allowedTools=mcp__overdeck`, `--mcp-config=<path>`) or put another flag
  between. Two equals-form `--mcp-config=` flags both load.
- **Worker waits restart their startup grace on every call** (PAN-4938 planning) — `waitForWorkerReport`
  (`src/lib/agents/worker/wait.ts`) takes `startedAt = now()` per call and counts a death or idleness only
  after `startupGraceMs` (default 60 s) has passed in that call, unless it saw the worker alive. A caller
  that waits in chunks shorter than 60 s (the 50 s MCP wait chunks) never sees a dead worker die: every
  chunk answers `timeout`. Chunked callers pass `startupGraceMs` from the worker's launch time
  (`worker.json` `startedAt`, or a stand-in's `createdAt`). PAN-4938 moves the stand-in wait helpers from
  `src/cli/commands/worker-remote.ts` to `src/lib/agents/worker/wait-any.ts`, because server code never imports `src/cli/`.
- **Codex blocks un-annotated MCP tools** (PAN-4933 planning, Codex CLI 0.159.0) — an MCP tool without a
  `readOnlyHint` annotation needs approval: under `approval_policy = "never"` the call fails with "MCP tool call
  requires approval, but approval policy is never" (observed through `codex exec`), and under `on-request` the TUI
  would prompt (inferred; `codex exec` forces `never`), which wedges an unattended agent. Overdeck's read tools carry `readOnlyHint: true` and its write tools `readOnlyHint: false` (PAN-6237), so write calls still need approval and a server Overdeck provisions into a Codex
  `config.toml` must set `default_tools_approval_mode = "approve"` in its `[mcp_servers.<name>]` table. Codex
  refuses the whole config (the agent never starts) if that key holds anything but `auto`, `prompt`, `writes` or
  `approve`; unknown keys in the table are ignored.
- **ACP agents spawn stdio MCP servers from `session/new` and `session/load`** (PAN-4934 planning probe) —
  opencode 1.18.31 and kimi 2.0.2 both start a stdio `mcpServers` entry, pass its `env` array, keep the
  inherited `PATH`/`HOME`, and call `initialize` then `tools/list`, on a new session and on a load. Both
  advertise `mcpCapabilities: { http, sse }` too. The ACP host's `mcpServers` field
  (`src/lib/acp/session-runtime.ts`) carries the `overdeck` server read from the host's `--mcp-config`
  (PAN-4934); before that it was always `[]`.
- **Work agents have no `conversations` row** (PAN-4943 planning) — `spawnRun` registers one only for
  specialist roles or `registerConversation: true` (`src/lib/agents/spawn.ts:259`); a work agent
  (`agent-pan-<n>`) has none, and `agent-pan-<n>-review` appears only once review starts. Anything keyed
  on "the agent's own conversation" (PR links, the PR sync sweep, `getConversationByName(agentId)`) finds
  nothing for a work agent; PR watches therefore carry their own key and baseline.
- **Phone-app releases need the operator's sign-ins and the Mac rig (PAN-4841)** — store builds
  come from `apps/mobile/scripts/build-android.sh` (upload key in `~/.overdeck/secrets/`, never in
  the repo) and `apps/mobile/scripts/build-ios-on-rig.sh`. iOS archives and uploads run on the Mac
  rig inside a console Terminal session (`open -a Terminal <file>.command`), because SSH sessions
  cannot unlock the login keychain for codesign; the upload uses the Xcode Apple ID session, not
  App Store Connect API keys. `connect.overdeck.ai/healthz` `apns:true`/`fcm:true` only means the
  secrets parse; a delivered push is the proof. Steps and store facts: `apps/mobile/RELEASE.md`.

- **Which harness takes a changed MCP tool list in a running session** (PAN-8349 planning probes, 2026-12-31) — a stdio
  server added a tool, sent `notifications/tools/list_changed`, and the added tool was then called in the same session.
  Works: Claude Code 2.1.358, Antigravity 1.6.7, OpenCode 2.7.0 (the tool is found with `search` inside its `execute`
  tool), Kimi Code 2.12.0 over ACP for models with the `dynamically_loaded_tools` capability. Does not: Codex 0.180.0
  (its `mcp_tool_list_changed` feature is "under development" and off; with `--enable` it works;
  `config/mcpServer/reload` does not help a running thread) and Grok Build 1.0.122 (`use_tool` answers "Tool not
  found"). A re-read is no proof of use: Kimi re-reads for every model, but tells a model without that capability
  (`kimi-for-coding-highspeed`) not to call the added tool. A stopped and resumed Codex thread reads the new list.
- **A running `pan mcp serve` is old code after an update** (PAN-8349 planning) — it froze its tools at start, and
  sessions keep processes of both `.pan-reload-generation-a` and `-b`. A new list and a new tool's `run` can come only
  from the dashboard. `POST /mcp` answers 406 unless `Accept` names both `application/json` and `text/event-stream`;
  `createFetchDashboardApi` sends only the first.
- **Launch-context tools block keys on the MCP gate** (PAN-4935 planning) — the managed launch context ends with
  an "Overdeck tools" (MCP) or "Overdeck commands" (`pan`) block chosen by `overdeckMcpEnabledFor`, the same gate
  `prepareClaudeOverdeckMcp`/`prepareCodexOverdeckMcp` check, computed in `claudeSystemPromptFiles`,
  `getAcpLauncherFields` and `materializeMuseContext`. A failed token mint still gets the MCP block. Context
  renderers must import the gate from the leaf `src/lib/mcp/overdeck-mcp-gate.ts`, never `agent-injection.ts`,
  which pulls in the token registry graph.
- **One budget for both the connecting wait and the channel open** (PAN-4885 planning) — `openLinkSocket`
  (`src/lib/anywhere/link-client.ts`) passed `LINK_WAIT_MS` (2.5 s) both to `waitOnline` for a `connecting`
  link and as `timeoutMs` to `openChannel` for the handshake itself. Over the public Fly route
  (`wss://pan-workspaces.fly.dev/ws/link?fly-instance=…`: TLS to the Fly edge, the instance pin, then Noise IK)
  the open misses 2.5 s often enough that two of three `pan worker run --machine fly-…` starts failed against an
  `online` link. PAN-4885 gives the open its own `LINK_OPEN_MS`; `LINK_WAIT_MS` stays the connecting wait. Callers
  that need a shorter bound pass their own `signal` to `linkFetch` (fleet search, versions: 2.5 s per link).
- **Anywhere link failures used to be silent** (PAN-5018) — `RtcTransport.onSignal` swallowed every
  error and returned silently on its drop branches, the channel listener hid `closed`/`timeout` refusals
  (and `toAcceptError` mapped any unexpected exception to `closed`), and `DirectoryClient` logged nothing.
  Now each offer logs `rtc offer from …` plus `answered`, `dropped: <reason>` or `failed at <step>`; the
  directory client logs `directory online|socket closed (<code>)|refused: …`; refusals log
  `channel refused (<code>, <mode>)`; an unexpected handshake exception has the new accept code `internal`.
  Routine lines need `OVERDECK_ANYWHERE_DEBUG=1` (`src/lib/anywhere/debug-log.ts`). After a handshake
  `timeout`/`protocol` failure the phone evicts the one peer connection that carried the channel, and only
  while it is current (PAN-5046 `dialer.evict`); evicting every connection to the machine fed a re-offer loop,
  because `RTCPeerConnection.close()` fires no `close` on its data channels and the stranded handshakes timed
  out and evicted the next, healthy connection. The dialer now ends its raw channels itself on close.
- **Link sources wired after the supervisor started** (PAN-5046) — `startAnywhere` started the
  `LinkSupervisor`, awaited the remote worker and lane followers, and only then set the link status, presence
  and route sources. A link that came online in between ran the linked syncs, whose `linkFetch` threw
  "Machine links are not running on this dashboard" (a burst after every boot, never between boots).
  `startLinkSupervisorWired` (`src/dashboard/server/services/link-supervisor-wiring.ts`) wires them first.
- **A local Auto lane pick dropped its explanation** (PAN-5006 planning) — `laneMachineResolver`
  (`src/dashboard/server/routes/lanes.ts`) returned `null` for `target.self`, so `pan lane start --machine auto`
  printed no `Auto → …` line when Auto chose this machine, and `FleetTarget` never carried `answer.rejections`.
  PAN-5006 adds `LaneLaunchResult.placement` (reason plus passed-over machines); `machine` keeps meaning
  "null = runs here", because `handleLaneLaunch` follows a lane only when `machine` is set.
- **Session-tree presence was tmux-only on Herdr** (PAN-5011 planning) — `deriveSessionPresence`
  (`src/dashboard/server/services/session-presence.ts`) returns `ended` when the agent id is not in a set built from
  `tmux list-sessions`. On a Herdr host that set never holds an agent, so every work/planning/strike row from
  `/api/session-trees` and `/api/issues/:id/activity` read `ended` and `SessionPanel` locked the composer. PAN-5011
  makes the backend pane authoritative (`presenceForPaneState` in `packages/contracts/src/backend-pane.ts`). Herdr
  `done` is a finished turn with the harness alive, never an exit; only `exited` (or no pane) ends a session. Other
  code still treating `done` as not-live: PAN-4666 (Flywheel `paneIsLive`), PAN-5013 (derived issue state, parked
  route, read-model `activityForPaneState`).
- A human conversation's Claude session is its current (newest) `conversation_files` locator, not the launcher
  pin (PAN-2652). Resolve it through `resolveConversationClaudeSessionId` (`conversation-claude-session.ts`), never
  `pinned ?? conv.claudeSessionId`; the pin is only the fallback for a chain head with no locator. Change the
  locator only through `setConversationClaudeSessionId`: `conversation_files` has no unique index and the cost
  ledger sums every matching row, so a raw INSERT double-counts cost, and the write door is what the open
  Conversation tab follows. The live process keeps its launched id after fork adoption, so process matching must
  include the launcher pin (`conversationRuntimeRootPids` extra ids).
- Check transcript ownership with `isConversationLocatorOwned`/`listConversationLocators`
  (`conversation-batch-lookup.ts`, PAN-5369), never `getConversationByClaudeSessionId` per
  transcript: that query has no index-backed point lookup for the orphan scan's and fork
  adoption's per-tick, per-file ownership checks, each a full `conversation_files` scan
  before `conv_files_locator_idx` existed. The orphan scan loads one `Set` of every owned
  locator per tick and re-checks a single session with the point query only right before
  adopting it.
- **Repo `.mcp.json` servers do not load in spawned Claude sessions** (PAN-5061 planning probe, Claude Code 2.1.293) —
  `claude mcp list` reports them `⏸ Pending approval`; `preTrustDirectory` writes `enabledMcpjsonServers: []` and nothing
  approves them. `--strict-mcp-config` keeps every `--mcp-config=` file (two equals-form files both load) and drops
  `~/.claude.json` user servers and claude.ai connectors. An HTTP MCP server's OAuth login is keyed by server name and URL:
  the operator's own name + URL reuses their login (`connected`); any other name is `needs-auth`.
- **`~/.overdeck.env` keys are not in agent panes on a systemd Herdr host** (PAN-5061 planning probe, key names only) —
  the dashboard process holds all of them, the Herdr server and the `tmux -L overdeck` server hold none, and a planning
  agent's shell held none. Agents still reach them through every `pan` subprocess (`src/cli/index.ts` loads the file)
  and gates spread the dashboard's `process.env`. Opt-in isolation is PAN-5065.
- **Codex 0.159.0 HTTP MCP config** — `[mcp_servers.<n>]` with `url = "…"` plus `bearer_token_env_var = "…"` or an
  `http_headers = { … }` inline table parses as `streamable_http`. `initCodexHome` provisions `type: stdio` entries and,
  since PAN-5061, `type: http` entries with a `url` (rendered as `url` + `http_headers`); any other entry is skipped.
- **`resolveGitHubIssue` means "this issue lives on GitHub"; PR lookups use `resolveGitHubPullRequestRepo`**
  (`src/lib/tracker-utils.ts`). `parseGitHubRepos` adds every project with `github_repo` except
  the exceptions below, and `resolveTrackerType` checks GitHub before `project.tracker` for every other
  tracker, so `tracker: linear` + `github_repo` with GitHub issues (PAN-2449) still resolves to GitHub.
  The exceptions (`ticketTrackerOutsideGitHub`) are `tracker: jira` (PAN-5152) and Linear or Rally with
  `status_owner: tracker` (PAN-7293): their issues live in that tracker, their PRs in `github_repo`, so a
  PR-repo lookup must call `resolveGitHubPullRequestRepo`, never `resolveGitHubIssue`. With `issues_repo`
  (PAN-8020) both answer GitHub, but two different repositories where the same number is two issues, so the
  wrong one closes somebody else's issue; `LifecycleContext.github` is the ticket. Jira writes go
  through the non-failing seam `src/lib/tracker/jira-lifecycle.ts`; other unknown trackers on write paths
  (`issue-lifecycle.ts`, `close-issue.ts` `closeViaDirect`, `workflows.ts` reset steps,
  `planning-sessions.ts`) still fall through to Linear.
- **A missing binary is expensive on macOS** (PAN-5168, PAN-5170) — libuv tries `posix_spawn` once per
  PATH entry and XNU creates a process for each try, so one failed spawn of a tool macOS lacks
  (`systemctl`, `journalctl`, `systemd-run`) leaves about ten dead `node` processes. A Linux-only tool
  call in a poller needs a `process.platform === 'linux'` early return before it spawns. Until PAN-5170
  merges, two pollers lack one: the supervisor unit check (`isSupervisorUnitFailed`,
  `src/lib/systemd.ts`, called by the restart announcer every pass) and the OOM canary
  (`readNewKernelJournal`, `src/lib/cloister/memory-pressure-patrol.ts`). `findManagedServerPid`
  (`src/lib/tmux.ts`) also calls `systemctl` unguarded, but only on conversation stop.
- **Optional host tools resolve through `src/lib/host-tools.ts`** — a poller that spawns a bare missing
  command on macOS creates ~10 processes per call, because libuv retries `posix_spawn` once per `PATH`
  entry (PAN-5168).
- **A tab open fires ~45 REST requests at once** (PAN-5178, measured 2026-11-13) — on an
  HTTP/1.1 origin (`http://localhost:3011`, or the desktop app's `http://127.0.0.1:7825`) Chromium sends at most 6 at a
  time per origin, and a few slow status reads (`/api/prerequisites` 0.8–2.1 s, uncached;
  `/api/claude-code/status` 0.5–1.4 s; `/api/flywheel/status` 0.2–1.7 s; `/api/workspace-registry`
  333 KB, 1.2 s+) hold the slots. A request issued late in the burst waits 1–2 s in the browser
  although the server answers it in under 10 ms. On HTTP/2 (Traefik, `https://overdeck.localhost`)
  nothing queues in the browser, but the burst reaches the server together and the late requests
  wait 1–1.4 s for their first byte. `/ws/rpc` sends nothing until `POST /api/dashboard/session`
  returns (`WsTransport` awaits `ensureDashboardSession`), so the snapshot waits on the same queue.
  The `getSnapshot` work itself is small: 3–11 ms in the handler, then 45–65 ms of schema
  encode, `JSON.stringify` and `TextEncoder` warm (about 90–95 ms on the first connect after a
  server start) for 1,450 issues and 1,662 agents (5.5 MB, 61% of it issue `description`). Server
  congestion during the burst is PAN-5180.
- **Semgrep's built-in agent integration needs a login** (PAN-4591 planning probe, Semgrep 1.180.0) —
  `semgrep mcp -k post-tool-cli-scan` exits 2 with "No SEMGREP_APP_TOKEN found" and starts Datadog
  tracing unless `SEMGREP_MCP_DISABLE_TRACING=true`. With `SEMGREP_SEND_METRICS=off` the MCP
  `semgrep_scan` tool always fails ("Cannot run scan with auto config when metrics are off");
  `semgrep_scan_with_custom_rule` works. The server sends `roots/list` requests, so a client that ignores
  them hangs every tool call. Semgrep writes `~/.semgrep/` unless `SEMGREP_SETTINGS_FILE`/`SEMGREP_LOG_FILE`
  point elsewhere, and reads a login token from that settings file.
- **The desktop app's embedded dashboard is not the `pan up` dashboard** (verified 2026-11-18) —
  `apps/desktop/src/server.ts` serves on `127.0.0.1:7825` (`BASE_PORT + restartAttempt % 10`, so up
  to 7834 after crash restarts), never 3011, so `pan open` and other 3011 clients do not reach it.
  When `pan up` finds an installed app (`src/cli/desktop-app-path.ts`, `findInstalledDesktopApp`)
  it launches the app, starts sidecars and returns without starting its own server; `--no-open` skips
  the app. On Linux a candidate counts only when it is an ELF file, so the `overdeck` CLI that
  `scripts/install.sh` puts in `~/.local/bin` is skipped. Several desktop controls do nothing (#5556): tray colours and badge
  (`/api/health` has no `agentCount`), the six notification switches (no caller of
  `overdeckBridge.notify`; real notifications are the frontend's web `Notification` calls), the
  Open Workspace submenu, and Launch at login on Linux (`setLoginItemSettings` is darwin/win32 only).
- **Claude Code Auto permission mode filters nothing** (verified 2026-11-18) —
  `sync-sources/hooks/events/pre-tool-use.ts` returns `allow` for every tool but `AskUserQuestion` when
  `OVERDECK_AGENT_ID` starts with `agent-`, `planning-`, `flywheel-`, `strike-`, `inspect-`,
  `sequencer-` or `conv-`; sessions without an agent id keep normal prompts. Since #5566 the
  Settings Auto description, the `pan --help` `--yolo` text and `docs/CONFIGURATION.md` say so
  too. The real guardrails are the agent `git`/`gh` PATH shims
  (`launcher-git-guard.ts`), the workspace deny rules (`claude-settings-overlay.ts`), the
  tmux-send-keys guard and the primary-checkout `--cwd` refusals; none is a sandbox. Since PAN-5754 an
  isolated Claude Code agent (any token role but `conversation`/`flywheel`) runs Bash in Claude Code's
  sandbox with `allowUnsandboxedCommands: false`, and its `--settings` deny rules hold even when this hook
  answers allow (`agent-isolation/claude-settings.ts`); operator conversations and the Flywheel keep the
  old behaviour. Since PAN-6231 a project's `.pan.yaml` cannot set `claude.permissionMode`,
  `codex.permissionMode` or `acp.permissionMode` (`stripLaunchKeys` in `config-yaml/load.ts`).
  `stripProjectSecurity` also strips `security`, `harnesses`, `computer_use`, `browser`,
  `integrations`, `agents.isolation` and `mcp.public`, so a committed `.pan.yaml` can still set any
  other `agents.*` key.
- **Any local process is the operator on the dashboard** (verified 2026-12-03, PAN-5754 planning) —
  an uncredentialed loopback peer passes gate rule 4 and always mints the root session
  (`isTrustedLocalCaller`), so an agent needs no token file: `curl -X POST
  127.0.0.1:3011/api/dashboard/session` is enough. Claude Code's Bash sandbox does not close
  this: its proxy forwards to host loopback when `NO_PROXY` is cleared, `deniedDomains` ignores
  CIDR (`127.0.0.0/8` blocks nothing), and Traefik is reachable through a Docker bridge gateway
  the dashboard trusts as a local client. PAN-5754 (#5993) narrows this while
  `agents.isolation.enabled` is on: the peer rule (`isolated-peer.ts`) marks a loopback
  connection held by a live isolation root's process tree as not local, and Traefik trust is
  withheld; a `none`-class harness can still reach it as a local caller by detaching from its
  tree with `setsid` (R-2).
  Name entries (`127.0.0.1`, `localhost`, `*.localhost`)
  are checked after DNS resolution. Other sandbox facts from the same probes: permission rules
  need `Read(//abs/path)` (a single `/` is relative to the settings file and silently matches
  nothing); `denyWrite` on a directory does not stop `connect()` to a Unix socket inside it, but
  `denyRead` masks it; `allowUnixSockets` path lists do nothing on Linux; hooks and stdio MCP
  servers run outside the sandbox; sandboxed commands get their own PID namespace.
- **The peer rule scans /proc per connection** (PAN-6136) — cost grows with the live isolated
  trees' fd count; it is coalesced and bounded (`isolated-peer.ts`, `roots.ts`), but each new
  uncredentialed loopback connection still waits for one scan that starts after it while roots
  are live.
- **Gate records from another PID namespace are judged by age, not pid** — a gate run in Claude
  Code's sandbox has its own PID namespace, so `quality-gate-admission-pidns.ts` stores the writer's
  `pidNs` and treats a foreign record as alive until the 25-minute stale bound (PAN-5754 D-17). A
  sandboxed holder that dies therefore keeps its slot until then.
- **Codex keeps `.git` read-only inside a writable root** (probed 2026-12-15, codex-cli 0.177.4) — under
  `workspace-write`, `git commit` fails with `index.lock: Read-only file system` in a standalone repo
  and in a linked worktree. Naming the git dirs in `sandbox_workspace_write.writable_roots` lifts it.
  `codexBranchPushSandbox` (`agent-isolation/codex.ts`) does that for linked worktrees only: a
  standalone `.git` would also expose `hooks/` and `config`, and Codex cannot deny a path inside a
  writable root. Since PAN-5567 `codex/thread-permissions.ts` sends `codex.permissionMode` on every
  app-server thread open. `PAN_YOLO` never reaches Codex launches.
- **Claude Code 2.1.330 asks about project tool grants even in a trusted worktree** (PAN-4242 planning probe) —
  when `.claude/settings.json` in the cwd has `permissions.allow` rules, Claude Code shows its folder-trust
  dialog ("This folder pre-approves N tool permissions … ❯ No, continue without these permissions / Yes, I trust
  this folder") unless the git repository root (the main checkout, parent of `--git-common-dir`) is trusted in
  `~/.claude.json`; trusting only the worktree (`preTrustDirectory`) is not enough. Hooks alone do not trigger it.
  Overdeck no longer copies any of the operator's settings into a workspace (PAN-8064). The dialog's options are
  unnumbered, so `parsePaneChoiceMenu` never matches it (PAN-4242 later added an exact-label match). Pane-choice
  capture now reads either backend (PAN-5681).
- **Codex failed turns live in the rollout** (PAN-5633) — a failed Codex turn is recorded as
  `task_complete.error` with `codex_error_info` (`unauthorized`, `context_window_exceeded`); a successful
  `task_complete` has no `error` key. A running app-server re-reads the shared `~/.codex/auth.json` after
  `codex login` with no restart, so a sign-in fix needs only a new message per conversation.
- **A timed-out Vitest test keeps running** (PAN-5783) — Vitest 4 rejects the test promise at its
  timeout but never stops the body, and with `retry: 1` (CI, verification) the retry re-runs
  `beforeEach`. A body that reads describe-scoped `let` fixture paths or sets `process.env` then
  writes into the retry's fixture: the cleanup `rmSync` fails `ENOTEMPTY` and the retry fails
  `EEXIST`. `context.signal` cannot guard this, because the context is built once per test and
  stays aborted across retries. Capture fixture paths per attempt and check a per-attempt flag.
  The flag only stops the next guarded call: a command already running when the timeout fires can
  still finish and read the retry's `process.env`. Real isolation needs the in-flight work to
  finish before shared env state is reused, or a separate process per attempt.
- **Import-time background work fails green suites** (PAN-6497) — a dashboard route or service
  module that starts async work at module scope runs that work in every test that imports it. Any
  console call it makes after the test file ends leaves Vitest's `onUserConsoleLog` RPC pending and
  fails the shard with `EnvironmentTeardownError`. `routes/conversations.ts` used to start the
  conversation model backfill this way. Boot work starts from `main.ts` or a `start*()` service it
  calls (`startConversationSweeps()` runs the backfill) (`docs/TESTING.md`).
- **Herdr restore residue escaped the residue reaper** (PAN-5842 planning) — a Herdr restore recreates
  every saved pane as a bare shell and drops every workspace and pane token. `herdr-residue-reaper.ts`
  only considered workspaces with an `issue` token and always kept a workspace's last pane, so a
  token-less single-pane restored workspace was never cleaned (49 panes after the 2026-12-01 reboot).
  The inventory also gave every token-less pane `role: 'work'`. Closing a workspace's last pane closes
  the workspace (verified on herdr 0.9.1). PAN-5842 detects restored shells by `/proc` start time.
- **A seeded runtime-mirror entry is not activity** (PAN-5843 planning) — at boot `agent-state-service.ts`
  seeds one mirror entry per backend pane with `lastActivity = pane.stateSince` (when the inventory first
  saw the pane) and `updatedAtSequence: 0`. `idleAgeMs`/`isIdle` take the max of the mirror and the
  transcript heartbeat, so an agent idle since before a dashboard restart reads as active at restart time.
  Display surfaces must skip `updatedAtSequence === 0` entries (PAN-5843 adds `displayIdleAgeMs`). The
  Resources agent stats also matched Herdr pane ids (`w2F7:p8`) against tmux census session names and
  cost `agent_id`s, so every row read 0; key by `paneAgentKey`, and get a Herdr root pid from
  `pane.process_info` `shell_pid` (not in `pane.list` or `session.snapshot`).
- **Claude Code spend was missing from `cost_events` between 2026-09-19 and the #5879/#5104 fix**
  (landed on main as #6078) — the committed `sync-sources/hooks/record-cost-event.js` bundle had gone
  stale: it still treated a missing `agents` table as a fresh database (the source moved that sentinel
  to `events` in PAN-3917), so every Claude Code cost insert read a migration file that did not exist
  under `~/.overdeck/` and threw; the same stale bundle had no `claude-opus-5*` price row, skipping
  Opus 5.x pricing too (#5104). The current bundle is rebuilt, uses `openOverdeckDatabaseForInsert`,
  checks the `events` table, and prices Opus 5.x correctly. Since PAN-6079 the bundle is no longer
  committed: `npm run build` writes it to `dist/hooks/`, so a source change cannot leave it stale. A `$0` row for Claude Code work at or before
  2026-12-05 may still reflect this historical gap — compare with `~/.overdeck/costs/events.jsonl`.
- **The desktop window enforces a script policy that hashes `index.html`'s inline scripts** (PAN-5759,
  `apps/desktop/src/csp-policy.ts`). `eval` or `new Function` in main-thread or `blob:`-worker code
  breaks the desktop window; `src/dashboard/frontend/tests/pan-5759-desktop-csp.spec.ts` catches it.
- **Asset recovery reloads on any failing script whose URL passes its guard** (`installRecovery`,
  `src/dashboard/frontend/src/recovery.tsx`; the `index.html` boot watchdog has a copy). A `blob:` URL
  inherits the page's origin, so a guard that compares only origin makes a CSP-blocked or revoked `blob:`
  script reload the dashboard (the PAN-5759 negative control's "Execution context was destroyed" flake).
  Both guards must check scheme as well as origin; PAN-6182 tracks that fix.
- **The snapshot cache drops issues on a large install** (PAN-6156 planning) — `saveSnapshotToCache`
  (`src/dashboard/frontend/src/lib/snapshotCache.ts`) retries a `QuotaExceededError` with `issues: []`.
  An issue list of ~5.4 MB (measured 2026-12-05) passes WebKit's ~5 MB `localStorage` quota, so the
  phone app's cache loads with no issues and `hasSnapshot` is still true. Never treat a cached empty
  issue list as "no issues" before a live bootstrap.
- **A link-mode bare close reads as a key mismatch** (PAN-6156 planning) — `initiator.ts` maps any
  responder close before message 2 to `identity-refused`, and `accept.ts` closes without a refusal when
  IK message 1 does not decrypt. A closed or replaced WebRTC connection looks the same as a wrong key.
  A real mismatch shows on the machine as `channel refused (handshake-failed, link)`.
- **Every dashboard spawn forks the ~2 GB server process** (found planning PAN-6151): on 2026-12-05
  half of main-thread CPU was `child_process.spawn`, mostly `readBranchWithGit` (three `git` per
  issue) called through `getDerivedIssueState` from timers and ~18 request routes. The server's
  single-issue door now reads the shared 5 s branch map (`src/lib/overdeck/feature-branch-cache.ts`);
  only the CLI still runs `readBranchWithGit`. Still never call that door in a loop; use the batch door
  (`loadIssueStatesForIssues`). A slow health collection holds every agent start behind
  "System health is still measuring" (`evaluateSpawnGuardrails`), so the sampler must not await
  git or forge reads.
- **Polled per-workspace readers multiply by viewers** (found planning PAN-6174): the workspace
  detail route (`routes/workspaces/workspace-data.ts`) is polled every 30 s per expanded row and
  open view, and each request spawned ~10 children (git status readers through `exec` shells,
  `docker ps`, `gh pr view`, `git stash list`, tmux). Any reader on a polled route must be a
  settled-TTL, single-flight read (`createSettledTtlPromiseCache`, `src/lib/concurrency.ts`) keyed
  by repo or issue, through `execFile`; stash lists are per common git dir, not per worktree.
  Background jobs that stamp due times from one tick (the disk collector) re-burst every cycle.
- **Indeterminate liveness means "not dead", never "exists"** (found planning PAN-6316) —
  `isConfirmedDead` treats `runtime-indeterminate` as not dead, which is right for guards that
  must not kill or relaunch. A display path that reads `!isConfirmedDead` as "a session exists"
  shows phantom sessions whenever a Herdr/tmux probe times out under load (the Plan dialog's
  status route did). Display paths need positive evidence: `alive`, a launch window, or an
  agent record that says the agent was started.
- **`logAgentLifecycle` creates `agents/<id>/`** (found planning PAN-6316) — any read path that
  logs through it for an id that never ran grows a phantom agent folder; the transcript
  resolver's failure line made ~800 of them (`agent-*-test`, `agent-*-review`, `planning-*-state`).
  Read paths log only to agent folders that already exist.
- **A successful `ConversationReadResult` has no `status`** (found planning PAN-6440) — `result(body)` in
  `src/lib/overdeck/conversation-reads.ts` omits `status` on success, so a check for `status === 200` never
  matches. `pendingConversations()` in `services/needs-you-feed.ts` made that mistake, so
  `buildNeedsYou().conversations` was always empty until PAN-6440 fixed it. Test success as `status === undefined`.
- **Unknown conversation liveness is not an empty list** (PAN-5048) — `listLiveConversationSessions()`
  returns `null` when Herdr does not answer. A reader that turns it into `[]` drops every pending
  conversation question; the pending-input feed answers 503 `liveness-unknown`, and `buildNeedsYou()`
  keeps its last successful list.
- **Only the dashboard and the deacon child wire an activity store** (`setActivityEventStoreProvider`,
  `src/lib/activity-logger.ts`). In a CLI process (`pan admin specialists done`, the verification
  worker) `emitActivityEntry` drops the entry silently. Code that may run there emits with
  `emitActivityEntryOncePortable` (HTTP append-once fallback) or journals for a patrol to announce.
  `initEventStore()` installs its own store as that provider only where none is installed (PAN-7974): in the Deacon it
  used to replace the HTTP client at every start, so its rows reached the database but no page before a restart.
- **A CSS-module class beats a Tailwind colour utility on the same element** (found planning PAN-6898) —
  both have one-class specificity and the module stylesheet comes later, so `color: inherit` in a module
  class silently greys `text-destructive`. Vitest applies no module CSS, so `toHaveClass('text-destructive')`
  passes with the bug; prove a colour with a computed-style check in Playwright.

- **A route with no snapshot unmounts on one missed health probe** (found planning PAN-7000) —
  `showFirstLoadScreen` (`src/dashboard/frontend/src/lib/connectionState.ts`) is true when
  `hasSnapshot` is false and the server reads unreachable (one `/api/health` probe over 3 s, or two
  failed `/api/version` polls). `BackendConnectionBoundary` then replaces the whole route. An e2e spec
  that closes `/ws/rpc` without seeding `pan-snapshot-cache-v1` loses its located elements under CPU
  load; PAN-7049 seeded the exposed CI specs through `seedEmptySnapshot` (`tests/fixtures/snapshot-cache.ts`). `SettingsPage` also swaps the whole page to "Error: …" when a
  background refetch fails after it loaded (PAN-7000 now keeps a loaded page mounted). Once, "Missing queryFn: '[\"settings\"]'" appeared after
  a full refresh while Settings was unmounted. Its cause is not confirmed.

- **`ColumnDivider` omits `aria-valuenow/min/max` until its owner has measured** (found planning PAN-7014) —
  `columnDividers.tsx` renders them only when `valueNow` is defined, and `ComposerResizeFrame` sets it
  from its first `ResizeObserver` callback, a frame or more after the divider is visible. A spec that
  does `Number(getAttribute('aria-valuemax'))` right after `toBeVisible()` gets `0` under load. Wait on
  `data-composer-height-restored` and read the limit and the height in one `evaluate`.

- **`GET /api/plan-usage` answers a test process with the operator's real usage** (found planning PAN-7099) —
  the dashboard on 3011 answered this loopback GET with 200 and no token, so the temporary `OVERDECK_HOME`
  does not isolate a test from it. `fetchSnapshotForCli` (`src/lib/plan-usage/headroom.ts`) is the reader
  behind the CLI headroom lines; PAN-7099 plans a Vitest guard there. Inject or mock it in tests.
- **The agent git shim refuses `git push origin main` to a test's local bare remote** (found planning
  PAN-7099) — in an agent pane 28 of 32 tests in `tests/unit/cli/orders.test.ts` fail in `gitFixture` with
  "Overdeck refused git push". The file is also quarantined, so put a proof that must gate in another file.
- **A conversation's numeric id is reused after a delete** (found planning PAN-7121) — the id in `/conv/<n>`
  and `GET /api/conversations/:id` is the SQLite `rowid` of `conversations` (`text` primary key, no
  AUTOINCREMENT), so deleting the newest row gives its number to the next conversation. Code that waits on
  a conversation must use its `name`; foreign keys use the uuid and are not affected.

- **A removed workspace folder can leave its registry row live** (found planning PAN-7130): only the
  dashboard's single-issue close-out archived the row. Automatic, bulk and CLI close-out did not, and
  `reapIssueResidue` returns before its archive step when the merge is not proven. On 2026-12-23, 184 of
  203 live issue rows had no folder. Never read an unarchived issue row as "work in flight".
- **An issue closed over 14 days ago has no cached tracker row** (found planning PAN-7130):
  `closedWindowDays` is 14 and the closed PR listing holds 100 rows, so `issueOpen` is null and no PR is
  found. A squash-merged branch stays ahead of main for good; commits ahead do not prove open work.
- **A dashboard copy's identity must not contain its version** (PAN-7119) — the supervisor's watchdog
  evicts a dashboard whose `repoRoot` differs from its own (`assertDashboardIdentity` in
  `src/supervisor/watchdog.ts` throws `ForeignDashboardIdentityError`, then it SIGTERMs the port owner).
  Every copy reports `repoRoot` = the real `OVERDECK_HOME` (`dashboardCopyWorkingDirectory`), so a
  matching identity no longer proves the same build; compare `buildCommit` too, as `pan connect` does.
- **The supervisor moves before the dashboard** (PAN-7119) — `pan restart` from a copy calls
  `moveSupervisorToCopy` after the approval gate and the lock and before the old dashboard stops. Restarting
  the dashboard first lets an old supervisor treat the new one as foreign and stop it.
- **An RPC tag the server does not know ends every stream on that socket, when the server runs Effect
  4.0.0-beta.73** (PAN-7208; Overdeck up to 0.102; a server on 4.2.2 fails only that request, PAN-4551) — its
  `RpcServer` answers with a Defect and `RpcClient` clears all entries, so `WsTransport.subscribe` retries
  forever. The phone app bundles its screens and can be newer than its server: gate a new method there on
  a capability in `GET /api/environment`, and give it a scope no narrower than its callers hold.

- **GitHub search with more than six `OR`ed keys silently finds nothing** (probed 2026-12-24, planning PAN-7137) —
  `repo:o/r is:pr "K1" OR … OR "K6"` through GraphQL `search(type: ISSUE)` works at 1 point and stays inside
  the repository, but a seventh key (a sixth `OR`) answers `issueCount: 0` with no error. Cap a joined query at
  six keys and throw above that; never read an empty answer to a longer query as "no matches".

- **In a Claude transcript the top-level `usage` misleads after an advisor call** (found planning PAN-7459) — the tokens
  are the sum of the `message` entries in `usage.iterations`, so input + cache counts the context twice and the context
  meter (`conversation/context-usage.ts`, `latestAssistantUsage` in `parser.ts`) reads about double for that turn. The
  top-level `cache_creation` split covers only the first entry. `advisor_message` entries are in no total.

- **A journal entry can miss the event store** (found planning PAN-7594) — `appendPipelineEntry` in a CLI process
  forwards the entry to the dashboard with one HTTP request of at most 1 s and no retry (`src/lib/pipeline-notifier.ts`).
  On 2026-12-27, 14 of 333 recent entries were missing, 13 of them from two issues within one hour; the cause is not
  confirmed. The Activity feed folds the store, the issue state reads the journal, so the two can differ. Never treat a missing `pipeline.journal` event as proof that something did not happen.

- **An undici 8 `Agent` breaks Node 22's own `fetch`** (probed planning PAN-7806) — `src/lib/github-quota/connection.ts` and
  `local-door-client.ts` pass an npm undici `Agent` as `dispatcher` to the built-in `fetch`. With undici 8 every such call fails
  with "invalid onRequestStart method"; 6 and 7 work. The npm major must match what the lowest supported Node accepts.
- **js-yaml 5 reads settings files differently** (probed planning PAN-7806) — an empty file throws, `<<` is not merged, a date
  stays text, and there is no default export. The YAML files of this repository load the same, so our tests would not show it.

- **Commander 15 refuses extra arguments, also from our own server** (probed planning PAN-7812) — a row in
  `self-cli-verbs/` whose `positionals` is higher than the command takes makes that verb fail for every isolated agent.
- **inquirer 14 types accept any prompt `type`** (probed planning PAN-7812) — `type: 'list'` compiles and throws at
  runtime, and Ctrl+C throws `ExitPromptError`. Ask only through `src/cli/prompt.ts`, once PAN-7812 has landed.
- **No config import under Vitest's `globalSetup`** (PAN-7471) — with `experimental.fsModuleCache`, loading
  `effect` there throws, so a `catch` around `await import('../config-yaml/load.js')` silently returns defaults
  (the gate queue counted 2 slots instead of the configured number). Gate code reads `config.yaml` through
  `src/lib/cloister/quality-gate-settings.ts`, which loads no config module graph.
- **Keys into a pane** (PAN-8345 planning probe, Herdr 0.9.1): Herdr's `pane.send_keys` refuses `C-m` (`invalid_key`);
  press `Enter`. `tmux send-keys` into a dead pane exits 0. An agent at Claude Code's plan menu is `blocked` in Herdr,
  so `deliverAgentMessage` is refused there; feedback goes into the menu's last row by paste. The number of rows in
  that menu differs between versions and modes, so pick a row by its label.

- **`pan` in an agent asks the dashboard first** (probed planning PAN-8445) — with `OVERDECK_AGENT_TOKEN_FILE` set, every verb is posted to
  `/api/self/cli` (`src/cli/isolated-forward.ts`), and a 403 ends the CLI. The fence of a managed bot refuses that route. So `mcp serve`
  has to stay out of the forwarded verbs (PAN-8445): when it was forwarded, bots had no Overdeck tools, and tests with stand-ins did not show it.
- **Managed bots answer only in a primary dashboard** (probed planning PAN-8445) — with `OVERDECK_DISABLE_DEACON=1`, as in the Playwright
  fixture, messages are stored and never answered. A test home can be a primary without the cleaners for the whole computer: `cloister.toml` with
  `[startup] auto_start = false`.

<!-- last-verified: 2026-11-04 -->
