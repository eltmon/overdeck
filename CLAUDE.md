# Overdeck CLI - Development Guidelines

> **Note:** Universal and dev-scope engineering rules (async tmux, no execSync in server, fake timers, worktree/stash discipline, Karpathy rules, …) live in [`sync-sources/rules/`](sync-sources/rules/) and reach managed sessions through explicit launch context; `pan sync` updates only Overdeck-owned context artifacts. This file holds only project-specific essentials; everything else is one link away.

> **Knowledge bundle (OKF):** Project knowledge lives in the OKF bundle at [`../overdeck-knowledge`](../overdeck-knowledge) (remote `eltmon/overdeck-knowledge`), pointed to by [`.okf.yml`](.okf.yml). Use `/okf extract "<query>"` to pull cited context and `/okf author`/`/okf sync`/`/okf study` to maintain it. Edit through `/okf author`; the upstream viewer does not preserve YAML formatting losslessly. The bundle is still OKF v0.1 (migration: PAN-4410), so `/okf sync` finds nothing to update; use `/okf study "<focus>"`.

**Overdeck stores no status it can derive: state is what git, the tracker, the PR, and the terminal backend say.**

## Engineering Philosophy

- **Deliver complete features.** Partial implementation of an issue is zero value; don't signal done until all of it is done.
- **JSONL session files are sacred.** Never delete/truncate `~/.claude/projects/*/*.jsonl` — irreversible conversation history.
- **Commit and push when working on main.** Finish a coherent change, verify it builds, commit, push — unpushed local commits cause divergence against the pipeline's merges.

## Critical Operational Facts

- **Terminal backend:** Herdr is the default. Launches require its binary and session socket and never fall back to tmux. On macOS and Linux, the dashboard installs a missing Herdr at startup for the default home with Herdr selected (except root, peer dashboards, CI and Vitest). Home's **Set up** uses the `pan sync` update policy. Only a confirmed stop of the default home's server permits an update from Home. `pan install` and `pan sync` manage the binary, `~/.config/herdr/config.toml` (`resume_agents_on_restore = false`), the `<session>-herdr.service` unit and pilot integrations. `pan doctor` fails if selected Herdr is unavailable. Select tmux with `terminal.backend: tmux`. Legacy tmux agents live on `tmux -L overdeck`.
- **Dashboard runs Node 22 dist only — never Bun, never tsx** (`@lydell/node-pty` + circular ESM). `pan up`/`pan reload` handle it; after server changes run `npm run build` first.
- **Releases:** always `pan release stable --version X.Y.Z`, then push main + tag. Never manual tags, `npm version`, or `--no-verify`; hooks enforce it.
- **Deep-wipe** (`POST /api/issues/:id/deep-wipe`) destroys workspace, branches, and tracker state irreversibly. Never call it — or any destructive HTTP request — speculatively.
- **Issue tracker:** GitHub Issues (`PAN-<n>` = `eltmon/overdeck#<n>`), not Linear. Issue→project resolution reads `issue_prefix` in `projects.yaml`.
- **`pan start <id>`** is the paved road: plans if unplanned (`--plan interactive|auto|skip|inline`; an `XS` issue defaults to `inline`, one session that plans and builds), then starts work. `pan plan` is plan-only. Verify flags with `pan <verb> --help`.
- **Workspace creation UI:** the project switcher's New workspace item and the Workspaces section `+`, command-palette action, and per-project button navigate to `/workspaces/new`; project-scoped entry points preselect with `?project=<key>`. Project creation UI is the Add-project dialog: a modal from the project switcher's Add a project, command palette, workspace-page chips and HomePage button; `/projects/new?mode=clone|existing|new` renders the same dialog as a page; see [docs/WORKSPACES-AND-PROJECTS.md](docs/WORKSPACES-AND-PROJECTS.md) "Creating a project".
- **Project creation is one core, two halves:** `src/lib/projects/create.ts` resolves (read-only, safe per keystroke) and `create-perform.ts` writes (clone/init, register, `finishProjectSetup`). CLI and dashboard both go through them — never a second registration path. Failures are typed (`create-errors.ts`); a partial registration is repaired with `pan project finish-setup <key>`, never by cloning again. Details: [docs/WORKSPACES-AND-PROJECTS.md](docs/WORKSPACES-AND-PROJECTS.md).

## Project Structure

- **Stack:** TypeScript, Node 22+, React dashboard, SQLite, Effect.js. Package manager: Bun (19 workspaces incl. `packages/contracts`, `packages/effect-acp`, `apps/desktop`).
- **Build:** `npm run build` (tsdown + Vite). **Dev:** `npm run dev`.
- **Quality gates:** per item, run only `npx vitest run <the test files you touched>`, in the background, and go on with the next item. Before `pan done`, run once: `npm run lint:changed` (ESLint on the files changed against `origin/main` plus the cheap repo guards; it skips `lint:effect-diagnostics`, `lint:skills` and `lint:slash-commands`) and `npm run typecheck`; the verification gate runs the type-check again. `pan done` itself runs `npm run test:related`: the test files you changed and the tests nearest to your changes, at most 100 per suite. Before it, run by name only what that command leaves out: tests that read a changed file instead of importing it, Playwright specs and `*.slow.test.ts` you touched. Run the command yourself before `pan review request` or before you open a pull request by hand. The full `npm run lint` is optional: CI's required `lint` check runs every step of it on the PR head. Then `pan done` runs the contract checks in `scripts/contract-gates.json` whose paths your branch touches (telemetry docs, React Compiler baseline, slash-command manifest, HTTP route lists, dashboard route guards, delivery call-site audit, hook bundles, related tests) and refuses before it pushes if one fails; add a row there when you add a repo-wide contract test. Never run the full `npm test` on the host: it runs once, on CI, against the PR head, and a red CI test job returns as verification feedback (`verification.tests`, PAN-3965 — [docs/PIPELINE-GATES.md](docs/PIPELINE-GATES.md)).
- **Workspaces** are git worktrees at `workspaces/feature-<issue>/` with their own `bun install` — never symlink node_modules.
- **Planning artifacts** (drafts, specs, continues, orders, notes, backlog sequence) live under `.pan/` in the project repo (or the configured plan-home repo for polyrepo projects), committed on the feature branch (per-issue) or on main in the plan home (orders, notes, backlog sequence) when the project allows it (`commit_project_artifacts`, PAN-6945; otherwise they stay uncommitted).

## Key Invariants (one-liners)

- `sessions.json` is the append-only session index (only an explicit operator reset may truncate it); there is no `session.id`; close-out prunes caches, never state or transcripts. Entries carry the transcript's absolute path, recorded at session start by each harness's capture point; the resolver (`src/lib/agents/transcript-resolver.ts`) prefers it over per-harness path formulas, which apply only to pre-PAN-3959 entries. Registrations under `agents/ext-*` (agents other tools launched, PAN-3920) are write-once facts plus that same index; cleanup keeps them.
- CPU pressure (PSI) only warns, on lane launches and before agent starts, and never refuses a lane or a trigger delivery; the Flywheel spawn hold is opt-in (`resources.governor_cpu_hold_dispatch`); conversations are never gated; runaway processes are surfaced, never killed; every local Vitest run, every local Playwright run (at most 4 workers and 10 minutes, PAN-7024), every standalone `tsc` lane (`scripts/tsc-admitted.mjs`) and each `npm run typecheck` or `npm run lint:effect-diagnostics` chain as a whole (`scripts/gate-admitted.mjs`, PAN-5617; its lanes run inside that one admission) enters the shared admission queue, which checks CPU and memory (`resources.quality_gate_slots`, default 2, global config only; a gate waits while MemAvailable minus admitted gates' reservations and its own measured footprint would fall below `resources.governor_soft_reserve_gb`, but may pass waiters blocked on memory, and once the queue has been blocked on memory for 5 minutes (counted per queue, not per head) each head runs alone above the hard reserve once the slots are empty (PAN-5285, PAN-7146); a head that could not run alone even once the running gates finish never holds the waiters behind it, and the next waiter becomes head (PAN-6448); under CPU pressure one gate always runs, one known to be short (its last runs took under 30 s) may run beside it and pass longer waiters, and any further head waits up to `resources.quality_gate_cpu_bypass_minutes` (default 10, per gate) before it starts beside them; running gates keep their slots (PAN-5520, PAN-7382)). See "Agent Auto-Resume Gates" in [docs/PIPELINE-GATES.md](docs/PIPELINE-GATES.md).
- `.claude/agents/` + `.claude/skills/` in worktrees are **sync targets** populated from `sync-sources/`; shipped subagent definitions carry no `model:` pin — they inherit the session model so Cloister routing applies (prefer built-in `Explore`/`general-purpose` for ad-hoc exploration).
- Project CI state reaches Command Deck rows through the shared read-model event path (`ciByProjectKey` → `/ws/rpc`); webhook observations and server-side REST repair feed it, never frontend polling. [docs/EXTERNAL-EVENT-STREAM.md](docs/EXTERNAL-EVENT-STREAM.md)
- Automatic GitHub reads of the server, its Deacon, verification workers and agents' `gh` go through the dashboard server's one connection (PAN-7439): use the GitHub doors, and `pick` instead of `--jq` in `runGh`. [docs/GITHUB-STATE.md](docs/GITHUB-STATE.md)
- Work that asks GitHub names itself with `withGitHubEvent(kind, subject, run)` (`src/lib/github-quota/event.ts`); its ceiling refuses nothing, and `pan doctor` names what went above it. [docs/GITHUB-STATE.md](docs/GITHUB-STATE.md)
- Agents and the Flywheel wait on GitHub through `pan pr wait`, `pan ci wait`, `wait_pull_request` and `wait_ci`, served by the dashboard; the `gh` shim refuses watch modes and the same read within 30 s (PAN-6698). [docs/EXTERNAL-EVENT-STREAM.md](docs/EXTERNAL-EVENT-STREAM.md)
- The per-issue **pipeline journal** (`src/lib/cloister/pipeline-journal.ts`, `<workspace>/.overdeck/pipeline.jsonl`) is the one piece of stored pipeline state: append-only, written at the moment of the action, event-fired on `pipeline-notifier`, never authority — where it disagrees with the PR, the PR wins. Nothing repairs it and nothing rewrites it. A polyrepo approval's reviewed heads are not in it: both merge paths (`triggerMerge`, UAT batch promote) read the server's `review_run_records` in `overdeck.db`, because the work agent can write the journal (PAN-5786). [docs/PIPELINE-GATES.md](docs/PIPELINE-GATES.md)
- `delivery_facts` (`overdeck.db`, `src/lib/cloister/delivery-facts.ts`, PAN-6519) and `delivery_timelines` (`src/lib/cloister/delivery-timelines.ts`, PAN-7338) are append-only measurement history for Analytics; issue rows also read `delivery_timelines`, for display only (PAN-7616); no pipeline, merge or review code reads them.
- Delegation goes through `pan worker run` (a registered, issue-linked agent that reports back); `pan spawn` stays the foreman's pane-only item worker.
- One module answers agent liveness and idleness — `src/lib/agents/liveness.ts` (session + live pane + harness process in the pane subtree; idle = stale work activity, never the mirror label alone). Agent state is written only after the terminal-backend session exists — there are no placeholder rows — and supervisor-launched agents write `stopped` from the supervisor's own `exited` lifecycle event, never inferred.
- **One variant per operation in src/lib.** No exported Effect wrapper around in-repo Promise or sync code (Shapes A/B), no sync/async twin without a documented sync caller; `npm run lint:effect-facades` ratchets it. [docs/EFFECT-BRIDGING.md](docs/EFFECT-BRIDGING.md)
- Curated facts live in `<planHome>/.overdeck/memory/<id>.md` (operator: `~/.overdeck/context/memory/`); the index is rendered at launch into every managed harness and never stored. Write them with `pan memory add`, never into harness-native memory.
- Managed agents get the `overdeck` MCP server with a per-agent token minted at launch and revoked at stop (PAN-4927); tools proxy dashboard routes, so `route-scopes.ts` stays the authority.
- Isolated agents (token role not `conversation`/`flywheel`) use their agent token only, never `internal-token`; Claude Code agents run Bash in the sandbox, and verbs needing operator rights go through `POST /api/self/cli` (PAN-5754). `isolatedAgentFence` limits an isolated token to its own issue's sessions; git the dashboard runs ignores repo hooks (`git-repo-exec-guard.ts`). See [docs/AGENT-ISOLATION.md](docs/AGENT-ISOLATION.md).

## Topic Index

| Topic | Doc |
| --- | --- |
| Harnesses (claude-code, pi, ohmypi, codex, acp, kimi-code, opencode, muse, prime-agent, grok, antigravity; pi is the default for non-Anthropic, non-OpenAI providers except Google (Antigravity)), ToS gate | [configuration/harnesses.mdx](configuration/harnesses.mdx), [reference/harness-landscape.mdx](reference/harness-landscape.mdx) |
| Roles, sub-roles, agent taxonomy, review architecture | [docs/ROLES.md](docs/ROLES.md), [docs/REVIEW-AGENT-ARCHITECTURE.md](docs/REVIEW-AGENT-ARCHITECTURE.md) |
| Dashboard server architecture, WS endpoints, terminal protocol | [docs/DASHBOARD-ARCHITECTURE.md](docs/DASHBOARD-ARCHITECTURE.md) |
| Terminal backends (Herdr default, tmux supported) | [docs/TERMINAL-BACKENDS.md](docs/TERMINAL-BACKENDS.md) |
| The foreman protocol for parallel-wave issues | [docs/FOREMAN.md](docs/FOREMAN.md) |
| Verification gate, verdict feedback routing, review convergence, resource governor | [docs/PIPELINE-GATES.md](docs/PIPELINE-GATES.md) |
| Workspaces & projects domain, quick actions, memory homes | [docs/WORKSPACES-AND-PROJECTS.md](docs/WORKSPACES-AND-PROJECTS.md) |
| Dependency updates: the rules, raising one package without moving others, the lock audit and its list | [docs/DEPENDENCIES.md](docs/DEPENDENCIES.md) |
| Merge workflow, merge train (route rule, batches, board), post-merge handoff, Docker cleanup, close-out | [docs/MERGE-WORKFLOW.md](docs/MERGE-WORKFLOW.md), [docs/MERGE-TRAIN.md](docs/MERGE-TRAIN.md) |
| xBRIEF plans, four artifacts, status lifecycle | [docs/XBRIEF.md](docs/XBRIEF.md) |
| Effect bridging, façade ratchet, diagnostics ratchet | [docs/EFFECT-BRIDGING.md](docs/EFFECT-BRIDGING.md), [docs/EFFECT-DIAGNOSTICS.md](docs/EFFECT-DIAGNOSTICS.md) |
| The user's GitHub App: the one list of permissions and events, Connect GitHub, the scheduled check | [configuration/github-app.mdx](configuration/github-app.mdx) |
| Network door, low-data mode, GitHub state (one reader for all), wait API | [configuration/network.mdx](configuration/network.mdx), [docs/GITHUB-STATE.md](docs/GITHUB-STATE.md), [docs/EXTERNAL-EVENT-STREAM.md](docs/EXTERNAL-EVENT-STREAM.md) |
| Issue views, God View | [docs/ISSUE-VIEW.md](docs/ISSUE-VIEW.md), [docs/GOD-VIEW.md](docs/GOD-VIEW.md) |
| Context layers (rules/skills distribution) | [docs/CONTEXT-LAYERS.md](docs/CONTEXT-LAYERS.md) |
| Jev (TypeSafe) optional judgment client, config and data disclosure | [configuration/jev.mdx](configuration/jev.mdx) |
| Semgrep (opt-in SAST): managed install, doctor, tiers | [configuration/semgrep.mdx](configuration/semgrep.mdx) |
| Browser host (server-owned Chromium, tabs, profiles and site settings, pan browser), the browser pane (`/ws/browser` stream), Design Mode, agent control (`browser_*` tools), agent observe and environment (P7), DevTools (P13), dev servers, linked-machine browsing, remote agents (P11), passwords and passkeys (P10), the phone browser (P15), Manifest V3 extensions (P12) and desktop native render (P14) | [docs/BROWSER-ARCHITECTURE.md](docs/BROWSER-ARCHITECTURE.md), [configuration/browser.mdx](configuration/browser.mdx), [features/browser.mdx](features/browser.mdx) |
| Flywheel page and loop skill | [docs/FLYWHEEL.md](docs/FLYWHEEL.md) |
| Backlog sequencing: schema, write door, dependencies and zones | [docs/BACKLOG-SEQUENCING.md](docs/BACKLOG-SEQUENCING.md) |
| Gauntlet lanes (`pan lane`) | [reference/lanes.mdx](reference/lanes.mdx) |
| Agent isolation (sandbox, agent tokens, forwarded verbs, peer rule) | [configuration/agent-isolation.mdx](configuration/agent-isolation.mdx), [docs/AGENT-ISOLATION.md](docs/AGENT-ISOLATION.md) |
| Shared Sessions share service (Cloudflare Worker, Durable Objects, TURN) | [docs/SHARED-SESSIONS.md](docs/SHARED-SESSIONS.md) |
| MCP relay (Fly TLS passthrough for Public MCP, deploy runbook, CP-3) | [docs/MCP-RELAY.md](docs/MCP-RELAY.md) |
| Overdeck Anywhere: machine links, secure channel, routes | [docs/ANYWHERE-ARCHITECTURE.md](docs/ANYWHERE-ARCHITECTURE.md) |
| Anywhere release checklist (AC-1 to AC-15) | [docs/ANYWHERE-RELEASE-CHECKLIST.md](docs/ANYWHERE-RELEASE-CHECKLIST.md) |
| The no-loss map: every deleted verb/route/view and its new home | [docs/THE-CUT.md](docs/THE-CUT.md) |
| overdeck.ai account service (Cloudflare Worker, D1, invite-only admin) | [docs/ACCOUNT-SERVICE.md](docs/ACCOUNT-SERVICE.md) |
| overdeck.ai directory, relay and webhook inbox (Cloudflare Worker, Durable Objects) | [docs/CONNECT-SERVICE.md](docs/CONNECT-SERVICE.md) |
| overdeck.ai links entry point for portable code links (Cloudflare Worker, static pages) | [docs/LINKS-SERVICE.md](docs/LINKS-SERVICE.md) |
| Privacy policy and terms of overdeck.ai: the source texts, their proof table, how to change them | [docs/legal/EVIDENCE.md](docs/legal/EVIDENCE.md) |

## Small But Sharp

- **RTK:** when `agents.rtk.enabled`, Bash output may be compressed; re-run with `OVERDECK_RTK_ENABLED=0` for raw output.
- **Issue creation from PRDs:** reference the PRD at the top of the issue body (`**PRD:** [link]`); summarize, don't duplicate — canonical PRD is `.pan/drafts/<issue>.md` in the project repo.
- **Task enforcement:** work agents need a readable xBRIEF (start returns 422 otherwise); completion is gated on the checklist via `pan task`.
- **OKF skill is vendored:** `sync-sources/skills/okf/` is a pinned copy of an `eltmon/okf` release tag (`.okf-skill-version`). Edit the skill in `eltmon/okf`, then re-vendor with `scripts/vendor-okf-skill.sh <tag>`; `okf-vendor-pin.yml` fails CI on in-place edits.
- **Changelog entries:** a user-facing change adds `changelog.d/<issue>.md` (format: [changelog.d/README.md](changelog.d/README.md)); never edit the top of `changelog.mdx`. `pan release stable` folds the entries (PAN-5137).
